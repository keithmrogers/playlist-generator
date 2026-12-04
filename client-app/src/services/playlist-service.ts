import { promises as fs } from 'fs';
import path from 'path';
import type { TrackEditsStore } from './track-edits.js';

export interface AudioFeatures {
  danceability: number;
  energy: number;
  tempo: number;
  valence: number;
  acousticness: number;
  instrumentalness: number;
  liveness: number;
  speechiness: number;
  [key: string]: any;
}

export interface Track {
  name: string;
  artists: string[];
  uri?: string;
  popularity?: number;
  tags?: string[];
  /**
   * How many times this song has been thumbs-upped. The count belongs to the
   * song, whatever playlist it's in. Comes from the edits store (or seeds it, if
   * set in the playlist file).
   */
  thumbsUp?: number;
  /**
   * How many times this song has been thumbs-downed. Count only: it doesn't
   * skip or remove the song. Belongs to the song like `thumbsUp`, and comes from
   * the edits store (or seeds it, if set in the playlist file).
   */
  thumbsDown?: number;
}

export interface Playlist {
  name: string;
  tags?: string[];
  tracks: Track[];
}

/** Tracks are identified by name plus the exact ordered artist list. */
export function isSameTrack(a: Pick<Track, 'name' | 'artists'>, b: Pick<Track, 'name' | 'artists'>): boolean {
  return (
    a.name === b.name &&
    a.artists.length === b.artists.length &&
    a.artists.every((artist, i) => artist === b.artists[i])
  );
}

/** A `tracks` array whose every track has a string name and an artists array. */
function isPlaylistShape(v: unknown): v is Playlist {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Partial<Playlist>;
  return (
    typeof p.name === 'string' &&
    Array.isArray(p.tracks) &&
    p.tracks.every(t => typeof t === 'object' && t !== null && typeof t.name === 'string' && Array.isArray(t.artists))
  );
}

export class PlaylistService {
  private playlistsDir: string;
  private edits?: TrackEditsStore;
  /** Tail of the pending read-check-edit chain. One chain for all edits, so a
   *  move (which touches two playlists) can't deadlock with another edit. */
  private editLock: Promise<unknown> = Promise.resolve();

  /**
   * Playlist files are only ever read. Soundboard edits (removed songs, thumbs-up
   * counts) go to `edits`, so the playlists folder can be mounted read-only.
   */
  constructor(playlistsDir: string, edits?: TrackEditsStore) {
    this.playlistsDir = playlistsDir;
    this.edits = edits;
  }

  private requireEdits(): TrackEditsStore {
    if (!this.edits) throw new Error('No edits store configured');
    return this.edits;
  }

