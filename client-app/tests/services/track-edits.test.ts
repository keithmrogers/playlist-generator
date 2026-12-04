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

  it('counts every thumbs-down, starting from the current count, and persists it', async () => {
    const store = new TrackEditsStore(file);
    expect(await store.addThumbsDown('Combat', battle, 1)).toBe(2);
    expect(await store.addThumbsDown('Combat', battle)).toBe(3);
    expect((await saved()).playlists.Combat.thumbsDown).toEqual([{ ...battle, count: 3 }]);

    const restarted = new TrackEditsStore(file);
    expect((await restarted.apply(combat)).tracks).toEqual([{ ...battle, thumbsDown: 3 }, combat.tracks[1]]);
  });

  it('keeps thumbs-up and thumbs-down counts separate', async () => {
    const store = new TrackEditsStore(file);
    await store.addThumbsUp('Combat', battle);
    await store.addThumbsDown('Combat', battle);
    await store.addThumbsDown('Combat', battle);

    expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 1, thumbsDown: 2 });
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

  describe('moveTrack', () => {
    const triumphant = { name: 'Triumphant', tracks: [{ name: 'Victory', artists: ['D'] }] };
    const battleFull = { ...battle, uri: 'spotify:track:1', thumbsUp: 5, thumbsDown: 2 };

    it('hides the song in the source and appends it to the target, without its old votes', async () => {
      await new TrackEditsStore(file).moveTrack('Combat', 'Triumphant', battleFull);

      const restarted = new TrackEditsStore(file);
      expect((await restarted.apply(combat)).tracks).toEqual([combat.tracks[1]]);
      expect((await restarted.apply(triumphant)).tracks).toEqual([
        triumphant.tracks[0],
        { name: 'Battle Theme', artists: ['A'], uri: 'spotify:track:1' },
      ]);
    });

    it('moving a song back restores it in the original playlist', async () => {
      const store = new TrackEditsStore(file);
      await store.moveTrack('Combat', 'Triumphant', battle);
      await store.moveTrack('Triumphant', 'Combat', battle);

      expect((await store.apply(combat)).tracks).toEqual(combat.tracks);
      expect((await store.apply(triumphant)).tracks).toEqual(triumphant.tracks);
    });

    it('does not duplicate a song the target playlist already has', async () => {
      const store = new TrackEditsStore(file);
      await store.moveTrack('Tavern', 'Combat', battle);

      expect((await store.apply(combat)).tracks).toEqual(combat.tracks);
    });

    it('works with an edits file written before moves existed (no "added" list)', async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({
        version: 1,
        playlists: { Combat: { removed: [], thumbsUp: [{ ...battle, count: 3 }] } },
      }));

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 3 });
      await store.moveTrack('Combat', 'Triumphant', battle);
      expect((await store.apply(triumphant)).tracks.map(t => t.name)).toEqual(['Victory', 'Battle Theme']);
    });

    it('a moved song starts with no thumbs-downs in the new playlist', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsDown('Combat', battle, 2); // 3
      await store.moveTrack('Combat', 'Triumphant', { ...battle, thumbsDown: 3 });

      const moved = (await store.apply(triumphant)).tracks[1]!;
      expect(moved).toEqual(battle);
      expect(await store.addThumbsDown('Triumphant', battle, moved.thumbsDown ?? 0)).toBe(1);
    });

    it('loads an edits file written before thumbs-downs existed (no "thumbsDown" list)', async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({
        version: 1,
        playlists: { Combat: { removed: [battle], thumbsUp: [{ ...combat.tracks[1], count: 2 }] } },
      }));

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks).toEqual([{ ...combat.tracks[1], thumbsUp: 2 }]);
      expect(await store.addThumbsDown('Combat', combat.tracks[1]!)).toBe(1);
      expect((await saved()).playlists.Combat.thumbsDown).toEqual([{ ...combat.tracks[1], count: 1 }]);
    });
  });

  describe('forgetting edits the playlist file already reflects', () => {
    const drums = combat.tracks[1]!;
    const triumphant = { name: 'Triumphant', tracks: [{ name: 'Victory', artists: ['D'] }] };

    it('drops a removal once the song is gone from the file, so re-adding it later shows it', async () => {
      const store = new TrackEditsStore(file);
      await store.removeTrack('Combat', battle);

      const synced = { name: 'Combat', tracks: [drums] };
      expect((await store.apply(synced)).tracks).toEqual([drums]);
      expect((await saved()).playlists.Combat).toBeUndefined();

      expect((await store.apply(combat)).tracks).toEqual(combat.tracks);
    });

    it('keeps a removal while the file still has the song', async () => {
      const store = new TrackEditsStore(file);
      await store.removeTrack('Combat', battle);

      expect((await store.apply(combat)).tracks).toEqual([drums]);
      expect((await saved()).playlists.Combat.removed).toEqual([battle]);
    });

    it('drops a move once both files reflect it', async () => {
      const store = new TrackEditsStore(file);
      await store.moveTrack('Combat', 'Triumphant', battle);

      const combatSynced = { name: 'Combat', tracks: [drums] };
      const triumphantSynced = { name: 'Triumphant', tracks: [...triumphant.tracks, battle] };
      expect((await store.apply(combatSynced)).tracks).toEqual([drums]);
      expect((await store.apply(triumphantSynced)).tracks).toEqual(triumphantSynced.tracks);
      expect((await saved()).playlists).toEqual({});
    });

    it('keeps a moved-in song and its thumbs-ups until the file has it', async () => {
      const store = new TrackEditsStore(file);
      await store.moveTrack('Combat', 'Triumphant', battle);
      await store.addThumbsUp('Triumphant', battle);

      expect((await store.apply(triumphant)).tracks).toEqual([...triumphant.tracks, { ...battle, thumbsUp: 1 }]);
      expect((await saved()).playlists.Triumphant.thumbsUp).toHaveLength(1);
    });

    it('drops a thumbs-up count the file already carries, and keeps newer ones', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp('Combat', battle, 2); // 3
      await store.addThumbsUp('Combat', drums); // 1

      const synced = { name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] };
      const applied = await store.apply(synced);
      expect(applied.tracks).toEqual([{ ...battle, thumbsUp: 3 }, { ...drums, thumbsUp: 1 }]);
      expect((await saved()).playlists.Combat.thumbsUp).toEqual([{ ...drums, count: 1 }]);

      expect(await store.addThumbsUp('Combat', battle, 3)).toBe(4);
    });

    it('drops a thumbs-down count the file already carries, and keeps newer ones', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsDown('Combat', battle, 1); // 2
      await store.addThumbsDown('Combat', drums); // 1

      const synced = { name: 'Combat', tracks: [{ ...battle, thumbsDown: 2 }, drums] };
      const applied = await store.apply(synced);
      expect(applied.tracks).toEqual([{ ...battle, thumbsDown: 2 }, { ...drums, thumbsDown: 1 }]);
      expect((await saved()).playlists.Combat.thumbsDown).toEqual([{ ...drums, count: 1 }]);

      expect(await store.addThumbsDown('Combat', battle, 2)).toBe(3);
    });

    it('forgets a playlist once its only edit, a thumbs-down, is in the file', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsDown('Combat', battle);

      await store.apply({ name: 'Combat', tracks: [{ ...battle, thumbsDown: 1 }, drums] });
      expect((await saved()).playlists.Combat).toBeUndefined();
    });

    it('drops thumbs-ups for a song the file no longer has', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp('Combat', battle);

      await store.apply({ name: 'Combat', tracks: [drums] });
      expect((await saved()).playlists.Combat).toBeUndefined();
    });

    it('does not rewrite the edits file when nothing changed', async () => {
      const store = new TrackEditsStore(file);
      await store.removeTrack('Combat', battle);
      const { mtimeMs } = await fs.stat(file);

      await new Promise(r => setTimeout(r, 20));
      await store.apply(combat);
      expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs);
    });
  });
});

