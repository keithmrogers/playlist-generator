import { create as createYoutubeDl } from 'youtube-dl-exec';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import type { ChildProcess } from 'child_process';
import type { YouTubeCache } from './youtube-cache.js';

// Prefer the bundled binary; fall back to system yt-dlp when the bundled
// binary wasn't downloaded (e.g. YOUTUBE_DL_SKIP_DOWNLOAD=true in Docker).
const require = createRequire(import.meta.url);
let YTDLP_BIN: string;
try {
  YTDLP_BIN = require.resolve('youtube-dl-exec/bin/yt-dlp');
} catch {
  YTDLP_BIN = 'yt-dlp';
}
// Search and the health check must use the same binary as streaming; the
// default youtube-dl-exec instance always points at the bundled path.
const youtubedl = createYoutubeDl(YTDLP_BIN);

export interface YouTubeVideo {
  id: string;
  title: string;
  url: string;
}

export class YouTubeService {
  private currentProcess?: ChildProcess;
  private cache?: YouTubeCache;

  constructor(cache?: YouTubeCache) {
    this.cache = cache;
  }

  /** Ensure yt-dlp binary is installed and on PATH */
  async healthCheck(): Promise<void> {
    try {
      await youtubedl.exec('--version', { quiet: true });
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        throw new Error(
          'yt-dlp binary not found. Please install yt-dlp (e.g., pip install yt-dlp) or ensure it is on your PATH'
        );
      }
      throw err;
    }
  }

  async search(query: string): Promise<YouTubeVideo | null> {
    // Colons confuse yt-dlp into treating the query as a URL scheme (e.g. "Metamorphosis: Two" → protocol "Metamorphosis:")
    const safeQuery = query.replace(/:/g, ' ');

    if (this.cache) {
      const cached = await this.cache.get(safeQuery);
      if (cached) {
        console.log(`[YouTubeService] cache hit for: "${query}"`);
        return cached;
      }
    }

    let results: any;
    try {
        results = await youtubedl.exec(safeQuery, {
        dumpSingleJson: true,
        defaultSearch: 'ytsearch1',
        quiet: true,
        // jsRuntimes not yet in type definitions
        ...({ jsRuntimes: `node:${process.execPath}` } as object),
      } as Parameters<typeof youtubedl.exec>[1]);
    } catch (err: any) {
      console.error(`[YouTubeService] yt-dlp search error:`, err);
      if (err.code === 'ENOENT') {
        throw new Error('Failed to spawn yt-dlp for search. Please ensure yt-dlp is installed and accessible');
      }
      throw err;
    }
    const parsedResults = JSON.parse(results.stdout);
    if (!parsedResults || !parsedResults.entries || !parsedResults.entries.length) {
      console.warn(`[YouTubeService] No search results found for: "${query}"`);
      return null;
    }
    const video = parsedResults.entries[0];
    const result: YouTubeVideo = {
      id: video.id ?? '',
      title: video.title ?? '',
      url: video.webpage_url ?? ''
    };

    if (this.cache) {
      await this.cache.set(safeQuery, result).catch(err =>
        console.warn(`[YouTubeService] failed to write cache:`, err)
      );
    }

    return result;
  }

  async getAudioStream(url: string): Promise<Readable> {
    // Spawn yt-dlp directly for continuous audio streaming
    const args = [
      url,
      '-o', '-',
      '-f', 'bestaudio[ext=webm]/bestaudio/best',
      '--quiet',
      '--no-update',
      '--no-playlist',
      // Leave player_client at yt-dlp's default: forcing android,web now gets
      // image-only formats (SABR), and yt-dlp tracks working clients itself.
    ];
    const proc = spawn(YTDLP_BIN, [...args, '--js-runtimes', `node:${process.execPath}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.currentProcess = proc;
    // Suppress errors on subprocess and its stderr, but log what yt-dlp says:
    // with --quiet, stderr only carries warnings and errors, and a failed
    // stream otherwise just looks like an instantly finished track.
    proc.on('error', (err) => console.error(`[YouTubeService] failed to spawn yt-dlp:`, err.message));
    proc.stderr.on('error', () => {});
    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) console.warn(`[yt-dlp] ${text}`);
    });
    proc.on('close', () => { this.currentProcess = undefined; });
    const stream = proc.stdout;
    if (!stream) {
      throw new Error('Failed to create audio stream');
    }
    // Suppress stream errors (e.g., broken pipe) after cancellation
    stream.on('error', () => {});
    return stream;
  }

  /** Cancel any in-flight yt-dlp audio stream */
  public cancelStream(): void {
    if (this.currentProcess) {
      const proc = this.currentProcess;
      // first try to interrupt gracefully
      proc.kill('SIGINT');
      // if still running, try termination
      setTimeout(() => { if (!proc.killed) proc.kill('SIGTERM'); }, 100);
      // if still running after timeout, force kill
      setTimeout(() => { if (!proc.killed) proc.kill('SIGKILL'); }, 500);
      this.currentProcess = undefined;
    }
  }

  /** Cleanup the YouTubeService, cancelling any active process */
  public destroy(): void {
    this.cancelStream();
  }
}
