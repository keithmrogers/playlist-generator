import { jest } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { TrackEditsStore } from '../../src/services/track-edits.js';
import { PlaylistService } from '../../src/services/playlist-service.js';

const combat = {
  name: 'Combat',
  tracks: [
    { name: 'Battle Theme', artists: ['A'] },
    { name: 'War Drums', artists: ['B', 'C'] },
  ],
};
const battle = { name: 'Battle Theme', artists: ['A'] };

describe('TrackEditsStore', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'track-edits-'));
    file = path.join(dir, 'data', 'track-edits.json'); // data/ doesn't exist yet
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const saved = async () => JSON.parse(await fs.readFile(file, 'utf-8'));

  it('returns a playlist unchanged when it has no edits', async () => {
    const store = new TrackEditsStore(file);
    expect(await store.apply(combat)).toEqual(combat);
  });

  it('hides removed songs, and the removal survives a restart', async () => {
    await new TrackEditsStore(file).removeTrack('Combat', battle);

    const restarted = new TrackEditsStore(file);
    expect((await restarted.apply(combat)).tracks).toEqual([combat.tracks[1]]);
    expect((await saved()).playlists.Combat.removed).toEqual([battle]);
  });

  it('counts every thumbs-up, starting from the current count', async () => {
    const store = new TrackEditsStore(file);
    expect(await store.addThumbsUp('Combat', battle, 2)).toBe(3);
    expect(await store.addThumbsUp('Combat', battle)).toBe(4);

    const applied = await new TrackEditsStore(file).apply(combat);
    expect(applied.tracks[0]).toEqual({ ...battle, thumbsUp: 4 });
    expect(applied.tracks[1]).toEqual(combat.tracks[1]);
  });

  it('does not lose thumbs-ups that arrive at the same time', async () => {
    const store = new TrackEditsStore(file);
    const counts = await Promise.all(Array.from({ length: 10 }, () => store.addThumbsUp('Combat', battle)));

    expect([...counts].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await saved()).playlists.Combat.thumbsUp[0].count).toBe(10);
    expect((await fs.readdir(path.dirname(file))).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps each playlist separate', async () => {
    const store = new TrackEditsStore(file);
    await store.addThumbsUp('Combat', battle);
    await store.removeTrack('Tavern', battle);

    expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 1 });
    expect((await store.apply({ name: 'Tavern', tracks: [battle] })).tracks).toEqual([]);
  });

  it('starts empty (and warns) if the edits file is corrupt', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{ not json');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const store = new TrackEditsStore(file);
    expect(await store.apply(combat)).toEqual(combat);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    expect(await store.addThumbsUp('Combat', battle)).toBe(1);
  });
});

describe('PlaylistService + TrackEditsStore', () => {
  it('never writes to the playlist file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playlists-'));
    try {
      const playlistsDir = path.join(dir, 'playlists');
      await fs.mkdir(playlistsDir);
      const playlistFile = path.join(playlistsDir, 'combat.json');
      const original = JSON.stringify(combat, null, 2);
      await fs.writeFile(playlistFile, original);

      const service = new PlaylistService(playlistsDir, new TrackEditsStore(path.join(dir, 'data', 'track-edits.json')));
      expect(await service.thumbsUpTrack('combat.json', battle)).toBe(1);
      expect(await service.thumbsUpTrack('combat.json', battle)).toBe(2);
      await service.removeTrack('combat.json', { name: 'War Drums', artists: ['B', 'C'] });

      expect(await fs.readFile(playlistFile, 'utf-8')).toBe(original);
      expect((await service.loadPlaylist('combat.json')).tracks).toEqual([{ ...battle, thumbsUp: 2 }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
