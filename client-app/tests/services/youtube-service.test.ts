import { jest } from '@jest/globals';
import { PassThrough } from 'stream';
import { EventEmitter } from 'events';

jest.unstable_mockModule('child_process', () => ({
  spawn: jest.fn(),
}));

// A fake child process with real streams, so piping can be observed
const fakeProc = () => {
  const proc: any = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = jest.fn();
  proc.exitCode = null;
  proc.signalCode = null;
  jest.spyOn(proc, 'on');
  jest.spyOn(proc.stdout, 'on');
  return proc;
};

const URL = 'https://www.youtube.com/watch?v=test123';

describe('YouTubeService.openAudio', () => {
  let service: any;
  let spawnMock: jest.Mock;

  // Queue the processes the next openAudio call will spawn (yt-dlp, then ffmpeg for mp3)
  const queueSpawns = (n: number) => {
    const procs = Array.from({ length: n }, fakeProc);
    for (const p of procs) spawnMock.mockImplementationOnce((() => p) as any);
    return procs;
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const { spawn } = await import('child_process');
    spawnMock = spawn as jest.Mock;
    const { YouTubeService } = await import('../../src/services/youtube-service.js');
    service = new YouTubeService();
  });
  afterEach(() => jest.useRealTimers());

  describe('webm (Discord)', () => {
    it('spawns only yt-dlp, with the streaming args, and returns its stdout', () => {
      const [ytdlp] = queueSpawns(1);

      const handle = service.openAudio(URL, 'webm');

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(
        expect.stringContaining('yt-dlp'),
        expect.arrayContaining([
          URL, '-o', '-', '-f', 'bestaudio[ext=webm]/bestaudio/best', '--quiet', '--no-playlist',
          '--js-runtimes', expect.stringContaining('node:'),
        ]),
        expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] })
      );
      expect(handle.stream).toBe(ytdlp.stdout);
    });

    it('leaves the YouTube player client to yt-dlp', () => {
      queueSpawns(1);
      service.openAudio(URL, 'webm');

      const args = spawnMock.mock.calls[0][1] as string[];
      expect(args).not.toContain('--extractor-args');
    });

    it("logs yt-dlp's warnings and errors", () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const [ytdlp] = queueSpawns(1);
      service.openAudio(URL, 'webm');

      ytdlp.stderr.emit('data', Buffer.from('ERROR: Requested format is not available\n'));

      expect(warn).toHaveBeenCalledWith('[yt-dlp] ERROR: Requested format is not available');
      warn.mockRestore();
    });

    it("doesn't log yt-dlp once the stream is cancelled", () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const [ytdlp] = queueSpawns(1);
      const handle = service.openAudio(URL, 'webm');

      handle.cancel();
      ytdlp.stderr.emit('data', Buffer.from('ERROR: Interrupted by user\n'));

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('silences process and stream errors', () => {
      const [ytdlp] = queueSpawns(1);
      service.openAudio(URL, 'webm');

      expect(ytdlp.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(ytdlp.stdout.on).toHaveBeenCalledWith('error', expect.any(Function));
    });

    it('cancel stops yt-dlp, and is safe to call twice', () => {
      const [ytdlp] = queueSpawns(1);
      const handle = service.openAudio(URL, 'webm');

      handle.cancel();
      handle.cancel();

      expect(ytdlp.kill).toHaveBeenCalledTimes(1);
      expect(ytdlp.kill).toHaveBeenCalledWith('SIGINT');
    });
  });

  describe('mp3 (browser)', () => {
    it('spawns yt-dlp and an ffmpeg MP3 encoder, and returns ffmpeg output', () => {
      const [, ffmpeg] = queueSpawns(2);

      const handle = service.openAudio(URL, 'mp3');

      expect(spawnMock).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('yt-dlp'),
        expect.arrayContaining([URL, '-o', '-', '--no-playlist']),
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
      const [ytdlp, ffmpeg] = queueSpawns(2);
      service.openAudio(URL, 'mp3');

      ytdlp.stdout.write(Buffer.from('webm-bytes'));
      await new Promise(r => setImmediate(r));

      expect(ffmpeg.stdin.read()?.toString()).toBe('webm-bytes');
    });

    it('cancel stops both processes, escalating only while they are still running', () => {
      jest.useFakeTimers();
      const [ytdlp, ffmpeg] = queueSpawns(2);
      const handle = service.openAudio(URL, 'mp3');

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

    it('cancelling one stream leaves another alone', () => {
      const first = queueSpawns(2);
      const a = service.openAudio(URL, 'mp3');
      const second = queueSpawns(2);
      service.openAudio(URL, 'mp3');

      a.cancel();

      expect(first[0].kill).toHaveBeenCalled();
      expect(second[0].kill).not.toHaveBeenCalled();
      expect(second[1].kill).not.toHaveBeenCalled();
    });
  });
});
