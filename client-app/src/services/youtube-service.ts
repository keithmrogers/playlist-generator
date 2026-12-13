import { create as createYoutubeDl } from 'youtube-dl-exec';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { existsSync } from 'fs';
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

// Prefer ffmpeg-static's binary; fall back to the system ffmpeg (installed in the container).
let ffmpegStaticPath: string | null = null;
try {
  ffmpegStaticPath = require('ffmpeg-static') as string | null;
} catch {
  // not installed; use the system ffmpeg
}
const FFMPEG_BIN: string = ffmpegStaticPath && existsSync(ffmpegStaticPath) ? ffmpegStaticPath : 'ffmpeg';

const noop = () => {};

/** SIGINT, then SIGTERM at 100ms, then SIGKILL at 500ms, stopping once the process has exited. */
function killProcess(proc: ChildProcess): void {
  const running = () => proc.exitCode === null && proc.signalCode === null;
  proc.kill('SIGINT');
  setTimeout(() => { if (running()) proc.kill('SIGTERM'); }, 100);
  setTimeout(() => { if (running()) proc.kill('SIGKILL'); }, 500);
}

/** A running yt-dlp (→ ffmpeg) pipeline. `cancel` stops only this pipeline. */
export interface AudioStreamHandle {
  stream: Readable;
  cancel(): void;
}

export interface YouTubeVideo {
  id: string;
  title: string;
  url: string;
}

export type AudioFormat = 'webm' | 'mp3';

export class YouTubeService {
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

  private ytdlpStreamArgs(url: string): string[] {
    return [
      url,
      '-o', '-',
      '-f', 'bestaudio[ext=webm]/bestaudio/best',
      '--quiet',
      '--no-update',
      '--no-playlist',
      // Leave player_client at yt-dlp's default: forcing android,web now gets
      // image-only formats (SABR), and yt-dlp tracks working clients itself.
      '--js-runtimes', `node:${process.execPath}`,
    ];
  }

  /**
   * Start streaming a video's audio.
   * - `webm`: yt-dlp's audio as-is, for Discord (demuxProbe reads WebM/Opus).
   * - `mp3`: yt-dlp piped through ffmpeg, for the browser. A plain MP3 stream
   *   plays everywhere, including iPhone Safari, which is unreliable with WebM/Opus.
   *
   * Each call gets its own processes, and the handle's `cancel()` stops only
   * those. `AudioCache` owns the handles and cancels them when a song is dropped.
   */
  openAudio(url: string, format: AudioFormat): AudioStreamHandle {
    const ytdlp = spawn(YTDLP_BIN, this.ytdlpStreamArgs(url), { stdio: ['ignore', 'pipe', 'pipe'] });
    // Log what yt-dlp says: with --quiet, stderr only carries warnings and
    // errors, and a failed stream otherwise just looks like an instantly
    // finished track.
    // Skip it once we cancel: a killed yt-dlp reports "Interrupted by user".
    let cancelled = false;
    ytdlp.stderr?.on('error', noop);
    ytdlp.stderr?.on('data', (chunk: Buffer) => {
      if (cancelled) return;
      const text = chunk.toString().trim();
      if (text) console.warn(`[yt-dlp] ${text}`);
    });
    const procs: ChildProcess[] = [ytdlp];
    let stream: Readable | null = ytdlp.stdout;

    if (format === 'mp3') {
      const ffmpeg = spawn(
        FFMPEG_BIN,
        ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-b:a', '160k', '-f', 'mp3', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'] }
      );
      procs.push(ffmpeg);
      if (ytdlp.stdout && ffmpeg.stdin) ytdlp.stdout.pipe(ffmpeg.stdin);
      stream = ffmpeg.stdout;
    }

    // Silence spawn failures and broken pipes after cancellation
    for (const proc of procs) {
      proc.on('error', noop);
      proc.stdin?.on('error', noop);
      proc.stdout?.on('error', noop);
    }
    if (!stream) {
      procs.forEach(killProcess);
      throw new Error('Failed to create audio stream');
    }

    return {
      stream,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        procs.forEach(killProcess);
      },
    };
  }
}
