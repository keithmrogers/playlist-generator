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

/** A running yt-dlp → ffmpeg pipeline. `cancel` stops only this pipeline. */
export interface AudioStreamHandle {
  stream: Readable;
  cancel(): void;
}

export interface YouTubeVideo {
  id: string;
  title: string;
  url: string;
}

export class YouTubeService {
  private currentProcess?: ChildProcess;
  private currentMp3?: AudioStreamHandle;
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
      // Prefer mixed web/android clients; this avoids frequent 403 failures
      // when YouTube temporarily restricts one client profile.
      '--extractor-args', 'youtube:player_client=android,web',
      '--js-runtimes', `node:${process.execPath}`,
    ];
  }

  async getAudioStream(url: string): Promise<Readable> {
    // Spawn yt-dlp directly for continuous audio streaming
    const proc = spawn(YTDLP_BIN, this.ytdlpStreamArgs(url), { stdio: ['ignore', 'pipe', 'pipe'] });
    this.currentProcess = proc;
    // Suppress errors on subprocess and its stderr
    proc.on('error', () => {});
    proc.stderr.on('error', () => {});
    proc.on('close', () => { this.currentProcess = undefined; });
    const stream = proc.stdout;
    if (!stream) {
      throw new Error('Failed to create audio stream');
    }
    // Suppress stream errors (e.g., broken pipe) after cancellation
    stream.on('error', () => {});
    return stream;
  }

  /**
   * Stream a video's audio as MP3 for the browser (local mode): yt-dlp's audio is
   * piped through ffmpeg. A plain MP3 stream plays in every browser, including
   * iPhone Safari, which is unreliable with WebM/Opus and with unseekable media.
   *
   * The returned handle's `cancel()` stops only this pipeline, so a request that
   * closes late (Safari probes the URL, then re-requests it) can't kill a newer stream.
   */
  startMp3Stream(url: string): AudioStreamHandle {
    const ytdlp = spawn(YTDLP_BIN, this.ytdlpStreamArgs(url), { stdio: ['ignore', 'pipe', 'ignore'] });
    const ffmpeg = spawn(
      FFMPEG_BIN,
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-b:a', '160k', '-f', 'mp3', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    // Silence spawn failures and broken pipes after cancellation
    for (const proc of [ytdlp, ffmpeg] as ChildProcess[]) {
      proc.on('error', noop);
      proc.stdin?.on('error', noop);
      proc.stdout?.on('error', noop);
    }
    if (!ytdlp.stdout || !ffmpeg.stdin || !ffmpeg.stdout) {
      killProcess(ytdlp);
      killProcess(ffmpeg);
      throw new Error('Failed to create audio stream');
    }
    ytdlp.stdout.pipe(ffmpeg.stdin);

    let cancelled = false;
    const handle: AudioStreamHandle = {
      stream: ffmpeg.stdout,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        killProcess(ytdlp);
        killProcess(ffmpeg);
        if (this.currentMp3 === handle) this.currentMp3 = undefined;
      },
    };
    this.currentMp3 = handle;
    return handle;
  }

  /** Cancel any in-flight audio stream (the Discord yt-dlp stream and the latest MP3 stream) */
  public cancelStream(): void {
    if (this.currentProcess) {
      killProcess(this.currentProcess);
      this.currentProcess = undefined;
    }
    this.currentMp3?.cancel();
  }

  /** Cleanup the YouTubeService, cancelling any active process */
  public destroy(): void {
    this.cancelStream();
  }
}
