import { jest } from '@jest/globals';
import { PassThrough, Readable, Writable } from 'stream';
import { readFileSync } from 'fs';
import { demuxProbe, StreamType } from '@discordjs/voice';
import { AudioCache } from '../../src/services/audio-cache.js';

const songA = { name: 'Song A', artists: ['X'] };
const songB = { name: 'Song B', artists: ['Y'] };
const songC = { name: 'Song C', artists: ['Z'] };

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const readAll = (r: Readable) =>
  new Promise<string>(resolve => {
    const parts: Buffer[] = [];
    r.on('data', c => parts.push(c));
    r.on('end', () => resolve(Buffer.concat(parts).toString()));
  });

/** A fake YouTubeService: each openAudio returns a PassThrough the test writes into. */
function fakeYt() {
  const sources: Record<string, { stream: PassThrough; cancel: jest.Mock }[]> = {};
  const yt = {
    search: jest.fn(async (query: string) => ({ id: query, title: query, url: `url:${query}` })),
    openAudio: jest.fn((url: string) => {
      const stream = new PassThrough();
      const handle = { stream, cancel: jest.fn(() => stream.destroy()) };
      (sources[url] ??= []).push(handle);
      return handle;
    }),
  };
  const source = (song: { name: string; artists: string[] }, i = 0) =>
    sources[`url:${song.name} ${song.artists.join(' ')}`]?.[i];
  return { yt, source };
}

