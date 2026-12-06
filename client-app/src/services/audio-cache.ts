import { Readable } from 'stream';
import type { Track } from './playlist-service.js';
import type { AudioFormat, AudioStreamHandle, YouTubeService } from './youtube-service.js';
import { audioEvent, kb, songLabel } from './audio-debug.js';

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

/** A reader of one song, and the audio it hasn't been handed yet. */
interface ReaderEntry {
  reader: Readable;
  /** Chunks not yet pushed to `reader`. */
  queue: Buffer[];
  queued: number;
  /** The reader asked for data (`_read`) and hasn't been pushed any since. */
  wanting: boolean;
}

/**
 * One song's audio, downloaded once and replayable to any number of readers.
 *
 * Each reader is handed one chunk per `_read`, and its end only once every
 * chunk has been taken. `demuxProbe` relies on this: once it has found the
 * format it puts the bytes it read back with `push()`, which fails (and kills
 * the song) if the end was already queued, and lands out of order if later
 * chunks were already buffered in the reader.
 */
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
  private readers = new Set<ReaderEntry>();
  /** The download is paused (backpressure or the prefetch limit). */
  paused = false;
  private readonly startedAt = Date.now();
  private firstDataAt?: number;

  constructor(
    track: TrackKey,
    private opts: Required<AudioCacheOptions>,
    start: () => Promise<AudioStreamHandle | null>,
    private onEnded: () => void = () => {},
    private logSource = 'cache'
  ) {
    this.track = track;
    this.log('download requested');
    this.ready = start().then(
      handle => {
        if (!handle) {
          this.failed = true;
          this.log('no YouTube result');
          return 'none' as const;
        }
        if (this.destroyed) {
          handle.cancel();
          return 'none' as const;
        }
        this.log(`download started after ${this.since()}`);
        this.attach(handle);
        return 'ok' as const;
      },
      err => {
        this.failed = true;
        this.log(`download failed after ${this.since()}: ${String(err?.message ?? err)}`);
        throw err;
      }
    );
    // A prefetch nobody ends up using must not raise an unhandled rejection
    this.ready.catch(() => {});
  }

  private log(message: string, detail = false): void {
    audioEvent(this.logSource, `${songLabel(this.track)}: ${message}`, detail);
  }

  private since(from = this.startedAt): string {
    return `${((Date.now() - from) / 1000).toFixed(1)}s`;
  }

  /** Audio downloaded but not yet taken by the reader furthest behind. */
  get backlog(): number {
    return Math.max(0, ...[...this.readers].map(e => e.queued));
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
    if (this.firstDataAt === undefined) {
      this.firstDataAt = Date.now();
      this.log(`first audio after ${this.since()}`);
    }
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
    for (const entry of this.readers) {
      entry.queue.push(chunk);
      entry.queued += chunk.length;
      this.feed(entry);
    }
    this.updateFlow();
  }

  private onEnd(): void {
    if (this.ended) return;
    this.ended = true;
    // yt-dlp exited without audio (e.g. a transient 403): don't reuse it
    if (this.bytes === 0) this.failed = true;
    if (!this.destroyed) {
      const backlog = [...this.readers].map(e => kb(e.queued)).join(', ');
      this.log(
        this.bytes === 0
          ? `download ended with no audio after ${this.since()}`
          : `download ended: ${kb(this.bytes)} in ${this.since()}` + (backlog ? `, reader backlog ${backlog}` : '')
      );
    }
    for (const entry of this.readers) this.feed(entry);
    if (!this.destroyed) this.onEnded();
  }

  /** Hand a reader that asked for data its next chunk, or its end once it has them all. */
  private feed(entry: ReaderEntry): void {
    if (!entry.wanting) return;
    const chunk = entry.queue.shift();
    if (chunk) {
      entry.queued -= chunk.length;
      entry.wanting = false;
      entry.reader.push(chunk);
    } else if (this.ended) {
      entry.wanting = false;
      this.readers.delete(entry);
      this.log('reader got the whole song');
      entry.reader.push(null);
    }
  }

  /** Pause the download when nothing needs more data yet, resume when something does. */
  private updateFlow(): void {
    if (!this.source || this.ended || this.destroyed) return;
    const pause =
      (!this.serving && this.bytes >= this.opts.prefetchMaxBytes) ||
      (this.replayable && this.readers.size === 0 && this.retained >= this.opts.retainMaxBytes) ||
      // A reader that's behind by its high-water mark holds the download until it catches up
      [...this.readers].some(e => e.queued >= this.opts.readerHighWaterMark);
    this.paused = pause;
    if (pause) this.source.pause();
    else this.source.resume();
  }

  /** A new stream of the song from the start, or null if it's too long to replay. */
  reader(): Readable | null {
    if (!this.replayable || this.destroyed) return null;
    const entry: ReaderEntry = {
      // Holds no read-ahead of its own: the queue is the buffer (see the class comment)
      reader: new Readable({
        highWaterMark: 0,
        read: () => {
          entry.wanting = true;
          this.feed(entry);
          this.updateFlow();
        },
      }),
      queue: [...this.chunks],
      queued: this.retained,
      wanting: false,
    };
    entry.reader.on('error', () => {});
    entry.reader.once('close', () => {
      if (this.readers.has(entry) && !this.destroyed) {
        this.log(`reader closed before the end (${kb(entry.queued)} not taken, download ${this.ended ? 'ended' : 'running'})`);
      }
      this.readers.delete(entry);
      this.updateFlow();
    });
    this.readers.add(entry);
    this.log(`reader opened: ${kb(entry.queued)} ready, download ${this.ended ? 'ended' : 'running'}`);
    if (!this.opts.replayable) {
      // Hand what was buffered to this one reader and keep nothing for replays
      this.replayable = false;
      this.chunks = [];
      this.retained = 0;
    }
    this.updateFlow();
    return entry.reader;
  }

  /** Stop the download and end every reader. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.log(this.ended ? 'dropped' : `dropped, download cancelled at ${kb(this.bytes)}`);
    this.handle?.cancel();
    for (const entry of this.readers) entry.reader.push(null);
    this.readers.clear();
    this.chunks = [];
    this.retained = 0;
  }
}

export interface AudioCacheStatus {
  current: { name: string; bytes: number; ended: boolean; paused: boolean; backlogBytes: number } | null;
  next: { name: string; bytes: number; ended: boolean; failed: boolean; paused: boolean } | null;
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
  /** Source name in the audio debug log. */
  private logSource: string;

  constructor(private yt: YouTubeService, private format: AudioFormat, opts: AudioCacheOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.logSource = format === 'webm' ? 'discord-cache' : 'local-cache';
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
      },
      this.logSource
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
    audioEvent(this.logSource, `prefetch of ${songLabel(pending.track)} can start now`);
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
    audioEvent(
      this.logSource,
      `open ${songLabel(track)}: ` +
        (song ? `prefetched (${kb(song.bytes)}, download ${song.ended ? 'ended' : 'running'})` : 'not prefetched')
    );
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
      audioEvent(this.logSource, `next song ${songLabel(track)}: waits for the current download to end`);
      this.pendingPrefetch = { key, track };
      this.startPendingPrefetch();
      return;
    }
    audioEvent(this.logSource, `next song ${songLabel(track)}: prefetch in ${this.opts.prefetchDelayMs} ms`, true);
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = undefined;
      if (this.nextKey === key && !this.songs.has(key)) this.start(track);
    }, this.opts.prefetchDelayMs);
  }

  /** Drop the song playing now (e.g. it stalled), so it isn't reused. */
  dropCurrent(): void {
    audioEvent(this.logSource, 'current song dropped');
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
      return song
        ? { name: song.track.name, bytes: song.bytes, ended: song.ended, failed: song.failed, paused: song.paused, backlogBytes: song.backlog }
        : null;
    };
    const current = describe(this.currentKey);
    return {
      current: current && {
        name: current.name,
        bytes: current.bytes,
        ended: current.ended,
        paused: current.paused,
        backlogBytes: current.backlogBytes,
      },
      next: (n => n && { name: n.name, bytes: n.bytes, ended: n.ended, failed: n.failed, paused: n.paused })(describe(this.nextKey)),
    };
  }
}
