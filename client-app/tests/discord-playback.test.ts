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
      const pump = () => {
        while (!dl.cancelled && offset < data.length) {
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

interface Play { title: string; startedAt: number; endedAt?: number; playedMs?: number }

/** A stand-in for DiscordService around a real AudioPlayer, recording each song's play. */
function fakeDiscord() {
  const player = voice.createAudioPlayer({ behaviors: { noSubscriber: voice.NoSubscriberBehavior.Play } });
  const plays: Play[] = [];
  const errors: string[] = [];
  let maxLiveDownloads = 0;
  player.on('error', e => errors.push(e.message));
  player.on('stateChange', (oldState, newState) => {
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
  return { discord, player, plays, errors, maxLive: () => maxLiveDownloads };
}

const track = (name: string) => ({ name, artists: ['Tester'] });
const playlist = { name: 'Tavern', tracks: ['song-a', 'song-b', 'song-c'].map(track) };

const waitFor = async (cond: () => boolean, timeoutMs: number) => {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

let state: InstanceType<typeof PlaybackState> | undefined;
let player: ReturnType<typeof fakeDiscord>['player'] | undefined;

beforeEach(() => {
  downloads.length = 0;
  searchDelayMs = () => 0;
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
  await waitFor(() => d.plays.length >= 4, 4 * SONG_MS + 5_000);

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
}, 25_000);

it('still plays the next song in full when its download was not ready in time', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  // Every search after the first takes longer than a song
  let searches = 0;
  searchDelayMs = () => (searches++ === 0 ? 0 : SONG_MS + 500);
  await state.load(playlist);

  await waitFor(() => d.plays.length >= 3, 3 * SONG_MS + 10_000);

  expect(d.errors).toEqual([]);
  for (const play of d.plays.slice(0, 2)) expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
  expect(d.maxLive()).toBeLessThanOrEqual(1);
}, 30_000);

it('switches playlist mid-song and plays the new song in full', async () => {
  const d = fakeDiscord();
  player = d.player;
  state = new PlaybackState(d.discord as any);
  await state.load(playlist);
  await waitFor(() => d.plays.length >= 1, 5_000);
  await new Promise(r => setTimeout(r, 1_000));

  await state.load({ name: 'Combat', tracks: [track('song-c'), track('song-a')] });
  await waitFor(() => d.plays.length >= 3 && d.plays[2]!.playedMs !== undefined, 3 * SONG_MS + 5_000);

  expect(d.errors).toEqual([]);
  // The first song was cut; the next two (the new playlist) played in full
  for (const play of d.plays.slice(1, 3)) expect(play.playedMs).toBeGreaterThanOrEqual(SONG_MS - 40);
  expect(d.plays.slice(1, 3).map(p => p.title).sort()).toEqual(['song-a', 'song-c']);
}, 25_000);
