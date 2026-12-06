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
