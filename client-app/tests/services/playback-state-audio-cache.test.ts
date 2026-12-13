import { jest } from '@jest/globals';

// How PlaybackState builds its Discord audio cache (#37). The cache's behaviour
// with these options is tested in audio-cache.test.ts.
const cacheArgs: unknown[][] = [];
jest.unstable_mockModule('../../src/services/audio-cache.js', () => ({
  AudioCache: class {
    constructor(...args: unknown[]) {
      cacheArgs.push(args);
    }
    clear() {}
  },
}));
jest.unstable_mockModule('../../src/services/youtube-service.js', () => ({
  YouTubeService: class {},
}));
jest.unstable_mockModule('@discordjs/voice', () => ({
  AudioPlayerStatus: { Idle: 'idle', Buffering: 'buffering', Playing: 'playing', AutoPaused: 'autopaused', Paused: 'paused' },
  demuxProbe: jest.fn(),
  createAudioResource: jest.fn(),
}));

const { PlaybackState } = await import('../../src/playback-state.js');

it('gives Discord a cache that prefetches only after the current download and keeps no replay buffer', () => {
  const state = new PlaybackState({ getPlayerStatus: () => undefined, stop() {} } as any);
  try {
    expect(cacheArgs).toHaveLength(1);
    const [, format, opts] = cacheArgs[0]!;
    expect(format).toBe('webm');
    expect(opts).toMatchObject({ prefetchAfter: 'downloaded', replayable: false });
  } finally {
    state.destroy();
  }
});
