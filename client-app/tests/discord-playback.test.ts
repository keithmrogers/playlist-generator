import { jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { PassThrough } from 'stream';

// End to end through Discord's own audio player: real PlaybackState, real
// AudioCache, real demuxProbe/createAudioResource and a real AudioPlayer that
// reads a 20 ms Opus frame on Discord's clock. Only the Discord connection
// (the player plays with no subscriber) and yt-dlp are faked: "yt-dlp" streams
// real WebM/Opus files from tests/fixtures/audio (3 s sine tones, made with
// `ffmpeg -f lavfi -i sine=frequency=440:duration=3 -ac 2 -ar 48000 -c:a libopus -b:a 96k`).
// A song that stalls, errors or never starts shows up as a short or missing play.

const FIXTURES = new URL('./fixtures/audio/', import.meta.url);
const SONG_MS = 3_000;

interface Download { name: string; done: boolean; cancelled: boolean }
const downloads: Download[] = [];
let searchDelayMs: (name: string) => number = () => 0;
/** Lets a test hold a download partway: it stops after `atBytes` until `until` resolves. */
let holdDownload: (index: number) => { atBytes: number; until: Promise<unknown>; thenChunkEveryMs?: number } | undefined =
  () => undefined;

jest.unstable_mockModule('../src/services/youtube-service.js', () => ({
  YouTubeService: class {
    async search(query: string) {
      const name = query.split(' ')[0]!;
      await new Promise(r => setTimeout(r, searchDelayMs(name)));
      return { url: name, title: name };
    }
    openAudio(url: string) {
      const data = readFileSync(new URL(`${url}.webm`, FIXTURES));
      const dl: Download = { name: url, done: false, cancelled: false };
      downloads.push(dl);
      // Like yt-dlp's stdout: a 64 KB pipe, written as fast as backpressure allows
      const out = new PassThrough({ highWaterMark: 64 * 1024 });
      let offset = 0;
      const hold = holdDownload(downloads.length - 1);
      let held = false;
      let trickling = false;
      const writeOne = () => {
        if (dl.cancelled || offset >= data.length) return pump();
        const chunk = data.subarray(offset, offset + 4096);
        offset += chunk.length;
        out.write(chunk);
        pump();
      };
      const pump = () => {
        while (!dl.cancelled && offset < data.length) {
          if (hold && !held && offset >= hold.atBytes) {
            held = true;
            return void hold.until.then(pump);
          }
          if (held && hold?.thenChunkEveryMs && !trickling) {
            // Then the rest arrives slowly, like a throttled YouTube download
            trickling = true;
            return void setTimeout(() => ((trickling = false), writeOne()), hold.thenChunkEveryMs);
          }
          const chunk = data.subarray(offset, offset + 4096);
          offset += chunk.length;
          if (!out.write(chunk)) return void out.once('drain', pump);
        }
        if (!dl.cancelled) {
          dl.done = true;
          out.end();
        }
      };
      setImmediate(pump);
      return {
        stream: out,
        cancel: () => {
          if (dl.done || dl.cancelled) return;
          dl.cancelled = true;
          out.destroy();
        },
      };
    }
  },
}));

const voice = await import('@discordjs/voice');
const { PlaybackState } = await import('../src/playback-state.js');
const { audioDebug } = await import('../src/services/audio-debug.js');

interface Play { title: string; startedAt: number; endedAt?: number; playedMs?: number }

/** A stand-in for DiscordService around a real AudioPlayer, recording each song's play. */
function fakeDiscord() {
  const player = voice.createAudioPlayer({ behaviors: { noSubscriber: voice.NoSubscriberBehavior.Play } });
  const plays: Play[] = [];
  const errors: string[] = [];
  let maxLiveDownloads = 0;
  let statusSince = 0;
  player.on('error', e => errors.push(e.message));
  player.on('stateChange', (oldState, newState) => {
    if (oldState.status !== newState.status) statusSince = Date.now();
    const live = downloads.filter(d => !d.done && !d.cancelled).length;
    maxLiveDownloads = Math.max(maxLiveDownloads, live);
    if (newState.status === voice.AudioPlayerStatus.Playing && oldState.status !== voice.AudioPlayerStatus.Playing) {
      const title = (newState.resource.metadata as { title: string }).title;
      plays.push({ title, startedAt: Date.now() });
    }
    if (oldState.status === voice.AudioPlayerStatus.Playing && newState.status === voice.AudioPlayerStatus.Idle) {
      const play = plays[plays.length - 1]!;
      play.endedAt = Date.now();
      play.playedMs = oldState.resource.playbackDuration;
    }
  });
  const discord = {
    playNow: (resource: any) => player.play(resource),
    stop: () => player.stop(true),
    getPlayerStatus: () => player.state.status,
    isVoiceReady: () => true,
  };
  return { discord, player, plays, errors, maxLive: () => maxLiveDownloads, statusSince: () => statusSince };
}

const track = (name: string) => ({ name, artists: ['Tester'] });
const playlist = { name: 'Tavern', tracks: ['song-a', 'song-b', 'song-c'].map(track) };

/** Wait for `cond`; on timeout, fail with what Discord played and where the player is stuck. */
const waitFor = async (d: ReturnType<typeof fakeDiscord>, cond: () => boolean, timeoutMs: number) => {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) {
      const plays = d.plays.map(p => `${p.title} (${p.playedMs ?? 'still playing'} ms)`).join(', ') || 'nothing';
      throw new Error(
        `timed out. Played: ${plays}. Player now: ${d.player.state.status}` +
          (d.statusSince() ? ` for ${Date.now() - d.statusSince()} ms` : '') +
          `. Player errors: ${JSON.stringify(d.errors)}` +
          `. Soundboard sees: ${JSON.stringify(state && { song: state.getState().track?.name, playerStatus: state.getState().playerStatus, loading: state.getState().loading })}` +
          `\nAudio debug log (last 30):\n${audioDebug.recent().slice(-30).join('\n')}`
      );
    }
    await new Promise(r => setTimeout(r, 50));
  }
};

