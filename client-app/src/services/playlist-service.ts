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

  constructor(playlistsDir: string) {
    this.playlistsDir = playlistsDir;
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
    const playlist = await this.loadPlaylist(fileName);
    const index = playlist.tracks.findIndex(t => isSameTrack(t, track));
    if (index === -1) return null;

    playlist.tracks.splice(index, 1);
    await fs.writeFile(path.join(this.playlistsDir, fileName), JSON.stringify(playlist, null, 2));
    return playlist;
  }
}
