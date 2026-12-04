import { promises as fs, constants as fsConstants } from 'fs';
import path from 'path';
import type { Playlist, Track } from './playlist-service.js';

type TrackKey = Pick<Track, 'name' | 'artists'>;
type VoteKind = 'thumbsUp' | 'thumbsDown';

interface PlaylistEdits {
  /** Songs removed from this playlist; hidden whenever it's loaded */
  removed: TrackKey[];
  /** Songs moved into this playlist from another one; appended whenever it's loaded */
  added?: Track[];
}

/** A song's vote counts. They belong to the song, whatever playlist it's in. */
type SongVotes = TrackKey & { thumbsUp?: number; thumbsDown?: number };

interface EditsFile {
  version: 2;
  playlists: Record<string, PlaylistEdits>;
  votes: SongVotes[];
}

/** Version 1 kept vote counts per playlist. */
interface PlaylistEditsV1 extends PlaylistEdits {
  thumbsUp?: Array<TrackKey & { count: number }>;
  thumbsDown?: Array<TrackKey & { count: number }>;
}

const VOTE_KINDS: VoteKind[] = ['thumbsUp', 'thumbsDown'];

function sameTrack(a: TrackKey, b: TrackKey): boolean {
  return (
    a.name === b.name &&
    a.artists.length === b.artists.length &&
    a.artists.every((artist, i) => artist === b.artists[i])
  );
}

// Shape checks on parsed JSON, so `migrate` and `prune` can't throw on a bad file
const isObject = (v: any): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTrackKey = (v: any): boolean => isObject(v) && typeof v.name === 'string' && Array.isArray(v.artists);
const isTrackList = (v: any): boolean => Array.isArray(v) && v.every(isTrackKey);
const isOptionalTrackList = (v: any): boolean => v === undefined || isTrackList(v);

/** Enough of a version 1 or 2 edits file that `migrate` can't throw on it. */
function isEditsFileShape(v: any): boolean {
  if (!isObject(v) || !isOptionalTrackList(v.votes)) return false;
  if (v.playlists === undefined) return true;
  if (!isObject(v.playlists)) return false;
  return Object.values(v.playlists).every(
    (e: any) =>
      isObject(e) &&
      isTrackList(e.removed) &&
      isOptionalTrackList(e.added) &&
      isOptionalTrackList(e.thumbsUp) &&
      isOptionalTrackList(e.thumbsDown)
  );
}

/**
 * Turn a version 1 file (votes per playlist) into version 2 (votes per song).
 * Counts for the same song in different playlists are summed. Removals and
 * moves are kept as they are.
 */
function migrate(parsed: { playlists?: Record<string, PlaylistEditsV1>; votes?: SongVotes[] }): EditsFile {
  const votes: SongVotes[] = [...(parsed.votes ?? [])];
  const playlists: Record<string, PlaylistEdits> = {};
  for (const [name, old] of Object.entries(parsed.playlists ?? {})) {
    const { thumbsUp, thumbsDown, ...rest } = old;
    for (const kind of VOTE_KINDS) {
      for (const e of (kind === 'thumbsUp' ? thumbsUp : thumbsDown) ?? []) {
        let song = votes.find(v => sameTrack(v, e));
        if (!song) {
          song = { name: e.name, artists: [...e.artists] };
          votes.push(song);
        }
        song[kind] = (song[kind] ?? 0) + e.count;
      }
    }
    if (rest.removed.length || rest.added?.length) playlists[name] = rest;
  }
  return { version: 2, playlists, votes };
}

/**
 * Edits made from the soundboard, kept in their own writable JSON file so the
 * playlist files can stay read-only and be re-copied without losing them.
 * Removed and moved songs are kept per playlist name; thumbs-up and
 * thumbs-down counts are kept per song (name and exact artist list), so they
 * follow the song into any playlist.
 *
 * State lives in memory once loaded. Each change is written to a temp file
 * and renamed into place, and writes are queued one at a time.
 */
export class TrackEditsStore {
  private filePath: string;
  private data?: EditsFile;
  private loading?: Promise<EditsFile>;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async load(): Promise<EditsFile> {
    if (this.data) return this.data;
    this.loading ??= (async () => {
      this.data = (await this.readFile()) ?? { version: 2, playlists: {}, votes: [] };
      return this.data;
    })();
    return this.loading;
  }

