import { jest } from '@jest/globals';
import { Readable, PassThrough } from 'stream';
import { EventEmitter } from 'events';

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

describe('YouTubeService.getAudioStream', () => {
  let service: any;
  let spawnMock: jest.Mock;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockProcess.on = jest.fn().mockReturnThis();
    mockProcess.kill = jest.fn();
    (mockStdout as any).on = jest.fn().mockReturnThis();
    (mockStderr as any).on = jest.fn().mockReturnThis();

    const { spawn } = await import('child_process');
    spawnMock = spawn as jest.Mock;
    spawnMock.mockImplementation((() => mockProcess) as any);

    const { YouTubeService } = await import('../../src/services/youtube-service.js');
    service = new YouTubeService();
  });

  it('spawns the bundled yt-dlp binary with the correct args', async () => {
    await service.getAudioStream('https://www.youtube.com/watch?v=test123');

    expect(spawnMock).toHaveBeenCalledWith(
      expect.stringContaining('yt-dlp'),
      expect.arrayContaining([
        'https://www.youtube.com/watch?v=test123',
        '-o', '-',
        '-f', 'bestaudio[ext=webm]/bestaudio/best',
        '--quiet',
        '--no-playlist',
        '--js-runtimes',
        expect.stringContaining('node:'),
      ]),
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] })
    );
  });

  it('returns the stdout stream from the spawned process', async () => {
    const stream = await service.getAudioStream('https://www.youtube.com/watch?v=test123');
    expect(stream).toBe(mockStdout);
  });

  it('registers error suppression on the process and stream', async () => {
    await service.getAudioStream('https://www.youtube.com/watch?v=test123');
    expect(mockProcess.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect((mockStderr as any).on).toHaveBeenCalledWith('error', expect.any(Function));
    expect((mockStdout as any).on).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('cancelStream kills the active process', async () => {
    await service.getAudioStream('https://www.youtube.com/watch?v=test123');
    service.cancelStream();
    expect(mockProcess.kill).toHaveBeenCalledWith('SIGINT');
  });

  it('cancelStream is a no-op when no stream is active', async () => {
    expect(() => service.cancelStream()).not.toThrow();
    expect(mockProcess.kill).not.toHaveBeenCalled();
  });
});

describe('YouTubeService.startMp3Stream', () => {
  let service: any;
  let spawnMock: jest.Mock;

  // A fake child process with real streams, so piping can be observed
  const fakeProc = () => {
    const proc: any = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.kill = jest.fn();
    proc.exitCode = null;
    proc.signalCode = null;
    return proc;
  };
  // Each startMp3Stream call spawns yt-dlp, then ffmpeg
  const queueSpawns = () => {
    const ytdlp = fakeProc();
    const ffmpeg = fakeProc();
    spawnMock.mockImplementationOnce((() => ytdlp) as any).mockImplementationOnce((() => ffmpeg) as any);
    return { ytdlp, ffmpeg };
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const { spawn } = await import('child_process');
    spawnMock = spawn as jest.Mock;
    const { YouTubeService } = await import('../../src/services/youtube-service.js');
    service = new YouTubeService();
  });
  afterEach(() => jest.useRealTimers());

  it('spawns yt-dlp and an ffmpeg MP3 encoder, and returns ffmpeg output', () => {
    const { ffmpeg } = queueSpawns();

    const handle = service.startMp3Stream('https://www.youtube.com/watch?v=test123');

    expect(spawnMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('yt-dlp'),
      expect.arrayContaining(['https://www.youtube.com/watch?v=test123', '-o', '-', '--no-playlist']),
      expect.anything()
    );
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('ffmpeg'),
      expect.arrayContaining(['-i', 'pipe:0', '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1']),
      expect.anything()
    );
    expect(handle.stream).toBe(ffmpeg.stdout);
  });

  it('pipes yt-dlp output into ffmpeg input', async () => {
    const { ytdlp, ffmpeg } = queueSpawns();
    service.startMp3Stream('https://www.youtube.com/watch?v=test123');

    ytdlp.stdout.write(Buffer.from('webm-bytes'));
    await new Promise(r => setImmediate(r));

    expect(ffmpeg.stdin.read()?.toString()).toBe('webm-bytes');
  });

  it('cancel stops both processes, escalating only while they are still running', () => {
    jest.useFakeTimers();
    const { ytdlp, ffmpeg } = queueSpawns();
    const handle = service.startMp3Stream('https://www.youtube.com/watch?v=test123');

    handle.cancel();
    expect(ytdlp.kill).toHaveBeenCalledWith('SIGINT');
    expect(ffmpeg.kill).toHaveBeenCalledWith('SIGINT');

    ytdlp.signalCode = 'SIGINT'; // yt-dlp exited; ffmpeg ignored SIGINT
    jest.advanceTimersByTime(100);
    expect(ytdlp.kill).not.toHaveBeenCalledWith('SIGTERM');
    expect(ffmpeg.kill).toHaveBeenCalledWith('SIGTERM');

    jest.advanceTimersByTime(400);
    expect(ffmpeg.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it("cancelling an older stream leaves a newer one alone (Safari's probe request)", () => {
    const first = queueSpawns();
    const probe = service.startMp3Stream('https://www.youtube.com/watch?v=test123');
    const second = queueSpawns();
    service.startMp3Stream('https://www.youtube.com/watch?v=test123');

    probe.cancel();

    expect(first.ytdlp.kill).toHaveBeenCalled();
    expect(second.ytdlp.kill).not.toHaveBeenCalled();
    expect(second.ffmpeg.kill).not.toHaveBeenCalled();
  });

  it('cancelStream stops the latest MP3 stream', () => {
    const { ytdlp, ffmpeg } = queueSpawns();
    service.startMp3Stream('https://www.youtube.com/watch?v=test123');

    service.cancelStream();

    expect(ytdlp.kill).toHaveBeenCalledWith('SIGINT');
    expect(ffmpeg.kill).toHaveBeenCalledWith('SIGINT');
  });
});
