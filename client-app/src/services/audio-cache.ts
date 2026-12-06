import { Readable } from 'stream';
import type { Track } from './playlist-service.js';
import type { AudioFormat, AudioStreamHandle, YouTubeService } from './youtube-service.js';

export interface AudioCacheOptions {
  /** When to start downloading the next song:
   *  - `'delay'`: `prefetchDelayMs` after `prefetch()` is called, so the
   *    current song's download gets going first (local/browser mode).
   *  - `'downloaded'`: only once the current song has finished downloading, so
   *    two yt-dlp processes never run at once (Discord, which needs every 20 ms
   *    audio frame on time and has no client buffer to hide CPU spikes). */
  prefetchAfter?: 'delay' | 'downloaded';
  /** With `prefetchAfter: 'delay'`, wait this long before fetching the next song. */
  prefetchDelayMs?: number;
  /** A prefetched song stops downloading at this size until it's played. */
  prefetchMaxBytes?: number;
  /** Keep at most this much of a song in memory for replays (e.g. Safari
   *  re-requesting the stream). Past it, only live readers are fed. */
  retainMaxBytes?: number;
  /** Buffer per reader before the download is paused (backpressure). */
  readerHighWaterMark?: number;
  /** Keep a song's audio for replays (`retainMaxBytes`). When false, audio is
   *  only held until the first reader takes it, and opening the same song
   *  again downloads it again (Discord reads each song once). */
  replayable?: boolean;
}

const DEFAULTS: Required<AudioCacheOptions> = {
  prefetchAfter: 'delay',
  prefetchDelayMs: 3_000,
  prefetchMaxBytes: 8 * 1024 * 1024,
  retainMaxBytes: 32 * 1024 * 1024,
  readerHighWaterMark: 1024 * 1024,
  replayable: true,
};

type TrackKey = Pick<Track, 'name' | 'artists'>;
const keyOf = (t: TrackKey) => JSON.stringify([t.name, t.artists]);
const queryOf = (t: TrackKey) => `${t.name} ${t.artists.join(' ')}`;

/** One song's audio, downloaded once and replayable to any number of readers. */
class BufferedSong {
  readonly track: TrackKey;
  readonly ready: Promise<'ok' | 'none'>;
  failed = false;
  bytes = 0;
  ended = false;
  private serving = false;
  private destroyed = false;
  private handle?: AudioStreamHandle;
  private source?: Readable;
  private chunks: Buffer[] = [];
  private retained = 0;
  private replayable = true;
  private readers = new Set<Readable>();
  /** Readers that asked for more data (`_read`) and haven't been pushed any since. */
  private wanting = new Set<Readable>();

  constructor(
    track: TrackKey,
    private opts: Required<AudioCacheOptions>,
    start: () => Promise<AudioStreamHandle | null>,
    private onEnded: () => void = () => {}
  ) {
    this.track = track;
    this.ready = start().then(
      handle => {
        if (!handle) {
          this.failed = true;
          return 'none' as const;
        }
        if (this.destroyed) {
          handle.cancel();
          return 'none' as const;
        }
        this.attach(handle);
        return 'ok' as const;
      },
      err => {
        this.failed = true;
        throw err;
      }
    );
    // A prefetch nobody ends up using must not raise an unhandled rejection
    this.ready.catch(() => {});
  }

  /** Mark as playing now: lifts the prefetch size limit. */
  serve(): void {
    this.serving = true;
    this.updateFlow();
  }

  private attach(handle: AudioStreamHandle): void {
    this.handle = handle;
    this.source = handle.stream;
    this.source.on('data', (chunk: Buffer) => this.onData(chunk));
    this.source.once('end', () => this.onEnd());
    this.source.once('close', () => this.onEnd());
    this.updateFlow();
  }

  private onData(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (this.replayable) {
      this.chunks.push(chunk);
      this.retained += chunk.length;
      if (this.retained > this.opts.retainMaxBytes && this.readers.size > 0) {
        // Too long to keep for replays; readers already listening carry on live
        this.replayable = false;
        this.chunks = [];
        this.retained = 0;
      }
    }
    for (const reader of this.readers) {
      this.wanting.delete(reader);
      reader.push(chunk);
    }
    this.updateFlow();
  }