describe('AudioCache', () => {
  let yt: ReturnType<typeof fakeYt>['yt'];
  let source: ReturnType<typeof fakeYt>['source'];
  let cache: AudioCache;
  const make = (opts = {}) => new AudioCache(yt as any, 'mp3', { prefetchDelayMs: 0, ...opts });

  beforeEach(() => {
    ({ yt, source } = fakeYt());
    cache = make();
  });
  afterEach(() => cache.clear());

  it('open() finds the song, starts its download, and streams it', async () => {
    const audio = await cache.open(songA);
    const done = readAll(audio!.stream);
    source(songA)!.stream.end('hello');

    expect(await done).toBe('hello');
    expect(yt.search).toHaveBeenCalledWith('Song A X');
    expect(yt.openAudio).toHaveBeenCalledWith('url:Song A X', 'mp3');
  });

  it("replays the same song from memory when it's opened again (Safari re-request)", async () => {
    const probe = await cache.open(songA);
    source(songA)!.stream.write('first-');
    await tick();
    probe!.cancel(); // the probe request hangs up

    const real = await cache.open(songA);
    const done = readAll(real!.stream);
    source(songA)!.stream.end('second');

    expect(await done).toBe('first-second');
    expect(yt.openAudio).toHaveBeenCalledTimes(1);
    expect(source(songA)!.cancel).not.toHaveBeenCalled();
  });

  it('prefetches the next song after the delay, and opening it needs no new download', async () => {
    cache = make({ prefetchDelayMs: 40 });
    await cache.open(songA);
    cache.prefetch(songB);

    await tick(10);
    expect(yt.openAudio).toHaveBeenCalledTimes(1); // still waiting
    await tick(60);
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
    expect(yt.search).toHaveBeenLastCalledWith('Song B Y');

    source(songB)!.stream.write('buffered-');
    await tick();
    const next = await cache.open(songB);
    const done = readAll(next!.stream);
    source(songB)!.stream.end('live');

    expect(await done).toBe('buffered-live');
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
    expect(source(songA)!.cancel).toHaveBeenCalled(); // the old song is dropped
  });

  it('pauses a prefetched download at prefetchMaxBytes until the song plays', async () => {
    cache = make({ prefetchMaxBytes: 10 });
    await cache.open(songA);
    cache.prefetch(songB);
    await tick();
    const b = source(songB)!.stream;

    b.write(Buffer.alloc(12));
    await tick();
    expect(b.isPaused()).toBe(true);

    const next = await cache.open(songB);
    next!.stream.resume();
    await tick();
    expect(b.isPaused()).toBe(false);
  });

  it('pauses the download while a listener is behind (backpressure)', async () => {
    cache = make({ readerHighWaterMark: 16 });
    await cache.open(songA); // nobody reads this stream
    const a = source(songA)!.stream;

    a.write(Buffer.alloc(32));
    await tick();
    expect(a.isPaused()).toBe(true);
  });

  it('keeps feeding a slow listener after pausing for backpressure (no stall mid-song)', async () => {
    cache = make({ readerHighWaterMark: 16 * 1024 });
    const audio = await cache.open(songA);
    let received = 0;
    const done = new Promise<void>(resolve => {
      const slow = new Writable({
        highWaterMark: 4 * 1024,
        write: (chunk: Buffer, _enc, cb) => {
          received += chunk.length;
          setImmediate(cb);
        },
      });
      slow.on('finish', () => resolve());
      audio!.stream.pipe(slow);
    });

    // yt-dlp writes much faster than real time, in 4 KB chunks
    const a = source(songA)!.stream;
    void (async () => {
      for (let i = 0; i < 64; i++) {
        if (!a.write(Buffer.alloc(4 * 1024))) await new Promise(r => a.once('drain', r));
      }
      a.end();
    })();

    await Promise.race([done, tick(2_000)]);
    expect(received).toBe(64 * 4 * 1024);
  });

  it('downloads again when a song is too long to keep for replays', async () => {
    cache = make({ retainMaxBytes: 8 });
    const first = await cache.open(songA);
    first!.stream.resume();
    source(songA)!.stream.write(Buffer.alloc(16));
    await tick();

    const again = await cache.open(songA);
    expect(again).not.toBeNull();
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
    expect(source(songA, 0)!.cancel).toHaveBeenCalled();
  });

  it('replacing or clearing the prefetch stops its download; prefetching the current song does nothing', async () => {
    await cache.open(songA);
    cache.prefetch(songB);
    await tick();
    cache.prefetch(songC);
    await tick();
    expect(source(songB)!.cancel).toHaveBeenCalled();

    cache.prefetch(undefined);
    expect(source(songC)!.cancel).toHaveBeenCalled();

    cache.prefetch(songA);
    await tick();
    expect(yt.openAudio).toHaveBeenCalledTimes(3);
  });

  it('returns null when YouTube has no result, and rethrows search errors', async () => {
    yt.search.mockResolvedValueOnce(null as never);
    expect(await cache.open(songA)).toBeNull();

    yt.search.mockRejectedValueOnce(new Error('yt-dlp exploded') as never);
    await expect(cache.open(songB)).rejects.toThrow('yt-dlp exploded');
  });

  it('retries a prefetch that failed or produced no audio', async () => {
    await cache.open(songA);
    yt.search.mockRejectedValueOnce(new Error('network') as never);
    cache.prefetch(songB);
    await tick();
    expect(await cache.open(songB)).not.toBeNull(); // searched again
    expect(yt.search).toHaveBeenCalledTimes(3);

    cache.prefetch(songC);
    await tick();
    source(songC)!.stream.end(); // yt-dlp exited with no audio
    await tick();
    const c = await cache.open(songC);
    const done = readAll(c!.stream);
    source(songC, 1)!.stream.end('ok');
    expect(await done).toBe('ok');
  });

  it('dropCurrent and clear stop downloads', async () => {
    await cache.open(songA);
    cache.prefetch(songB);
    await tick();

    cache.dropCurrent();
    expect(source(songA)!.cancel).toHaveBeenCalled();
    expect(source(songB)!.cancel).not.toHaveBeenCalled();

    cache.clear();
    expect(source(songB)!.cancel).toHaveBeenCalled();
    expect(cache.active).toBe(false);
  });

  it('reports what it holds', async () => {
    await cache.open(songA);
    source(songA)!.stream.write('12345');
    cache.prefetch(songB);
    await tick();

    expect(cache.status()).toEqual({
      // Nothing has read Song A yet: its 5 bytes are the reader's backlog
      current: { name: 'Song A', bytes: 5, ended: false, paused: false, backlogBytes: 5 },
      next: { name: 'Song B', bytes: 0, ended: false, failed: false, paused: false },
    });
  });
});