let state: InstanceType<typeof PlaybackState> | undefined;
let player: ReturnType<typeof fakeDiscord>['player'] | undefined;

beforeEach(() => {
  audioDebug.clear();
  downloads.length = 0;
  searchDelayMs = () => 0;
  holdDownload = () => undefined;
});
afterEach(() => {
  state?.destroy();
  player?.stop(true);
  state = player = undefined;
});

it('plays every song of a playlist to its end, one after another, one download at a time', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  await state.load(playlist);

  // Three songs, then the first one again
  await waitFor(d, () => d.plays.length >= 4, 4 * SONG_MS + 5_000);

  expect(d.errors).toEqual([]);
  const finished = d.plays.slice(0, 3);
  expect(finished.map(p => p.title).sort()).toEqual(['song-a', 'song-b', 'song-c']);
  for (const play of finished) {
    // Every 20 ms frame of the song played: no stall cut it short
    expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
  }
  for (let i = 1; i < 4; i++) {
    // The next song was prefetched, so the change is quick
    expect(d.plays[i]!.startedAt - d.plays[i - 1]!.endedAt!).toBeLessThan(1_000);
  }
  expect(d.maxLive()).toBeLessThanOrEqual(1);

  // The always-on debug log tells the story of each song change
  const log = audioDebug.recent().join('\n');
  const second = d.plays[1]!.title;
  for (const expected of [
    `[playback] load playlist "Tavern" (3 songs)`,
    `[discord-cache] next song "${second}" (Tester): waits for the current download to end`,
    `[discord-cache] prefetch of "${second}" (Tester) can start now`,
    `[playback] starting "${second}" (Tester) (2/3)`,
    `[discord-cache] open "${second}" (Tester): prefetched (`,
    `[playback] format webm/opus found after`,
    `[discord-cache] "${second}" (Tester): reader got the whole song`,
    `ended (player playing → idle): next song`,
  ]) {
    expect(log).toContain(expected);
  }
}, 25_000);

it('still plays the next song in full when its download was not ready in time', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  // Every search after the first takes longer than a song
  let searches = 0;
  searchDelayMs = () => (searches++ === 0 ? 0 : SONG_MS + 500);
  await state.load(playlist);

  await waitFor(d, () => d.plays.length >= 3, 3 * SONG_MS + 10_000);

  expect(d.errors).toEqual([]);
  for (const play of d.plays.slice(0, 2)) expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
  expect(d.maxLive()).toBeLessThanOrEqual(1);
}, 30_000);

it('plays the next song in full when it is still downloading at the song change', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  // The second download stops after 16 KB (more than demuxProbe needs, in
  // several chunks) until the first song has finished playing, as when YouTube
  // is slower than the song
  const firstSongDone = new Promise<void>(resolve => {
    d.player.on('stateChange', (o, n) => {
      if (o.status === voice.AudioPlayerStatus.Playing && n.status === voice.AudioPlayerStatus.Idle) resolve();
    });
  });
  // 4 KB every 200 ms is 20 KB/s, a little faster than the song plays (12 KB/s)
  holdDownload = index => (index === 1 ? { atBytes: 16 * 1024, until: firstSongDone, thenChunkEveryMs: 200 } : undefined);
  await state.load(playlist);

  await waitFor(d, () => d.plays.length >= 2 && d.plays[1]!.playedMs !== undefined, 2 * SONG_MS + 5_000);

  expect(d.errors).toEqual([]);
  for (const play of d.plays.slice(0, 2)) expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
}, 20_000);

it('switches playlist mid-song and plays the new song in full', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  await state.load(playlist);
  await waitFor(d, () => d.plays.length >= 1, 5_000);
  await new Promise(r => setTimeout(r, 1_000));

  await state.load({ name: 'Combat', tracks: [track('song-c'), track('song-a')] });
  await waitFor(d, () => d.plays.length >= 3 && d.plays[2]!.playedMs !== undefined, 3 * SONG_MS + 5_000);

  expect(d.errors).toEqual([]);
  // The first song was cut; the next two (the new playlist) played in full
  for (const play of d.plays.slice(1, 3)) expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
  expect(d.plays.slice(1, 3).map(p => p.title).sort()).toEqual(['song-a', 'song-c']);
}, 25_000);
