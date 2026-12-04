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
  const writeEdits = async (data: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data));
  };
  const triumphant = { name: 'Triumphant', tracks: [{ name: 'Victory', artists: ['D'] }] };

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

  describe('a corrupt edits file', () => {
    const asideFiles = async () =>
      (await fs.readdir(path.dirname(file))).filter(f => /^track-edits\.corrupt-.+\.json$/.test(f));

    it.each([
      ['invalid JSON', '{ not json'],
      ['the wrong shape', JSON.stringify({ version: 2, playlists: { Combat: { removed: 'nope' } }, votes: [] })],
      ['a vote without artists', JSON.stringify({ version: 2, playlists: {}, votes: [{ name: 'X', thumbsUp: 1 }] })],
    ])('with %s is moved aside (and logged) before starting empty, so the next write keeps it', async (_label, content) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const store = new TrackEditsStore(file);
      expect(await store.apply(combat)).toEqual(combat);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('moved it to'), expect.anything());
      warn.mockRestore();

      expect(await store.addThumbsUp(battle)).toBe(1);
      const aside = await asideFiles();
      expect(aside).toHaveLength(1);
      expect(await fs.readFile(path.join(path.dirname(file), aside[0]!), 'utf-8')).toBe(content);
      expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 1 }]);
    });
  });

  it('hasVotes says whether any song has a stored count', async () => {
    const store = new TrackEditsStore(file);
    expect(await store.hasVotes()).toBe(false);
    await store.removeTrack('Combat', battle);
    expect(await store.hasVotes()).toBe(false);
    await store.addThumbsDown(battle);
    expect(await store.hasVotes()).toBe(true);
  });

  describe('votes', () => {
    it('counts every thumbs-up, starting from the current count', async () => {
      const store = new TrackEditsStore(file);
      expect(await store.addThumbsUp(battle, 2)).toBe(3);
      expect(await store.addThumbsUp(battle)).toBe(4);

      const applied = await new TrackEditsStore(file).apply(combat);
      expect(applied.tracks[0]).toEqual({ ...battle, thumbsUp: 4 });
      expect(applied.tracks[1]).toEqual(combat.tracks[1]);
    });

    it('counts every thumbs-down, starting from the current count, and persists it', async () => {
      const store = new TrackEditsStore(file);
      expect(await store.addThumbsDown(battle, 1)).toBe(2);
      expect(await store.addThumbsDown(battle)).toBe(3);
      expect((await saved()).votes).toEqual([{ ...battle, thumbsDown: 3 }]);

      const restarted = new TrackEditsStore(file);
      expect((await restarted.apply(combat)).tracks).toEqual([{ ...battle, thumbsDown: 3 }, combat.tracks[1]]);
    });

    it('keeps thumbs-up and thumbs-down counts separate', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle);
      await store.addThumbsDown(battle);
      await store.addThumbsDown(battle);

      expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 1, thumbsDown: 2 });
    });

    it('does not lose votes that arrive at the same time', async () => {
      const store = new TrackEditsStore(file);
      const counts = await Promise.all(Array.from({ length: 10 }, () => store.addThumbsUp(battle)));

      expect([...counts].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect((await saved()).votes[0].thumbsUp).toBe(10);
      expect((await fs.readdir(path.dirname(file))).filter(f => f.endsWith('.tmp'))).toEqual([]);
    });

    it('shows the same counts for a song in two playlists', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle);
      await store.addThumbsDown(battle);
      const tavern = { name: 'Tavern', tracks: [battle] };

      expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 1, thumbsDown: 1 });
      expect((await store.apply(tavern)).tracks[0]).toEqual({ ...battle, thumbsUp: 1, thumbsDown: 1 });
    });

    it('treats the same name with different artists as a different song', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp({ name: 'Battle Theme', artists: ['Z'] });

      expect((await store.apply(combat)).tracks[0]).toEqual(battle);
    });

    it('keeps removals per playlist', async () => {
      const store = new TrackEditsStore(file);
      await store.removeTrack('Tavern', battle);

      expect((await store.apply(combat)).tracks[0]).toEqual(battle);
      expect((await store.apply({ name: 'Tavern', tracks: [battle] })).tracks).toEqual([]);
    });
  });

  describe('older edits files', () => {
    const backup = () => path.join(path.dirname(file), 'track-edits.v1.bak.json');
    const v1 = { version: 1, playlists: { Combat: { removed: [], thumbsUp: [{ ...battle, count: 3 }] } } };

    it('backs up a version 1 file to track-edits.v1.bak.json before migrating it', async () => {
      await writeEdits(v1);
      const original = await fs.readFile(file, 'utf-8');

      await new TrackEditsStore(file).apply(combat);

      expect(await fs.readFile(backup(), 'utf-8')).toBe(original);
      expect((await saved()).version).toBe(2);
    });

    it('does not overwrite an existing backup', async () => {
      await writeEdits(v1);
      await fs.writeFile(backup(), 'older backup');

      await new TrackEditsStore(file).apply(combat);

      expect(await fs.readFile(backup(), 'utf-8')).toBe('older backup');
    });

    it('does not back up a version 2 file', async () => {
      await new TrackEditsStore(file).addThumbsUp(battle);

      await new TrackEditsStore(file).apply(combat);

      await expect(fs.access(backup())).rejects.toThrow();
    });

    it('keeps the migrated edits (and says so) when saving them fails', async () => {
      await writeEdits(v1);
      const rename = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('EROFS'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 3 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping the edits in memory'), expect.anything());
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('starting empty'), expect.anything());
      rename.mockRestore();
      warn.mockRestore();

      expect(await store.addThumbsUp(battle)).toBe(4);
      expect((await saved()).version).toBe(2);
    });

    it('migrates per-playlist thumbs-ups to per-song counts, summing a song found in two playlists', async () => {
      await writeEdits({
        version: 1,
        playlists: {
          Combat: { removed: [combat.tracks[1]], thumbsUp: [{ ...battle, count: 3 }] },
          Tavern: {
            removed: [],
            added: [{ name: 'Victory', artists: ['D'] }],
            thumbsUp: [{ ...battle, count: 2 }, { name: 'Victory', artists: ['D'], count: 1 }],
          },
          Empty: { removed: [], thumbsUp: [] },
        },
      });

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks).toEqual([{ ...battle, thumbsUp: 5 }]);

      expect(await saved()).toEqual({
        version: 2,
        playlists: {
          Combat: { removed: [combat.tracks[1]] },
          Tavern: { removed: [], added: [{ name: 'Victory', artists: ['D'] }] },
        },
        votes: [
          { ...battle, thumbsUp: 5 },
          { name: 'Victory', artists: ['D'], thumbsUp: 1 },
        ],
      });
    });

    it('loads a file with no thumbs-down lists, and adds thumbs-downs to it', async () => {
      await writeEdits({
        version: 1,
        playlists: { Combat: { removed: [battle], thumbsUp: [{ ...combat.tracks[1], count: 2 }] } },
      });

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks).toEqual([{ ...combat.tracks[1], thumbsUp: 2 }]);
      expect(await store.addThumbsDown(combat.tracks[1]!)).toBe(1);
      expect((await saved()).votes).toEqual([{ ...combat.tracks[1], thumbsUp: 2, thumbsDown: 1 }]);
    });

    it('loads a file written before moves existed (no "added" list)', async () => {
      await writeEdits({
        version: 1,
        playlists: { Combat: { removed: [], thumbsUp: [{ ...battle, count: 3 }] } },
      });

      const store = new TrackEditsStore(file);
      expect((await store.apply(combat)).tracks[0]).toEqual({ ...battle, thumbsUp: 3 });
      await store.moveTrack('Combat', 'Triumphant', battle);
      expect((await store.apply(triumphant)).tracks.map(t => t.name)).toEqual(['Victory', 'Battle Theme']);
    });
  });

  describe('moveTrack', () => {
    const battleFull = { ...battle, uri: 'spotify:track:1' };

    it('hides the song in the source and appends it to the target', async () => {
      await new TrackEditsStore(file).moveTrack('Combat', 'Triumphant', battleFull);

      const restarted = new TrackEditsStore(file);
      expect((await restarted.apply(combat)).tracks).toEqual([combat.tracks[1]]);
      expect((await restarted.apply(triumphant)).tracks).toEqual([triumphant.tracks[0], battleFull]);
    });

    it('a moved song keeps its thumbs-up and thumbs-down counts', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle, 4); // 5
      await store.addThumbsDown(battle, 1); // 2
      await store.moveTrack('Combat', 'Triumphant', { ...battleFull, thumbsUp: 5, thumbsDown: 2 });

      expect((await store.apply(triumphant)).tracks[1]).toEqual({ ...battleFull, thumbsUp: 5, thumbsDown: 2 });
      expect(await store.addThumbsDown(battle, 2)).toBe(3);
    });

    it('a moved song keeps a count seeded by its old playlist file', async () => {
      const store = new TrackEditsStore(file);
      await store.moveTrack('Combat', 'Triumphant', { ...battle, thumbsUp: 7 });

      expect((await store.apply(triumphant)).tracks[1]).toEqual({ ...battle, thumbsUp: 7 });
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
  });

  describe('forgetting edits the playlist file already reflects', () => {
    const drums = combat.tracks[1]!;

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

    it('drops a thumbs-up count the file already carries, and keeps newer ones', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle, 2); // 3
      await store.addThumbsUp(drums); // 1

      const synced = { name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] };
      const applied = await store.apply(synced, [synced]);
      expect(applied.tracks).toEqual([{ ...battle, thumbsUp: 3 }, { ...drums, thumbsUp: 1 }]);
      expect((await saved()).votes).toEqual([{ ...drums, thumbsUp: 1 }]);

      expect(await store.addThumbsUp(battle, 3)).toBe(4);
    });

    it('drops a thumbs-down count the file already carries, and keeps the thumbs-up', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle);
      await store.addThumbsDown(battle, 1); // 2

      const synced = { name: 'Combat', tracks: [{ ...battle, thumbsDown: 2 }, drums] };
      expect((await store.apply(synced, [synced])).tracks[0]).toEqual({ ...battle, thumbsUp: 1, thumbsDown: 2 });
      expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 1 }]);
    });

    it('keeps a song\'s counts when this file no longer has it (another playlist may)', async () => {
      const store = new TrackEditsStore(file);
      await store.addThumbsUp(battle);

      const synced = { name: 'Combat', tracks: [drums] };
      await store.apply(synced, [synced]);
      expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 1 }]);
      expect((await store.apply({ name: 'Tavern', tracks: [battle] })).tracks[0]).toEqual({ ...battle, thumbsUp: 1 });
    });

    describe('a song in two playlists', () => {
      const tavern = { name: 'Tavern', tracks: [battle] };

      it('keeps the stored count when only one file carries it, and the other playlist still shows it', async () => {
        const store = new TrackEditsStore(file);
        await store.addThumbsUp(battle, 2); // 3

        const combatSynced = { name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] };
        const all = [combatSynced, tavern];
        expect((await store.apply(combatSynced, all)).tracks[0]).toEqual({ ...battle, thumbsUp: 3 });
        expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 3 }]);

        const restarted = new TrackEditsStore(file);
        expect((await restarted.apply(tavern, all)).tracks[0]).toEqual({ ...battle, thumbsUp: 3 });
      });

      it('drops the stored count once every file with the song carries it', async () => {
        const store = new TrackEditsStore(file);
        await store.addThumbsUp(battle, 2); // 3

        const combatSynced = { name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] };
        const tavernSynced = { name: 'Tavern', tracks: [{ ...battle, thumbsUp: 3 }] };
        await store.apply(tavernSynced, [combatSynced, tavernSynced]);
        expect((await saved()).votes).toEqual([]);
      });

      it('keeps the stored count when it can\'t see the other playlist files', async () => {
        const store = new TrackEditsStore(file);
        await store.addThumbsUp(battle, 2); // 3

        await store.apply({ name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] });
        expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 3 }]);
      });

      it('keeps the stored count while the song is moved into a playlist', async () => {
        const store = new TrackEditsStore(file);
        await store.addThumbsUp(battle, 2); // 3
        await store.moveTrack('Tavern', 'Triumphant', battle);

        const combatSynced = { name: 'Combat', tracks: [{ ...battle, thumbsUp: 3 }, drums] };
        const tavernSynced = { name: 'Tavern', tracks: [{ ...battle, thumbsUp: 3 }] };
        await store.apply(combatSynced, [combatSynced, tavernSynced, triumphant]);
        expect((await saved()).votes).toEqual([{ ...battle, thumbsUp: 3 }]);
        expect((await store.apply(triumphant)).tracks[1]).toEqual({ ...battle, thumbsUp: 3 });
      });
    });

    it('does not rewrite the edits file when nothing changed', async () => {
      const store = new TrackEditsStore(file);
      await store.removeTrack('Combat', battle);
      await store.addThumbsUp(drums);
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

  it('a vote in one playlist shows in every playlist with that song', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playlists-'));
    try {
      const playlistsDir = path.join(dir, 'playlists');
      await fs.mkdir(playlistsDir);
      const tavern = { name: 'Tavern', tracks: [battle] };
      const triumphant = { name: 'Triumphant', tracks: [{ name: 'Victory', artists: ['D'] }] };
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify(combat));
      await fs.writeFile(path.join(playlistsDir, 'tavern.json'), JSON.stringify(tavern));
      await fs.writeFile(path.join(playlistsDir, 'triumphant.json'), JSON.stringify(triumphant));
      const service = new PlaylistService(playlistsDir, new TrackEditsStore(path.join(dir, 'data', 'track-edits.json')));

      expect(await service.thumbsUpTrack('combat.json', battle)).toBe(1);
      expect(await service.thumbsDownTrack('tavern.json', battle)).toBe(1);
      expect(await service.thumbsUpTrack('tavern.json', battle)).toBe(2);
      expect(await service.thumbsDownTrack('triumphant.json', battle)).toBeNull();

      expect((await service.loadPlaylist('combat.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 2, thumbsDown: 1 });
      expect((await service.loadPlaylist('tavern.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 2, thumbsDown: 1 });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a song\'s count when only one of its playlist files has folded it in', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playlists-'));
    try {
      const playlistsDir = path.join(dir, 'playlists');
      await fs.mkdir(playlistsDir);
      const tavern = { name: 'Tavern', tracks: [battle] };
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify(combat));
      await fs.writeFile(path.join(playlistsDir, 'tavern.json'), JSON.stringify(tavern));
      const service = new PlaylistService(playlistsDir, new TrackEditsStore(path.join(dir, 'data', 'track-edits.json')));
      await service.thumbsUpTrack('combat.json', battle);
      await service.thumbsUpTrack('combat.json', battle);

      // The campaign repo folds the count into combat.json only
      const combatSynced = { ...combat, tracks: [{ ...battle, thumbsUp: 2 }, combat.tracks[1]] };
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify(combatSynced));

      expect((await service.loadPlaylist('combat.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 2 });
      expect((await service.loadPlaylist('tavern.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 2 });
      expect(await service.thumbsUpTrack('tavern.json', battle)).toBe(3);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['a JSON file that isn\'t a playlist', { hello: 1 }],
    ['a playlist with a track missing its artists', { name: 'Broken', tracks: [{ name: 'Battle Theme' }] }],
  ])('%s beside the playlists doesn\'t stop the others loading with their counts', async (_label, stray) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playlists-'));
    try {
      const playlistsDir = path.join(dir, 'playlists');
      await fs.mkdir(playlistsDir);
      const tavern = { name: 'Tavern', tracks: [battle] };
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify(combat));
      await fs.writeFile(path.join(playlistsDir, 'tavern.json'), JSON.stringify(tavern));
      await fs.writeFile(path.join(playlistsDir, 'notes.json'), JSON.stringify(stray));
      const service = new PlaylistService(playlistsDir, new TrackEditsStore(path.join(dir, 'data', 'track-edits.json')));

      expect(await service.thumbsUpTrack('combat.json', battle)).toBe(1);
      // Even a file that carries the count keeps it stored while a stray file can't be checked
      await fs.writeFile(path.join(playlistsDir, 'tavern.json'), JSON.stringify({ name: 'Tavern', tracks: [{ ...battle, thumbsUp: 1 }] }));
      await fs.writeFile(path.join(playlistsDir, 'combat.json'), JSON.stringify({ ...combat, tracks: [{ ...battle, thumbsUp: 1 }, combat.tracks[1]] }));

      expect((await service.loadPlaylist('combat.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 1 });
      expect((await service.loadPlaylist('tavern.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 1 });
      expect(await service.thumbsUpTrack('tavern.json', battle)).toBe(2);
      expect((await service.loadPlaylist('combat.json')).tracks[0]).toEqual({ ...battle, thumbsUp: 2 });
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