describe('AudioCache defaults (local/mp3 mode, as server.ts builds it)', () => {
  let yt: ReturnType<typeof fakeYt>['yt'];
  let source: ReturnType<typeof fakeYt>['source'];
  let cache: AudioCache;

  beforeEach(() => {
    // Fake only timers: streams need the real nextTick/setImmediate
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    ({ yt, source } = fakeYt());
    cache = new AudioCache(yt as any, 'mp3');
  });
  afterEach(() => {
    cache.clear();
    jest.useRealTimers();
  });
  const flush = () => new Promise(r => setImmediate(r));

  it('prefetches the next song 3s after prefetch(), while the current song is still downloading', async () => {
    await cache.open(songA);
    source(songA)!.stream.write('still-downloading');
    cache.prefetch(songB);

    jest.advanceTimersByTime(2_999);
    await flush();
    expect(yt.openAudio).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await flush();
    await flush();
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
    expect(yt.openAudio).toHaveBeenLastCalledWith('url:Song B Y', 'mp3');
  });

  it('keeps a song for replays, up to 32 MB', async () => {
    const MB = 1024 * 1024;
    const probe = await cache.open(songA);
    probe!.stream.resume();
    source(songA)!.stream.write(Buffer.alloc(30 * MB));
    await flush();
    probe!.cancel();
    await flush();

    // Replayed from memory, no second download
    const again = await cache.open(songA);
    let replayed = 0;
    again!.stream.on('data', (c: Buffer) => (replayed += c.length));
    await flush();
    expect(replayed).toBe(30 * MB);
    expect(yt.openAudio).toHaveBeenCalledTimes(1);

    // Past 32 MB it's no longer kept, so the next open downloads again
    again!.cancel();
    cache.clear();
    const long = await cache.open(songB);
    long!.stream.resume();
    source(songB)!.stream.write(Buffer.alloc(33 * MB));
    await flush();
    long!.cancel();
    await cache.open(songB);
    expect(yt.openAudio).toHaveBeenCalledTimes(3);
  });
});

describe("AudioCache Discord options (prefetchAfter: 'downloaded', replayable: false)", () => {
  let yt: ReturnType<typeof fakeYt>['yt'];
  let source: ReturnType<typeof fakeYt>['source'];
  let cache: AudioCache;
  // prefetchDelayMs: 0 so a timer-based prefetch would fire at once and fail these tests
  const make = (opts = {}) =>
    new AudioCache(yt as any, 'webm', { prefetchAfter: 'downloaded', replayable: false, prefetchDelayMs: 0, ...opts });
  const started = () => yt.search.mock.calls.map(c => c[0]);

  beforeEach(() => {
    ({ yt, source } = fakeYt());
    cache = make();
  });
  afterEach(() => cache.clear());

  it("doesn't start the next download until the current song has finished downloading", async () => {
    const a = await cache.open(songA);
    a!.stream.resume();
    source(songA)!.stream.write('part-');
    cache.prefetch(songB);
    await tick(30);
    expect(started()).toEqual(['Song A X']); // still one yt-dlp

    source(songA)!.stream.end('end');
    await tick();
    expect(started()).toEqual(['Song A X', 'Song B Y']);
    expect(yt.openAudio).toHaveBeenLastCalledWith('url:Song B Y', 'webm');

    // ...and the song change plays from the prefetch
    source(songB)!.stream.write('buffered-');
    await tick();
    const next = await cache.open(songB);
    const done = readAll(next!.stream);
    source(songB)!.stream.end('live');
    expect(await done).toBe('buffered-live');
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
  });

  it('starts the prefetch at once when the current song is already downloaded', async () => {
    const a = await cache.open(songA);
    a!.stream.resume();
    source(songA)!.stream.end('all');
    await tick();

    cache.prefetch(songB);
    await tick();
    expect(started()).toEqual(['Song A X', 'Song B Y']);
  });

  it('never starts a prefetch for a song that is no longer next', async () => {
    await cache.open(songA);
    cache.prefetch(songB);
    cache.prefetch(songC); // queue changed while waiting
    await tick();
    source(songA)!.stream.end('done');
    await tick();
    expect(started()).toEqual(['Song A X', 'Song C Z']);

    cache.clear();
    await cache.open(songA);
    cache.prefetch(songB);
    cache.prefetch(undefined); // nothing next any more
    source(songA, 1)!.stream.end('done');
    await tick();
    expect(started()).toEqual(['Song A X', 'Song C Z', 'Song A X']);
  });

  it("doesn't leave the prefetch waiting when the current song is dropped, fails or is replaced", async () => {
    // Dropped (stalled, or removed from the queue)
    await cache.open(songA);
    cache.prefetch(songB);
    await tick();
    cache.dropCurrent();
    await tick();
    expect(started()).toEqual(['Song A X', 'Song B Y']);

    // No YouTube result for the current song
    cache.clear();
    yt.search.mockResolvedValueOnce(null as never);
    const opening = cache.open(songA);
    cache.prefetch(songB);
    expect(await opening).toBeNull();
    await tick();
    expect(started()).toEqual(['Song A X', 'Song B Y', 'Song A X', 'Song B Y']);

    // A different song opened while waiting: wait for that one's download instead
    cache.clear();
    await cache.open(songA);
    cache.prefetch(songC);
    await cache.open(songB);
    await tick();
    expect(started()).toEqual(['Song A X', 'Song B Y', 'Song A X', 'Song B Y', 'Song A X', 'Song B Y']);
    source(songB, 2)!.stream.end('done');
    await tick();
    expect(started().at(-1)).toBe('Song C Z');
  });

  it("doesn't keep a song's audio for replays: opening it again downloads it again", async () => {
    const first = await cache.open(songA);
    const done = readAll(first!.stream);
    source(songA)!.stream.write('first-');
    await tick();
    const song = (cache as any).songs.values().next().value;
    expect(song.chunks).toEqual([]);

    source(songA)!.stream.end('second');
    expect(await done).toBe('first-second');
    expect(song.chunks).toEqual([]);

    const again = await cache.open(songA);
    expect(again).not.toBeNull();
    expect(yt.openAudio).toHaveBeenCalledTimes(2);
  });
});