  private onEnd(): void {
    if (this.ended) return;
    this.ended = true;
    // yt-dlp exited without audio (e.g. a transient 403): don't reuse it
    if (this.bytes === 0) this.failed = true;
    for (const reader of this.readers) reader.push(null);
    if (!this.destroyed) this.onEnded();
  }

  /** Pause the download when nothing needs more data yet, resume when something does. */
  private updateFlow(): void {
    if (!this.source || this.ended || this.destroyed) return;
    const pause =
      (!this.serving && this.bytes >= this.opts.prefetchMaxBytes) ||
      (this.replayable && this.readers.size === 0 && this.retained >= this.opts.retainMaxBytes) ||
      // Node calls _read() before taking the chunk it hands out, so a reader can
      // still look full when it asks for more. It won't ask again until it gets
      // a push, so a reader that asked must never hold the download paused.
      [...this.readers].some(r => !this.wanting.has(r) && r.readableLength >= r.readableHighWaterMark);
    if (pause) this.source.pause();
    else this.source.resume();
  }

  /** A new stream of the song from the start, or null if it's too long to replay. */
  reader(): Readable | null {
    if (!this.replayable || this.destroyed) return null;
    const reader = new Readable({
      highWaterMark: this.opts.readerHighWaterMark,
      read: () => {
        if (this.readers.has(reader)) this.wanting.add(reader);
        this.updateFlow();
      },
    });
    reader.on('error', () => {});
    for (const chunk of this.chunks) reader.push(chunk);
    if (!this.opts.replayable) {
      // Hand what was buffered to this one reader and keep nothing for replays
      this.replayable = false;
      this.chunks = [];
      this.retained = 0;
    }
    if (this.ended) {
      reader.push(null);
    } else {
      this.readers.add(reader);
      reader.once('close', () => {
        this.readers.delete(reader);
        this.wanting.delete(reader);
        this.updateFlow();
      });
    }
    this.updateFlow();
    return reader;
  }

  /** Stop the download and end every reader. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.handle?.cancel();
    for (const reader of this.readers) reader.push(null);
    this.readers.clear();
    this.wanting.clear();
    this.chunks = [];
    this.retained = 0;
  }
}

export interface AudioCacheStatus {
  current: { name: string; bytes: number; ended: boolean } | null;
  next: { name: string; bytes: number; ended: boolean; failed: boolean } | null;
}

/**
 * Fetches songs' audio and keeps the one playing now plus the one up next, so
 * the next song is already downloading before the current one ends (no
 * "buffering" gap between songs).
 *
 * - `open(track)` returns a stream of that song from the start, using the
 *   prefetched download when it's the song that was fetched ahead. Opening a
 *   different song drops the old ones and stops their downloads.
 * - `prefetch(track)` starts fetching the next song in the background after
 *   `prefetchDelayMs` (or, with `prefetchAfter: 'downloaded'`, once the current
 *   song has finished downloading), up to `prefetchMaxBytes` until it plays.
 *
 * Opening the same song again (Safari probes a media URL, then re-requests it)
 * replays from the buffer instead of downloading it twice (unless
 * `replayable: false`).
 */
export class AudioCache {
  private songs = new Map<string, BufferedSong>();
  private currentKey?: string;
  private nextKey?: string;
  private prefetchTimer?: ReturnType<typeof setTimeout>;
  /** With `prefetchAfter: 'downloaded'`: the next song, waiting for the current download to finish */
  private pendingPrefetch?: { key: string; track: TrackKey };
  private opts: Required<AudioCacheOptions>;