  /** The stored edits, migrated to version 2, or undefined to start empty. */
  private async readFile(): Promise<EditsFile | undefined> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[TrackEditsStore] couldn't read ${this.filePath}; starting empty:`, err);
      }
      return undefined;
    }

    let parsed: any;
    let data: EditsFile;
    try {
      parsed = JSON.parse(raw);
      if (!isEditsFileShape(parsed)) throw new Error('not an edits file');
      data = migrate(parsed);
    } catch (err) {
      await this.setAsideCorrupt(err);
      return undefined;
    }

    if (parsed.version !== 2) {
      await this.backUpV1();
      this.data = data;
      try {
        await this.persist();
      } catch (err) {
        console.warn(
          `[TrackEditsStore] couldn't save the migrated ${this.filePath}; keeping the edits in memory and retrying on the next change:`,
          err
        );
      }
    }
    return data;
  }

  /**
   * Move an unreadable edits file aside, so the next write can't destroy it.
   */
  private async setAsideCorrupt(reason: unknown): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const aside = this.siblingPath(`corrupt-${stamp}`);
    try {
      await fs.rename(this.filePath, aside);
      console.warn(`[TrackEditsStore] ${this.filePath} is corrupt; moved it to ${aside} and starting empty:`, reason);
    } catch (err) {
      console.warn(`[TrackEditsStore] ${this.filePath} is corrupt and couldn't be moved aside; starting empty:`, reason, err);
    }
  }

  /**
   * Copy a version 1 file to `<name>.v1.bak.json` before it's rewritten as
   * version 2 (older builds can't read version 2). An existing backup is kept.
   */
  private async backUpV1(): Promise<void> {
    const backup = this.siblingPath('v1.bak');
    try {
      await fs.copyFile(this.filePath, backup, fsConstants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        console.warn(`[TrackEditsStore] couldn't back up ${this.filePath} to ${backup}:`, err);
      }
    }
  }

  /** `track-edits.json` -> `track-edits.<suffix>.json`, in the same folder. */
  private siblingPath(suffix: string): string {
    const ext = path.extname(this.filePath);
    return path.join(path.dirname(this.filePath), `${path.basename(this.filePath, ext)}.${suffix}${ext || '.json'}`);
  }

  /** True if any song has a stored thumbs-up or thumbs-down count. */
  async hasVotes(): Promise<boolean> {
    return (await this.load()).votes.length > 0;
  }

  private async editsFor(playlistName: string): Promise<PlaylistEdits> {
    const data = await this.load();
    return (data.playlists[playlistName] ??= { removed: [] });
  }

  /** Write the current state, after any earlier write finishes. */
  private persist(): Promise<void> {
    const write = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2));
      await fs.rename(tmp, this.filePath);
    });
    this.writeChain = write.catch(() => {});
    return write;
  }

  /**
   * The playlist with removed songs filtered out, songs moved in appended, and
   * each song's stored thumbs-up and thumbs-down counts applied.
   *
   * `playlist` must be the playlist file as read from disk. Edits the playlist
   * files already reflect are dropped first (see `prune`), so once the
   * playlists are re-copied with the edits folded in, the store forgets them.
   *
   * `allFiles` is every playlist file as read from disk. Vote counts belong to
   * the song, so a stored count is only dropped when all of them can be
   * checked; without `allFiles`, counts are kept.
   */
  async apply(playlist: Playlist, allFiles?: Playlist[]): Promise<Playlist> {
    const data = await this.load();
    if (this.prune(data, playlist, allFiles)) await this.persist();

    const edits = data.playlists[playlist.name] ?? { removed: [] };
    const kept = playlist.tracks.filter(t => !edits.removed.some(r => sameTrack(r, t)));
    const movedIn = (edits.added ?? []).filter(
      a => !kept.some(t => sameTrack(t, a)) && !edits.removed.some(r => sameTrack(r, a))
    );
    return {
      ...playlist,
      tracks: [...kept, ...movedIn].map(t => {
        const song = data.votes.find(v => sameTrack(v, t));
        if (!song) return t;
        const out = { ...t };
        for (const kind of VOTE_KINDS) {
          if (song[kind] !== undefined) out[kind] = song[kind];
        }
        return out;
      }),
    };
  }

  /**
   * Drop edits the playlist file already reflects, i.e. ones the campaign repo
   * has folded in and re-copied. Returns true if anything was dropped.
   *
   * - a removal whose song is no longer in the file
   * - a moved-in song the file now contains
   * - a song's thumbs-up or thumbs-down count, but only when `allFiles` is
   *   given, at least one file has the song, every file that has it carries
   *   that same count, and no playlist has it as a moved-in song. Otherwise
   *   dropping it could lose votes from a playlist that wasn't folded in.
   *
   * Without this, a stale removal would hide the song if the repo ever added it
   * back.
   */
  private prune(data: EditsFile, file: Playlist, allFiles?: Playlist[]): boolean {
    let changed = false;
    const inFile = (t: TrackKey) => file.tracks.find(f => sameTrack(f, t));

    const edits = data.playlists[file.name];
    if (edits) {
      const before = edits.removed.length + (edits.added?.length ?? 0);
      edits.removed = edits.removed.filter(r => inFile(r));
      if (edits.added) edits.added = edits.added.filter(a => !inFile(a));
      if (edits.removed.length + (edits.added?.length ?? 0) !== before) changed = true;
      if (!edits.removed.length && !edits.added?.length) delete data.playlists[file.name];
    }

    if (!allFiles) return changed;
    // Check against this file as given, plus every other playlist file
    const files = [file, ...allFiles.filter(f => f.name !== file.name)];
    for (const song of data.votes) {
      const movedIn = Object.values(data.playlists).some(e => e.added?.some(a => sameTrack(a, song)));
      if (movedIn) continue;
      const copies = files.flatMap(f => f.tracks.filter(t => sameTrack(t, song)));
      if (!copies.length) continue;
      for (const kind of VOTE_KINDS) {
        if (song[kind] !== undefined && copies.every(t => t[kind] === song[kind])) {
          delete song[kind];
          changed = true;
        }
      }
    }
    const remaining = data.votes.filter(v => v.thumbsUp !== undefined || v.thumbsDown !== undefined);
    if (remaining.length !== data.votes.length) data.votes = remaining;

    return changed;
  }

  private markRemoved(edits: PlaylistEdits, track: TrackKey): void {
    edits.added = (edits.added ?? []).filter(a => !sameTrack(a, track));
    if (!edits.removed.some(r => sameTrack(r, track))) {
      edits.removed.push({ name: track.name, artists: [...track.artists] });
    }
  }

  private markAdded(edits: PlaylistEdits, track: Track): void {
    edits.removed = edits.removed.filter(r => !sameTrack(r, track));
    edits.added ??= [];
    if (!edits.added.some(a => sameTrack(a, track))) {
      // Counts travel with the song: stored ones are applied by song, and any
      // seeded by the old playlist file stay on this copy.
      edits.added.push({ ...track, artists: [...track.artists] });
    }
  }

  async removeTrack(playlistName: string, track: TrackKey): Promise<void> {
    this.markRemoved(await this.editsFor(playlistName), track);
    await this.persist();
  }

  /**
   * Move a song from one playlist to another, saved as a single write. Moving it
   * back later restores it in the original playlist (its removal there is cleared).
   * The song keeps its vote counts.
   */
  async moveTrack(fromPlaylist: string, toPlaylist: string, track: Track): Promise<void> {
    const from = await this.editsFor(fromPlaylist);
    const to = await this.editsFor(toPlaylist);
    this.markRemoved(from, track);
    this.markAdded(to, track);
    await this.persist();
  }

  /** Add one thumbs-up to the song, starting from `current` the first time. Returns the new count. */
  addThumbsUp(track: TrackKey, current = 0): Promise<number> {
    return this.addVote('thumbsUp', track, current);
  }

  /** Add one thumbs-down to the song, starting from `current` the first time. Returns the new count. */
  addThumbsDown(track: TrackKey, current = 0): Promise<number> {
    return this.addVote('thumbsDown', track, current);
  }

  private async addVote(kind: VoteKind, track: TrackKey, current: number): Promise<number> {
    const data = await this.load();
    let song = data.votes.find(v => sameTrack(v, track));
    if (!song) {
      song = { name: track.name, artists: [...track.artists] };
      data.votes.push(song);
    }
    const count = (song[kind] ?? current) + 1;
    song[kind] = count;
    await this.persist();
    return count;
  }
}