describe("AudioCache readers and Discord's demuxProbe", () => {
  // demuxProbe (@discordjs/voice) reads a stream until it finds the Opus head,
  // then puts what it read back with push(). That fails if the reader's end was
  // already queued (a fully downloaded song) and reorders the audio if later
  // chunks were already buffered. A fully prefetched song hit this every time.
  const webm = readFileSync(new URL('../fixtures/audio/song-a.webm', import.meta.url));
  const readBytes = (r: Readable) =>
    new Promise<Buffer>((resolve, reject) => {
      const parts: Buffer[] = [];
      r.on('data', c => parts.push(c));
      r.on('end', () => resolve(Buffer.concat(parts)));
      r.on('error', reject);
      r.resume(); // demuxProbe leaves it paused; Discord's player resumes it
    });

  for (const replayable of [false, true]) {
    it(`a fully downloaded song survives demuxProbe intact (replayable: ${replayable})`, async () => {
      const { yt, source } = fakeYt();
      const cache = new AudioCache(yt as any, 'webm', { prefetchAfter: 'downloaded', replayable });
      try {
        await cache.open(songA);
        cache.prefetch(songB);
        source(songA)!.stream.end();
        await tick();
        // Song B downloads in full, in small chunks, before it plays
        const b = source(songB)!.stream;
        for (let i = 0; i < webm.length; i += 4096) b.write(webm.subarray(i, i + 4096));
        b.end();
        await tick(20);

        const audio = await cache.open(songB);
        const errors: Error[] = [];
        audio!.stream.on('error', e => errors.push(e));
        const { stream, type } = await demuxProbe(audio!.stream);
        expect(type).toBe(StreamType.WebmOpus);
        const bytes = await readBytes(stream);
        expect(errors).toEqual([]);
        expect(bytes.equals(webm)).toBe(true);
      } finally {
        cache.clear();
      }
    });
  }

  it('a song still downloading survives demuxProbe intact', async () => {
    const { yt, source } = fakeYt();
    const cache = new AudioCache(yt as any, 'webm', { prefetchAfter: 'downloaded', replayable: false });
    try {
      const audio = await cache.open(songA);
      const a = source(songA)!.stream;
      // More than the probe needs, in several chunks, already buffered
      for (let i = 0; i < 20_480; i += 4096) a.write(webm.subarray(i, i + 4096));
      await tick();
      const probed = demuxProbe(audio!.stream);
      const { stream } = await probed;
      const bytes = readBytes(stream);
      a.end(webm.subarray(20_480));
      expect((await bytes).equals(webm)).toBe(true);
    } finally {
      cache.clear();
    }
  });
});
