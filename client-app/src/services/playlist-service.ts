import { promises as fs } from 'fs';
import path from 'path';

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
  /** How many times this song has been thumbs-upped as a good fit for the mood. */
  thumbsUp?: number;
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

export class PlaylistService {
  private playlistsDir: string;
  /** Tail of the pending read-modify-write chain for each playlist file. */
  private fileLocks = new Map<string, Promise<unknown>>();

  constructor(playlistsDir: string) {
    this.playlistsDir = playlistsDir;
  }

  /**
   * Run a read-modify-write on one playlist file after any earlier ones finish,
   * so rapid taps (e.g. several thumbs-ups in a row) can't overwrite each other.
   */
  private withFileLock<T>(fileName: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.fileLocks.get(fileName) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.fileLocks.set(fileName, tail);
    tail.then(() => {
      if (this.fileLocks.get(fileName) === tail) this.fileLocks.delete(fileName);
    });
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

  async loadPlaylist(fileName: string): Promise<Playlist> {
    const filePath = path.join(this.playlistsDir, fileName);
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data) as Playlist;
  }

  /**
   * Remove the first track matching `track` from the playlist in `fileName` and
   * write it back to the same file, keeping every other field. Returns the
   * updated playlist, or null when no track matched (the file is left untouched).
   */
  async removeTrack(fileName: string, track: Pick<Track, 'name' | 'artists'>): Promise<Playlist | null> {
    return this.withFileLock(fileName, async () => {
      const playlist = await this.loadPlaylist(fileName);
      const index = playlist.tracks.findIndex(t => isSameTrack(t, track));
      if (index === -1) return null;

      playlist.tracks.splice(index, 1);
      await fs.writeFile(path.join(this.playlistsDir, fileName), JSON.stringify(playlist, null, 2));
      return playlist;
    });
  }

  /**
   * Add one thumbs-up to the first track matching `track` and write the playlist
   * back to the same file. Every call counts (no per-session limit). Returns the
   * new count, or null when no track matched (the file is left untouched).
   */
  async thumbsUpTrack(fileName: string, track: Pick<Track, 'name' | 'artists'>): Promise<number | null> {
    return this.withFileLock(fileName, async () => {
      const playlist = await this.loadPlaylist(fileName);
      const match = playlist.tracks.find(t => isSameTrack(t, track));
      if (!match) return null;

      match.thumbsUp = (match.thumbsUp ?? 0) + 1;
      await fs.writeFile(path.join(this.playlistsDir, fileName), JSON.stringify(playlist, null, 2));
      return match.thumbsUp;
    });
  }
}
