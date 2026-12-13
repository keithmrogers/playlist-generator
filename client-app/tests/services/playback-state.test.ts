import { jest } from '@jest/globals';
import { Readable } from 'stream';

// Minimal Discord service mock
const mockDiscord = {
  getPlayerStatus: jest.fn().mockReturnValue(undefined),
  stop: jest.fn(),
  pause: jest.fn(),
  isVoiceReady: jest.fn().mockReturnValue(false),
  resume: jest.fn(),
  playNow: jest.fn(),
};

// yt-dlp mock so YouTubeService doesn't spawn real processes
const mockStdout = new Readable({ read() {} });
const mockStderr = new Readable({ read() {} });
const mockProcess = {
  stdout: mockStdout,
  stderr: mockStderr,
  on: jest.fn().mockReturnThis(),
  kill: jest.fn(),
  killed: false,
};

jest.unstable_mockModule('child_process', () => ({
  spawn: jest.fn(() => mockProcess),
}));

const mockYtExec = jest.fn();
// youtube-service builds its instance via create(binPath), so mock both exports.
const mockYtInstance = Object.assign(jest.fn(), { exec: mockYtExec });
jest.unstable_mockModule('youtube-dl-exec', () => ({
  default: mockYtInstance,
  create: jest.fn(() => mockYtInstance),
}));

// Let the Discord play path run without a real voice connection
jest.unstable_mockModule('@discordjs/voice', () => ({
  AudioPlayerStatus: { Idle: 'idle', Buffering: 'buffering', Playing: 'playing', AutoPaused: 'autopaused', Paused: 'paused' },
  demuxProbe: jest.fn(async (stream: unknown) => ({ stream, type: 'webm/opus' })),
  createAudioResource: jest.fn((stream: unknown) => ({ stream })),
}));

const testPlaylist = {
  name: 'Ambient',
  tracks: [
    { name: 'Track A', artists: ['Artist 1'] },
    { name: 'Track B', artists: ['Artist 2'] },
    { name: 'Track C', artists: ['Artist 3'] },
  ],
};

