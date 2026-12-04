import { promises as fs } from 'fs';
import path from 'path';
import type { Playlist, Track } from './playlist-service.js';

type TrackKey = Pick<Track, 'name' | 'artists'>;

interface PlaylistEdits {
  /** Songs removed from this playlist; hidden whenever it's loaded */
  removed: TrackKey[];
  /** Songs moved into this playlist from another one; appended whenever it's loaded */
  added?: Track[];
  /** Thumbs-up counts for songs that fit this playlist's mood */
  thumbsUp: Array<TrackKey & { count: number }>;
  /** Thumbs-down counts for songs that don't fit this playlist's mood (missing in older files) */
  thumbsDown?: Array<TrackKey & { count: number }>;
}

type VoteKind = 'thumbsUp' | 'thumbsDown';

interface EditsFile {
  version: 1;
  playlists: Record<string, PlaylistEdits>;
}

function sameTrack(a: TrackKey, b: TrackKey): boolean {
  return (
    a.name === b.name &&
    a.artists.length === b.artists.length &&
    a.artists.every((artist, i) => artist === b.artists[i])
  );
}

/**
 * Edits made from the soundboard (removed songs, thumbs-up/down counts), kept in their
 * own writable JSON file so the playlist files can stay read-only and be
 * re-copied without losing them. Keyed by playlist name.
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
      try {
        const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf-8')) as Partial<EditsFile>;
        this.data = { version: 1, playlists: parsed.playlists ?? {} };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[TrackEditsStore] couldn't read ${this.filePath}; starting empty:`, err);
        }
        this.data = { version: 1, playlists: {} };
      }
      return this.data;
    })();
    return this.loading;
  }

  private async editsFor(playlistName: string): Promise<PlaylistEdits> {
    const data = await this.load();
    return (data.playlists[playlistName] ??= { removed: [], thumbsUp: [] });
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
   * stored thumbs-up and thumbs-down counts applied.
   *
   * `playlist` must be the playlist file as read from disk. Edits that file
   * already reflects are dropped first (see `prune`), so once the playlists are
   * re-copied with the edits folded in, the store forgets them.
   */
  async apply(playlist: Playlist): Promise<Playlist> {
    const data = await this.load();
    const edits = data.playlists[playlist.name];
    if (!edits) return playlist;
    if (this.prune(edits, playlist)) {
      if (
        !edits.removed.length &&
        !edits.added?.length &&
        !edits.thumbsUp.length &&
        !edits.thumbsDown?.length
      ) {
        delete data.playlists[playlist.name];
      }
      await this.persist();
    }
    const kept = playlist.tracks.filter(t => !edits.removed.some(r => sameTrack(r, t)));
    const movedIn = (edits.added ?? []).filter(
      a => !kept.some(t => sameTrack(t, a)) && !edits.removed.some(r => sameTrack(r, a))
    );
    return {
      ...playlist,
      tracks: [...kept, ...movedIn].map(t => {
        const up = edits.thumbsUp.find(e => sameTrack(e, t));
        const down = edits.thumbsDown?.find(e => sameTrack(e, t));
        if (!up && !down) return t;
        return {
          ...t,
          ...(up && { thumbsUp: up.count }),
          ...(down && { thumbsDown: down.count }),
        };
      }),
    };
  }

  /**
   * Drop edits the playlist file already reflects, i.e. ones the campaign repo
   * has folded in and re-copied. Returns true if anything was dropped.
   *
   * - a removal whose song is no longer in the file
   * - a moved-in song the file now contains
   * - a thumbs-up or thumbs-down count the file already carries, or one for a
   *   song that is in neither the file nor the moved-in list
   *
   * Without this, a stale removal would hide the song if the repo ever added it
   * back.
   */
  private prune(edits: PlaylistEdits, file: Playlist): boolean {
    const inFile = (t: TrackKey) => file.tracks.find(f => sameTrack(f, t));
    const size = () =>
      edits.removed.length +
      (edits.added?.length ?? 0) +
      edits.thumbsUp.length +
      (edits.thumbsDown?.length ?? 0);
    const before = size();

    edits.removed = edits.removed.filter(r => inFile(r));
    if (edits.added) edits.added = edits.added.filter(a => !inFile(a));
    const keepCount = (kind: VoteKind) => (e: TrackKey & { count: number }) => {
      const fileTrack = inFile(e);
      if (fileTrack) return fileTrack[kind] !== e.count;
      return (edits.added ?? []).some(a => sameTrack(a, e));
    };
    edits.thumbsUp = edits.thumbsUp.filter(keepCount('thumbsUp'));
    if (edits.thumbsDown) edits.thumbsDown = edits.thumbsDown.filter(keepCount('thumbsDown'));

    return size() !== before;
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
      // Votes belong to the old mood, so the song starts fresh here
      const { thumbsUp: _up, thumbsDown: _down, ...rest } = track;
      edits.added.push({ ...rest, artists: [...track.artists] });
    }
  }

  async removeTrack(playlistName: string, track: TrackKey): Promise<void> {
    this.markRemoved(await this.editsFor(playlistName), track);
    await this.persist();
  }

  /**
   * Move a song from one playlist to another, saved as a single write. Moving it
   * back later restores it in the original playlist (its removal there is cleared).
   */
  async moveTrack(fromPlaylist: string, toPlaylist: string, track: Track): Promise<void> {
    const from = await this.editsFor(fromPlaylist);
    const to = await this.editsFor(toPlaylist);
    this.markRemoved(from, track);
    this.markAdded(to, track);
    await this.persist();
  }

  /** Add one thumbs-up, starting from `current` the first time. Returns the new count. */
  addThumbsUp(playlistName: string, track: TrackKey, current = 0): Promise<number> {
    return this.addVote('thumbsUp', playlistName, track, current);
  }

  /** Add one thumbs-down, starting from `current` the first time. Returns the new count. */
  addThumbsDown(playlistName: string, track: TrackKey, current = 0): Promise<number> {
    return this.addVote('thumbsDown', playlistName, track, current);
  }

  private async addVote(kind: VoteKind, playlistName: string, track: TrackKey, current: number): Promise<number> {
    const edits = await this.editsFor(playlistName);
    const list = (edits[kind] ??= []);
    let entry = list.find(e => sameTrack(e, track));
    if (!entry) {
      entry = { name: track.name, artists: [...track.artists], count: current };
      list.push(entry);
    }
    entry.count += 1;
    const count = entry.count;
    await this.persist();
    return count;
  }
}
