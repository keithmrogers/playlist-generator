import { jest } from '@jest/globals';
import { PassThrough, Readable } from 'stream';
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
      current: { name: 'Song A', bytes: 5, ended: false },
      next: { name: 'Song B', bytes: 0, ended: false, failed: false },
    });
  });
});