  constructor(private yt: YouTubeService, private format: AudioFormat, opts: AudioCacheOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  private start(track: TrackKey): BufferedSong {
    const key = keyOf(track);
    const song = new BufferedSong(
      track,
      this.opts,
      async () => {
        const video = await this.yt.search(queryOf(track));
        if (!video) return null;
        return this.yt.openAudio(video.url, this.format);
      },
      () => {
        if (this.currentKey === key && this.songs.get(key) === song) this.startPendingPrefetch();
      }
    );
    this.songs.set(key, song);
    return song;
  }

  private forget(key: string | undefined): void {
    if (key === undefined) return;
    this.songs.get(key)?.destroy();
    this.songs.delete(key);
  }

  private cancelPrefetchTimer(): void {
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = undefined;
    this.pendingPrefetch = undefined;
  }

  /**
   * Start the waiting prefetch (`prefetchAfter: 'downloaded'`) unless the
   * current song is still downloading. A pending prefetch that is no longer
   * the next song, or is already held, is dropped.
   */
  private startPendingPrefetch(): void {
    const pending = this.pendingPrefetch;
    if (!pending) return;
    if (this.nextKey !== pending.key || this.songs.has(pending.key)) {
      this.pendingPrefetch = undefined;
      return;
    }
    const current = this.currentKey === undefined ? undefined : this.songs.get(this.currentKey);
    if (current && !current.ended && !current.failed) return;
    this.pendingPrefetch = undefined;
    this.start(pending.track);
  }

  /**
   * A stream of `track` from the start, or null when YouTube has no result.
   * Throws if the search or download fails, or if another song was opened meanwhile.
   */
  async open(track: TrackKey): Promise<AudioStreamHandle | null> {
    const key = keyOf(track);
    this.currentKey = key;
    if (this.nextKey === key) {
      this.nextKey = undefined;
      this.cancelPrefetchTimer();
    }
    for (const k of [...this.songs.keys()]) if (k !== key && k !== this.nextKey) this.forget(k);

    let song = this.songs.get(key);
    if (song?.failed) {
      this.forget(key);
      song = undefined;
    }
    song ??= this.start(track);
    song.serve();

    // Already downloaded (e.g. a fully prefetched song): the next one can start
    this.startPendingPrefetch();

    let result: 'ok' | 'none';
    try {
      result = await song.ready;
    } catch (err) {
      if (this.songs.get(key) === song) {
        this.forget(key);
        this.startPendingPrefetch();
      }
      throw err;
    }
    if (this.songs.get(key) !== song) throw new Error('Another song was opened meanwhile');
    if (result === 'none') {
      this.forget(key);
      this.startPendingPrefetch();
      return null;
    }

    const reader = song.reader();
    if (!reader) {
      // Too long to replay from memory: download it again
      this.forget(key);
      return this.open(track);
    }
    return { stream: reader, cancel: () => reader.destroy() };
  }

  /** Start fetching the song after the current one (or forget it, if none). */
  prefetch(track: TrackKey | undefined): void {
    const key = track && keyOf(track);
    if (key === this.nextKey) return;
    this.cancelPrefetchTimer();
    if (this.nextKey !== this.currentKey) this.forget(this.nextKey);
    this.nextKey = undefined;
    if (!track || !key || key === this.currentKey) return;

    this.nextKey = key;
    if (this.songs.has(key)) return;
    if (this.opts.prefetchAfter === 'downloaded') {
      this.pendingPrefetch = { key, track };
      this.startPendingPrefetch();
      return;
    }
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = undefined;
      if (this.nextKey === key && !this.songs.has(key)) this.start(track);
    }, this.opts.prefetchDelayMs);
  }

  /** Drop the song playing now (e.g. it stalled), so it isn't reused. */
  dropCurrent(): void {
    if (this.currentKey !== this.nextKey) this.forget(this.currentKey);
    this.currentKey = undefined;
    // Nothing is downloading for playback now, so a waiting prefetch can go
    this.startPendingPrefetch();
  }

  /** Drop everything (playlist switch, shutdown). */
  clear(): void {
    this.cancelPrefetchTimer();
    for (const key of [...this.songs.keys()]) this.forget(key);
    this.currentKey = undefined;
    this.nextKey = undefined;
  }

  /** Whether a song has been opened (i.e. this cache is in use for playback). */
  get active(): boolean {
    return this.currentKey !== undefined;
  }

  status(): AudioCacheStatus {
    const describe = (key: string | undefined) => {
      const song = key ? this.songs.get(key) : undefined;
      return song ? { name: song.track.name, bytes: song.bytes, ended: song.ended, failed: song.failed } : null;
    };
    const current = describe(this.currentKey);
    return {
      current: current && { name: current.name, bytes: current.bytes, ended: current.ended },
      next: describe(this.nextKey),
    };
  }
}