describe('PlaybackState — local mode methods', () => {
  let PlaybackState: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockProcess.on = jest.fn().mockReturnThis();
    (mockStdout as any).on = jest.fn().mockReturnThis();
    (mockStderr as any).on = jest.fn().mockReturnThis();
    ({ PlaybackState } = await import('../../src/playback-state.js'));
  });

  describe('loadLocalMode', () => {
    it('sets the active playlist without touching Discord', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode(testPlaylist);

      expect(mockDiscord.stop).not.toHaveBeenCalled();
      expect(mockDiscord.playNow).not.toHaveBeenCalled();
      expect(state.isActive()).toBe(true);
    });

    it('resets track index to 0', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode(testPlaylist);

      const nowPlaying = state.getState();
      expect(nowPlaying.trackIndex).toBe(0);
      expect(nowPlaying.totalTracks).toBe(testPlaylist.tracks.length);
      expect(nowPlaying.playlistName).toBe('Ambient');
    });

    it('broadcasts SSE state after loading', async () => {
      const state = new PlaybackState(mockDiscord as any);
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      await state.loadLocalMode(testPlaylist);

      const last = broadcasts[broadcasts.length - 1];
      expect(last.playlistName).toBe('Ambient');
    });
  });

  describe('skipLocalMode', () => {
    it('advances track index without Discord playback', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode(testPlaylist);
      const before = state.getState().trackIndex;

      state.skipLocalMode();

      expect(state.getState().trackIndex).toBe((before + 1) % testPlaylist.tracks.length);
      expect(mockDiscord.playNow).not.toHaveBeenCalled();
    });

    it('wraps around to 0 after the last track', async () => {
      const state = new PlaybackState(mockDiscord as any);
      const single = { name: 'Solo', tracks: [{ name: 'Only Track', artists: [] }] };
      await state.loadLocalMode(single);

      state.skipLocalMode();

      expect(state.getState().trackIndex).toBe(0);
    });

    it('broadcasts SSE on skip', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode(testPlaylist);
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      state.skipLocalMode();

      expect(broadcasts.length).toBeGreaterThan(0);
    });
  });

  describe('removeTrack', () => {
    let state: any;
    const queue = () => {
      const s = state.getState();
      return { index: s.trackIndex, total: s.totalTracks, current: s.track?.name };
    };

    beforeEach(async () => {
      state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: [...testPlaylist.tracks] });
    });
    afterEach(() => state.destroy());

    it('returns false for a track not in the queue', () => {
      expect(state.removeTrack({ name: 'Track A', artists: ['Wrong Artist'] })).toBe(false);
      expect(queue().total).toBe(3);
    });

    it('keeps the same current track when an earlier track is removed', () => {
      state.skipLocalMode(); // index 0 -> 1, so index 0 is an earlier track
      const before = queue();
      const removed = state.tracks[0];

      state.removeTrack(removed, { local: true });

      expect(queue()).toEqual({ index: before.index - 1, total: 2, current: before.current });
    });

    it('keeps the same current track when a later track is removed', () => {
      const before = queue();
      const later = state.tracks[before.index + 1];

      state.removeTrack(later, { local: true });

      expect(queue()).toEqual({ index: before.index, total: 2, current: before.current });
    });

    it('in local mode, moves to the next track without touching Discord', () => {
      const next = state.tracks[1].name;
      const current = state.tracks[0];

      expect(state.removeTrack(current, { local: true })).toBe(true);

      expect(queue()).toEqual({ index: 0, total: 2, current: next });
      expect(mockDiscord.stop).not.toHaveBeenCalled();
    });

    it('wraps to the first track when the last track is current and removed', () => {
      const first = state.tracks[0].name;
      state.skipLocalMode();
      state.skipLocalMode();

      state.removeTrack(state.tracks[2], { local: true });

      expect(queue()).toEqual({ index: 0, total: 2, current: first });
    });

    it('in Discord mode, cuts the current audio and does not double-advance', () => {
      const current = state.tracks[0];
      const next = state.tracks[1].name;
      mockDiscord.getPlayerStatus.mockReturnValue('playing' as never);
      (state as any).prevPlayerStatus = 'playing';

      state.removeTrack(current);

      expect(mockDiscord.stop).toHaveBeenCalledTimes(1);
      // prevPlayerStatus reset before stop(), so a forced Playing->Idle isn't read as a track end
      expect((state as any).prevPlayerStatus).toBeUndefined();
      expect(queue()).toEqual({ index: 0, total: 2, current: next });
    });
  });

  describe('loading state (Discord mode)', () => {
    it('broadcasts loading: true while the track search is in flight', async () => {
      mockDiscord.isVoiceReady.mockReturnValue(true);
      mockYtExec.mockReturnValue(new Promise(() => {}) as never); // search never resolves
      const state = new PlaybackState(mockDiscord as any);
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      await state.load(testPlaylist);
      await new Promise(r => setImmediate(r));

      expect(broadcasts[broadcasts.length - 1]).toMatchObject({ playlistName: 'Ambient', loading: true });
      state.destroy();
      mockDiscord.isVoiceReady.mockReturnValue(false);
    });
  });

  describe('setThumbsUp', () => {
    it('puts the count on the queued track and broadcasts it', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      const current = state.getState().track;
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      expect(state.setThumbsUp(current, 4)).toBe(true);

      expect(state.getState().track.thumbsUp).toBe(4);
      expect(broadcasts[broadcasts.length - 1].track.thumbsUp).toBe(4);
      state.destroy();
    });

    it('returns false for a track not in the queue', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });

      expect(state.setThumbsUp({ name: 'Nope', artists: [] }, 1)).toBe(false);
      state.destroy();
    });
  });

  describe('setThumbsDown', () => {
    it('puts the count on the queued track and broadcasts it', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      const current = state.getState().track;
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      expect(state.setThumbsDown(current, 2)).toBe(true);

      expect(state.getState().track.thumbsDown).toBe(2);
      expect(state.getState().track.thumbsUp).toBeUndefined();
      expect(broadcasts[broadcasts.length - 1].track.thumbsDown).toBe(2);
      state.destroy();
    });

    it('returns false for a track not in the queue', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });

      expect(state.setThumbsDown({ name: 'Nope', artists: [] }, 1)).toBe(false);
      state.destroy();
    });
  });

  describe('prefetching the next song (Discord mode)', () => {
    it('fetches the next song once one starts, and plays it from the prefetch when the song ends', async () => {
      mockDiscord.isVoiceReady.mockReturnValue(true);
      const state = new PlaybackState(mockDiscord as any);
      const opened: string[] = [];
      const prefetched: (string | undefined)[] = [];
      (state as any).audio = {
        open: jest.fn(async (t: any) => { opened.push(t.name); return { stream: new Readable({ read() {} }), cancel() {} }; }),
        prefetch: jest.fn((t: any) => prefetched.push(t?.name)),
        dropCurrent: jest.fn(),
        clear: jest.fn(),
        active: true,
        status: () => ({ current: null, next: null }),
      };
      const settle = () => new Promise(r => setTimeout(r, 5));

      await state.load(testPlaylist);
      await settle();
      const order = (state as any).tracks.map((t: any) => t.name);
      expect(opened).toEqual([order[0]]);
      expect(prefetched).toEqual([order[1]]);
      expect(mockDiscord.playNow).toHaveBeenCalledTimes(1);

      // The song ends naturally: Playing -> Idle
      mockDiscord.getPlayerStatus.mockReturnValue('playing' as never);
      (state as any).poll();
      mockDiscord.getPlayerStatus.mockReturnValue('idle' as never);
      (state as any).poll();
      await settle();

      expect(opened).toEqual([order[0], order[1]]);
      expect(prefetched).toEqual([order[1], order[2]]);
      expect(mockDiscord.playNow).toHaveBeenCalledTimes(2);

      state.destroy();
      mockDiscord.isVoiceReady.mockReturnValue(false);
      mockDiscord.getPlayerStatus.mockReturnValue(undefined as never);
    });
  });

  describe('addTrack', () => {
    it('appends a moved-in song to the queue without changing the current song, and broadcasts', async () => {
      const state = new PlaybackState(mockDiscord as any);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      const current = state.getState().track.name;
      const broadcasts: any[] = [];
      state.addSSEClient({ write: (d: string) => broadcasts.push(JSON.parse(d.replace('data: ', ''))) } as any);

      expect(state.addTrack({ name: 'Track D', artists: ['Artist 4'] })).toBe(true);

      expect(state.getState()).toMatchObject({ totalTracks: 4, trackIndex: 0 });
      expect(state.getState().track.name).toBe(current);
      expect(broadcasts[broadcasts.length - 1].totalTracks).toBe(4);
      expect(mockDiscord.playNow).not.toHaveBeenCalled();
      state.destroy();
    });

    it('returns false for a song already queued, or with no active playlist', async () => {
      const state = new PlaybackState(mockDiscord as any);
      expect(state.addTrack({ name: 'Track A', artists: ['Artist 1'] })).toBe(false);

      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      expect(state.addTrack({ name: 'Track A', artists: ['Artist 1'] })).toBe(false);
      expect(state.getState().totalTracks).toBe(3);
      state.destroy();
    });
  });

  describe('onChange', () => {
    it('calls listeners with the same state SSE clients get, until removed', async () => {
      const state = new PlaybackState(mockDiscord as any);
      const seen: any[] = [];
      const off = state.onChange((s: any) => seen.push(s));
      const sse: any[] = [];
      state.addSSEClient({ write: (d: string) => sse.push(JSON.parse(d.replace('data: ', ''))) } as any);

      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      state.setThumbsUp(state.getState().track, 5);

      expect(seen).toHaveLength(2);
      expect(JSON.parse(JSON.stringify(seen[1]))).toEqual(sse[sse.length - 1]);
      expect(seen[1].track.thumbsUp).toBe(5);

      off();
      state.skipLocalMode();
      expect(seen).toHaveLength(2);
      state.destroy();
    });

    it('keeps broadcasting when a listener throws', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const state = new PlaybackState(mockDiscord as any);
      const after = jest.fn();
      state.onChange(() => { throw new Error('boom'); });
      state.onChange(after);
      await state.loadLocalMode({ ...testPlaylist, tracks: testPlaylist.tracks.map(t => ({ ...t })) });
      expect(after).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
      warn.mockRestore();
      state.destroy();
    });
  });
});
