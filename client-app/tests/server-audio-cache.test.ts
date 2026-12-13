import { jest } from '@jest/globals';

// server.ts's local-mode (mp3) cache must keep the default behaviour: timer
// prefetch and replays from memory (Safari re-requests). Only Discord changed (#37).
const cacheArgs: unknown[][] = [];
jest.unstable_mockModule('../src/services/audio-cache.js', () => ({
  AudioCache: class {
    constructor(...args: unknown[]) {
      cacheArgs.push(args);
    }
  },
}));
jest.unstable_mockModule('../src/services/youtube-service.js', () => ({ YouTubeService: class {} }));
jest.unstable_mockModule('../src/playback-state.js', () => ({
  PlaybackState: class {
    onChange() {}
  },
}));
jest.unstable_mockModule('../src/services/discord-service.js', () => ({ DiscordService: class {} }));
jest.unstable_mockModule('../src/services/playlist-service.js', () => ({ PlaylistService: class {} }));
jest.unstable_mockModule('../src/services/track-edits.js', () => ({ TrackEditsStore: class {} }));
jest.unstable_mockModule('../src/services/now-playing-message.js', () => ({
  NowPlayingSync: class {},
  castVote: jest.fn(),
  handleVoteButton: jest.fn(),
}));
jest.unstable_mockModule('dotenv/config', () => ({}));
const app = { use: jest.fn(), get: jest.fn(), post: jest.fn(), delete: jest.fn(), listen: jest.fn(() => ({ close: jest.fn() })) };
jest.unstable_mockModule('express', () => ({
  default: Object.assign(jest.fn(() => app), { json: jest.fn(), static: jest.fn() }),
}));

process.env['DISCORD_TOKEN'] = 'test-token';
process.env['DISCORD_VOICE_CHANNEL_ID'] = 'test-channel';
const sigtermBefore = process.listeners('SIGTERM');
await import('../src/server.js');

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigtermBefore.includes(l)) process.off('SIGTERM', l);
});

it('builds the local-mode mp3 cache with the default options', () => {
  expect(cacheArgs).toHaveLength(1);
  const [, format, opts] = cacheArgs[0]!;
  expect(format).toBe('mp3');
  expect(opts).toBeUndefined();
  expect(app.listen).toHaveBeenCalled();
});

it('GET /debug/audio shows the audio debug log as text and switches verbose on and off', async () => {
  const { audioDebug, audioEvent } = await import('../src/services/audio-debug.js');
  const route = app.get.mock.calls.find(c => c[0] === '/debug/audio');
  expect(route).toBeDefined();
  const handler = route![1] as (req: unknown, res: unknown) => void;
  const call = (query: Record<string, string>) => {
    let body = '';
    const res = {
      type: jest.fn(() => res),
      setHeader: jest.fn(() => res),
      send: jest.fn((b: string) => (body = b)),
    };
    handler({ query }, res);
    expect(res.type).toHaveBeenCalledWith('text/plain');
    return body;
  };
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    audioDebug.setVerbose(false);
    audioEvent('test', 'a key event');
    audioEvent('test', 'a detail event', true);
    let body = call({});
    expect(body).toMatch(/^verbose: off/);
    expect(body).toContain('[test] a key event');
    expect(body).not.toContain('a detail event');

    body = call({ verbose: 'on' });
    expect(body).toMatch(/^verbose: on/);
    expect(audioDebug.verbose).toBe(true);
    audioEvent('test', 'another detail event', true);
    expect(call({})).toContain('[test] another detail event');

    expect(call({ verbose: 'off' })).toMatch(/^verbose: off/);
    expect(audioDebug.verbose).toBe(false);
  } finally {
    audioDebug.setVerbose(false);
    log.mockRestore();
  }
});
