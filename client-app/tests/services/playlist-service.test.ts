import { jest } from '@jest/globals';
import { join } from 'path';

const mockFs = {
  writeFile: jest.fn(),
  readdir: jest.fn(),
  readFile: jest.fn(),
  mkdir: jest.fn(),
};

jest.unstable_mockModule('fs', () => ({
  promises: mockFs,
}));

const mockPlaylistsDir = '/mock/playlists';

const testPlaylist = {
  name: 'Test Playlist',
  tracks: [
    { name: 'Song 1', artists: ['Artist 1'], uri: 'spotify:track:1' },
    { name: 'Song 2', artists: ['Artist 2'], uri: 'spotify:track:2' },
  ],
};

describe('PlaylistService', () => {
  let playlistService: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    const { PlaylistService } = await import('../../src/services/playlist-service.js');
    playlistService = new PlaylistService(mockPlaylistsDir);
  });

  describe('savePlaylist', () => {
    it('saves a playlist to a JSON file', async () => {
      mockFs.mkdir.mockResolvedValue(undefined as never);
      mockFs.writeFile.mockResolvedValue(undefined as never);

      const filePath = await playlistService.savePlaylist(testPlaylist);

      const expectedPath = join(mockPlaylistsDir, 'Test_Playlist.json');
      expect(mockFs.writeFile).toHaveBeenCalledWith(expectedPath, JSON.stringify(testPlaylist, null, 2));
      expect(filePath).toBe(expectedPath);
    });

    it('sanitizes playlist name for filename', async () => {
      mockFs.mkdir.mockResolvedValue(undefined as never);
      mockFs.writeFile.mockResolvedValue(undefined as never);

      const specialPlaylist = { name: 'Test/Playlist\\With/Special\\Chars', tracks: [] };
      await playlistService.savePlaylist(specialPlaylist);

      expect(mockFs.writeFile).toHaveBeenCalledWith(
        join(mockPlaylistsDir, 'Test_Playlist_With_Special_Chars.json'),
        expect.any(String)
      );
    });
  });

  describe('getPlaylists', () => {
    it('returns .json filenames from the directory', async () => {
      mockFs.readdir.mockResolvedValue(['playlist1.json', 'playlist2.json', 'notaplaylist.txt'] as never);

      const playlists = await playlistService.getPlaylists();

      expect(mockFs.readdir).toHaveBeenCalledWith(mockPlaylistsDir);
      expect(playlists).toEqual(['playlist1.json', 'playlist2.json']);
    });

    it('creates the directory and returns empty on ENOENT', async () => {
      const error = Object.assign(new Error('Not found'), { code: 'ENOENT' });
      mockFs.readdir.mockRejectedValue(error as never);
      mockFs.mkdir.mockResolvedValue(undefined as never);

      const playlists = await playlistService.getPlaylists();

      expect(mockFs.mkdir).toHaveBeenCalledWith(mockPlaylistsDir, { recursive: true });
      expect(playlists).toEqual([]);
    });
  });

  describe('loadPlaylist', () => {
    it('loads and parses a playlist from a file', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(testPlaylist) as never);

      const playlist = await playlistService.loadPlaylist('test-playlist.json');

      expect(mockFs.readFile).toHaveBeenCalledWith(join(mockPlaylistsDir, 'test-playlist.json'), 'utf-8');
      expect(playlist).toEqual(testPlaylist);
    });
  });

  describe('removeTrack', () => {
    it('removes the matching track and rewrites the same file', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({ ...testPlaylist, tags: ['calm'] }) as never);
      mockFs.writeFile.mockResolvedValue(undefined as never);

      const updated = await playlistService.removeTrack('test-playlist.json', { name: 'Song 1', artists: ['Artist 1'] });

      const expected = { ...testPlaylist, tags: ['calm'], tracks: [testPlaylist.tracks[1]] };
      expect(updated).toEqual(expected);
      expect(mockFs.writeFile).toHaveBeenCalledWith(
        join(mockPlaylistsDir, 'test-playlist.json'),
        JSON.stringify(expected, null, 2)
      );
    });

    it('returns null and does not write when no track matches', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(testPlaylist) as never);

      // Same name, different artists: not a match
      const updated = await playlistService.removeTrack('test-playlist.json', { name: 'Song 1', artists: ['Someone Else'] });

      expect(updated).toBeNull();
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });
  });

  describe('thumbsUpTrack', () => {
    // In-memory file so reads see earlier writes
    let fileContents: string;
    beforeEach(() => {
      fileContents = JSON.stringify(testPlaylist);
      mockFs.readFile.mockImplementation((async () => {
        await new Promise(r => setImmediate(r)); // let concurrent calls interleave
        return fileContents;
      }) as never);
      mockFs.writeFile.mockImplementation((async (_path: string, data: string) => {
        await new Promise(r => setImmediate(r)); // other reads can land before this write
        fileContents = data;
      }) as never);
    });
    const saved = () => JSON.parse(fileContents);

    it('starts a song at 1 and writes it to the same file', async () => {
      const count = await playlistService.thumbsUpTrack('test-playlist.json', { name: 'Song 2', artists: ['Artist 2'] });

      expect(count).toBe(1);
      expect(mockFs.writeFile).toHaveBeenCalledWith(join(mockPlaylistsDir, 'test-playlist.json'), expect.any(String));
      expect(saved().tracks[1].thumbsUp).toBe(1);
      expect(saved().tracks[0].thumbsUp).toBeUndefined();
    });

    it('counts every thumbs-up, including repeats of the same song', async () => {
      const song = { name: 'Song 1', artists: ['Artist 1'] };
      await playlistService.thumbsUpTrack('test-playlist.json', song);
      await playlistService.thumbsUpTrack('test-playlist.json', song);
      const count = await playlistService.thumbsUpTrack('test-playlist.json', song);

      expect(count).toBe(3);
      expect(saved().tracks[0].thumbsUp).toBe(3);
    });

    it('does not lose counts when taps arrive at the same time', async () => {
      const song = { name: 'Song 1', artists: ['Artist 1'] };
      const counts = await Promise.all(
        Array.from({ length: 5 }, () => playlistService.thumbsUpTrack('test-playlist.json', song))
      );

      expect(counts).toEqual([1, 2, 3, 4, 5]);
      expect(saved().tracks[0].thumbsUp).toBe(5);
    });

    it('returns null and does not write when no track matches', async () => {
      const count = await playlistService.thumbsUpTrack('test-playlist.json', { name: 'Nope', artists: [] });

      expect(count).toBeNull();
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });
  });
});
