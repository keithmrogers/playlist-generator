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

  describe('with an edits store (playlist files stay read-only)', () => {
    const song1 = { name: 'Song 1', artists: ['Artist 1'] };
    let edits: any;
    let service: any;

    beforeEach(async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(testPlaylist) as never);
      mockFs.readdir.mockResolvedValue(['test-playlist.json', 'notes.txt'] as never);
      edits = {
        apply: jest.fn(async (p: any) => p),
        removeTrack: jest.fn(async () => {}),
        addThumbsUp: jest.fn(async (_track: any, current: number) => current + 1),
        addThumbsDown: jest.fn(async (_track: any, current: number) => current + 1),
        hasVotes: jest.fn(async () => true),
      };
      const { PlaylistService } = await import('../../src/services/playlist-service.js');
      service = new PlaylistService(mockPlaylistsDir, edits);
    });

    it('loadPlaylist applies the stored edits', async () => {
      edits.apply.mockImplementation(async (p: any) => ({ ...p, tracks: [{ ...p.tracks[1], thumbsUp: 2 }] }));

      const playlist = await service.loadPlaylist('test-playlist.json');

      expect(edits.apply).toHaveBeenCalledWith(testPlaylist, [testPlaylist]);
      expect(playlist.tracks).toEqual([{ ...testPlaylist.tracks[1], thumbsUp: 2 }]);
    });

    it('loadPlaylist passes no file list when the folder can\'t be read, so stored counts are kept', async () => {
      mockFs.readdir.mockRejectedValue(new Error('EACCES') as never);

      await service.loadPlaylist('test-playlist.json');

      expect(edits.apply).toHaveBeenCalledWith(testPlaylist, undefined);
    });

    it('loadPlaylist passes no file list when a JSON file isn\'t shaped like a playlist', async () => {
      mockFs.readdir.mockResolvedValue(['test-playlist.json', 'notes.json'] as never);
      mockFs.readFile.mockImplementation((async (p: string) =>
        p.endsWith('notes.json') ? JSON.stringify({ hello: 1 }) : JSON.stringify(testPlaylist)) as any);

      await service.loadPlaylist('test-playlist.json');

      expect(edits.apply).toHaveBeenCalledWith(testPlaylist, undefined);
    });

    it('loadPlaylist passes no file list when a track has no artists array', async () => {
      const badTrack = { name: 'Other', tracks: [{ name: 'No Artists' }] };
      mockFs.readdir.mockResolvedValue(['test-playlist.json', 'other.json'] as never);
      mockFs.readFile.mockImplementation((async (p: string) =>
        p.endsWith('other.json') ? JSON.stringify(badTrack) : JSON.stringify(testPlaylist)) as any);

      await service.loadPlaylist('test-playlist.json');

      expect(edits.apply).toHaveBeenCalledWith(testPlaylist, undefined);
    });

    it('loadPlaylist skips reading the other playlist files when the store has no votes', async () => {
      edits.hasVotes.mockResolvedValue(false);

      await service.loadPlaylist('test-playlist.json');

      expect(mockFs.readdir).not.toHaveBeenCalled();
      expect(mockFs.readFile).toHaveBeenCalledTimes(1);
      expect(edits.apply).toHaveBeenCalledWith(testPlaylist, undefined);
    });

    it('removeTrack records the removal without writing the playlist file', async () => {
      const updated = await service.removeTrack('test-playlist.json', song1);

      expect(edits.removeTrack).toHaveBeenCalledWith('Test Playlist', song1);
      expect(updated.tracks).toEqual([testPlaylist.tracks[1]]);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it('removeTrack returns null and records nothing when no track matches', async () => {
      // Same name, different artists: not a match
      const updated = await service.removeTrack('test-playlist.json', { name: 'Song 1', artists: ['Someone Else'] });

      expect(updated).toBeNull();
      expect(edits.removeTrack).not.toHaveBeenCalled();
    });

    it('thumbsUpTrack adds to the current count without writing the playlist file', async () => {
      edits.apply.mockImplementation(async (p: any) => ({ ...p, tracks: [{ ...p.tracks[0], thumbsUp: 4 }, p.tracks[1]] }));

      const count = await service.thumbsUpTrack('test-playlist.json', song1);

      expect(edits.addThumbsUp).toHaveBeenCalledWith(song1, 4);
      expect(count).toBe(5);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it('thumbsUpTrack returns null and records nothing when no track matches', async () => {
      const count = await service.thumbsUpTrack('test-playlist.json', { name: 'Nope', artists: [] });

      expect(count).toBeNull();
      expect(edits.addThumbsUp).not.toHaveBeenCalled();
    });

    it('thumbsDownTrack adds to the current count without writing the playlist file', async () => {
      edits.apply.mockImplementation(async (p: any) => ({ ...p, tracks: [{ ...p.tracks[0], thumbsDown: 2 }, p.tracks[1]] }));

      const count = await service.thumbsDownTrack('test-playlist.json', song1);

      expect(edits.addThumbsDown).toHaveBeenCalledWith(song1, 2);
      expect(edits.addThumbsUp).not.toHaveBeenCalled();
      expect(count).toBe(3);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it('thumbsDownTrack returns null and records nothing when no track matches', async () => {
      const count = await service.thumbsDownTrack('test-playlist.json', { name: 'Nope', artists: [] });

      expect(count).toBeNull();
      expect(edits.addThumbsDown).not.toHaveBeenCalled();
    });
  });

  describe('without an edits store', () => {
    it('loads playlists as-is but refuses edits', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(testPlaylist) as never);

      expect(await playlistService.loadPlaylist('test-playlist.json')).toEqual(testPlaylist);
      await expect(playlistService.thumbsUpTrack('test-playlist.json', { name: 'Song 1', artists: ['Artist 1'] }))
        .rejects.toThrow('No edits store configured');
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });
  });
});