  /**
   * Run a read-check-edit after any earlier ones finish, so rapid taps (e.g.
   * several thumbs-ups in a row) can't overwrite each other.
   */
  private withEditLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.editLock.catch(() => {}).then(fn);
    this.editLock = run.catch(() => {});
    return run;
  }

  async savePlaylist(playlist: Playlist): Promise<string> {
    // ensure directory exists
    await fs.mkdir(this.playlistsDir, { recursive: true });
    const safeFileName = `${playlist.name.replace(/[\\/ ]/g, '_')}.json`;
    const filePath = path.join(this.playlistsDir, safeFileName);
    
    await fs.writeFile(filePath, JSON.stringify(playlist, null, 2));
    return filePath;
  }

  async getPlaylists(): Promise<string[]> {
    try {
      const files = await fs.readdir(this.playlistsDir);
      return files.filter(file => file.endsWith('.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await fs.mkdir(this.playlistsDir, { recursive: true });
        return [];
      }
      throw error;
    }
  }

  /** Load a playlist file with soundboard edits applied (removed songs hidden, thumbs-up counts set). */
  async loadPlaylist(fileName: string): Promise<Playlist> {
    const filePath = path.join(this.playlistsDir, fileName);
    const data = await fs.readFile(filePath, 'utf-8');
    const playlist = JSON.parse(data) as Playlist;
    if (!this.edits) return playlist;
    // Other files only matter for reconciling vote counts, so skip reading them when there are none
    const allFiles = (await this.edits.hasVotes()) ? await this.readAllFiles() : undefined;
    return this.edits.apply(playlist, allFiles);
  }

  /**
   * Every playlist file as read from disk, so the edits store can tell whether
   * all of them already carry a song's vote counts. Undefined if any can't be
   * read or isn't shaped like a playlist, in which case the store keeps its
   * counts. A bad file isn't skipped, since it might hold a copy of the song
   * without the count.
   */
  private async readAllFiles(): Promise<Playlist[] | undefined> {
    try {
      const files = await fs.readdir(this.playlistsDir);
      const playlists = await Promise.all(
        files
          .filter(f => f.endsWith('.json'))
          .map(async f => JSON.parse(await fs.readFile(path.join(this.playlistsDir, f), 'utf-8')) as unknown)
      );
      return playlists.every(isPlaylistShape) ? playlists : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Remove the first track matching `track` from the playlist in `fileName`. The
   * playlist file isn't touched; the removal is recorded in the edits store and
   * applied on every load. Returns the updated playlist, or null when no track matched.
   */
  async removeTrack(fileName: string, track: Pick<Track, 'name' | 'artists'>): Promise<Playlist | null> {
    const edits = this.requireEdits();
    return this.withEditLock(async () => {
      const playlist = await this.loadPlaylist(fileName);
      const index = playlist.tracks.findIndex(t => isSameTrack(t, track));
      if (index === -1) return null;

      await edits.removeTrack(playlist.name, track);
      playlist.tracks.splice(index, 1);
      return playlist;
    });
  }

  /**
   * Add one thumbs-up to the song matching `track`, recorded in the edits store.
   * The song must be in this playlist, but the count belongs to the song, so it
   * shows in every playlist that has it. Every call here counts; the soundboard
   * route and the Discord buttons limit votes to one per voter per song play
   * through `castVote` (now-playing-message.ts). Returns the new count, or null
   * when no track matched.
   */
  async thumbsUpTrack(fileName: string, track: Pick<Track, 'name' | 'artists'>): Promise<number | null> {
    const edits = this.requireEdits();
    return this.withEditLock(async () => {
      const playlist = await this.loadPlaylist(fileName);
      const match = playlist.tracks.find(t => isSameTrack(t, track));
      if (!match) return null;

      return edits.addThumbsUp(track, match.thumbsUp ?? 0);
    });
  }

  /**
   * Add one thumbs-down to the song matching `track`, recorded in the edits
   * store. Like `thumbsUpTrack`, the song must be in this playlist and the count
   * belongs to the song. Returns the new count, or null when no track matched.
   */
  async thumbsDownTrack(fileName: string, track: Pick<Track, 'name' | 'artists'>): Promise<number | null> {
    const edits = this.requireEdits();
    return this.withEditLock(async () => {
      const playlist = await this.loadPlaylist(fileName);
      const match = playlist.tracks.find(t => isSameTrack(t, track));
      if (!match) return null;

      return edits.addThumbsDown(track, match.thumbsDown ?? 0);
    });
  }

  /**
   * Move the first track matching `track` from the playlist in `fromFile` to the
   * one in `toFile`, recorded in the edits store (no playlist file is written).
   * Returns both updated playlists and the moved track, or null when no track matched.
   */
  async moveTrack(
    fromFile: string,
    toFile: string,
    track: Pick<Track, 'name' | 'artists'>
  ): Promise<{ from: Playlist; to: Playlist; track: Track } | null> {
    const edits = this.requireEdits();
    return this.withEditLock(async () => {
      const from = await this.loadPlaylist(fromFile);
      const to = await this.loadPlaylist(toFile);
      if (from.name === to.name) throw new Error('Source and target playlist are the same');
      const index = from.tracks.findIndex(t => isSameTrack(t, track));
      if (index === -1) return null;

      const [moved] = from.tracks.splice(index, 1);
      await edits.moveTrack(from.name, to.name, moved!);
      return { from, to: await this.loadPlaylist(toFile), track: moved! };
    });
  }
}