describe('PlaylistService + TrackEditsStore', () => {
  it('moveTrack moves a song between playlists without writing either file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playlists-'));
    try {
      const playlistsDir = path.join(dir, 'playlists');
      await fs.mkdir(playlistsDir);
      const triumphant = { name: 'Triumphant', tracks: [{ name: 'Victory', artists: ['D'] }] };
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify(combat));
      await fs.writeFile(path.join(playlistsDir, 'triumphant.json'), JSON.stringify(triumphant));
      const service = new PlaylistService(playlistsDir, new TrackEditsStore(path.join(dir, 'data', 'track-edits.json')));

      const moved = await service.moveTrack('combat.json', 'triumphant.json', battle);

      expect(moved.from.tracks.map((t: any) => t.name)).toEqual(['War Drums']);
      expect(moved.to.tracks.map((t: any) => t.name)).toEqual(['Victory', 'Battle Theme']);
      expect(moved.track).toEqual(battle);
      expect(await fs.readFile(path.join(playlistsDir, 'combat.json'), 'utf-8')).toBe(JSON.stringify(combat));
      expect(await fs.readFile(path.join(playlistsDir, 'triumphant.json'), 'utf-8')).toBe(JSON.stringify(triumphant));
      expect((await service.loadPlaylist('triumphant.json')).tracks.map(t => t.name)).toEqual(['Victory', 'Battle Theme']);

      expect(await service.moveTrack('combat.json', 'triumphant.json', { name: 'Nope', artists: [] })).toBeNull();
      await expect(service.moveTrack('combat.json', 'combat.json', battle)).rejects.toThrow('same');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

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
