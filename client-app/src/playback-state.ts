import { createAudioResource, demuxProbe, AudioPlayerStatus } from '@discordjs/voice';
import type { Response } from 'express';
import { DiscordService } from './services/discord-service.js';
import { YouTubeService } from './services/youtube-service.js';
import { YouTubeCache } from './services/youtube-cache.js';
import { AudioCache } from './services/audio-cache.js';
import type { AudioCacheStatus } from './services/audio-cache.js';
import { audioDebug, audioEvent, kb, songLabel } from './services/audio-debug.js';
import { isSameTrack } from './services/playlist-service.js';
import type { Playlist, Track } from './services/playlist-service.js';

const SEARCH_TIMEOUT_MS = 15_000;
const STREAM_SETUP_TIMEOUT_MS = 15_000;
const BUFFERING_TIMEOUT_MS = 20_000;

export interface NowPlayingState {
  playlistName: string | null;
  track: Track | null;
  trackIndex: number;
  totalTracks: number;
  playerStatus: string;
  loading: boolean;
}

interface PlayAttemptResult {
  started: boolean;
  retryable: boolean;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export class PlaybackState {
  private discord: DiscordService;
  private yt: YouTubeService;
  /** Discord audio: the song playing now plus the next one, fetched ahead */
  private audio: AudioCache;
  private playlist: Playlist | null = null;
  private tracks: Track[] = [];
  private currentIndex = 0;
  private prevPlayerStatus: AudioPlayerStatus | undefined;
  private sseClients = new Set<Response>();
  private listeners = new Set<(state: NowPlayingState) => void>();
  private pollInterval: ReturnType<typeof setInterval>;
  private advancing = false;
  private loading = false;
  private bufferingSince?: number;
  private pollCount = 0;

  constructor(discord: DiscordService, cachePath?: string) {
    this.discord = discord;
    const cache = cachePath ? new YouTubeCache(cachePath) : undefined;
    this.yt = new YouTubeService(cache);
    // One yt-dlp at a time and no replay buffer: Discord needs every 20 ms
    // frame on time, so keep CPU/GC spikes away from playback (#37)
    this.audio = new AudioCache(this.yt, 'webm', { prefetchAfter: 'downloaded', replayable: false });
    this.pollInterval = setInterval(() => this.poll(), 200);
  }

  private poll(): void {
    const status = this.discord.getPlayerStatus();
    // Verbose debug: a snapshot every 5 s (25 polls)
    if (audioDebug.verbose && ++this.pollCount % 25 === 0 && this.playlist) this.logSnapshot(status);

    if (
      status === AudioPlayerStatus.Buffering &&
      this.bufferingSince &&
      Date.now() - this.bufferingSince > BUFFERING_TIMEOUT_MS &&
      !this.advancing
    ) {
      console.warn('[PlaybackState] Buffering timeout reached; skipping to next track');
      audioEvent('playback', `stuck buffering for ${BUFFERING_TIMEOUT_MS / 1000}s: skipping ${this.currentLabel()}`);
      this.bufferingSince = undefined;
      this.audio.dropCurrent();
      this.advance().catch(() => {});
      return;
    }

    if (status === this.prevPlayerStatus) return;
    const wasPlaying = this.prevPlayerStatus === AudioPlayerStatus.Playing;
    const isIdle = status === AudioPlayerStatus.Idle;

    if (status === AudioPlayerStatus.Buffering) {
      this.bufferingSince = Date.now();
    } else {
      this.bufferingSince = undefined;
    }

    this.prevPlayerStatus = status;
    if (wasPlaying && isIdle && !this.advancing) {
      audioEvent('playback', `${this.currentLabel()} ended (player playing → idle): next song`);
      this.advance().catch(() => {});
    } else {
      this.broadcast();
    }
  }

  async load(playlist: Playlist): Promise<void> {
    // Reset state before stopping to avoid spurious Playing→Idle detection
    this.prevPlayerStatus = undefined;
    this.advancing = false;
    this.discord.stop();
    this.audio.clear();

    this.playlist = playlist;
    this.tracks = shuffle(playlist.tracks);
    this.currentIndex = 0;
    audioEvent('playback', `load playlist "${playlist.name}" (${playlist.tracks.length} songs)`);
    this.broadcast();
    this.playWithFallback(false).catch(() => {});
  }

  async advance(): Promise<void> {
    if (!this.tracks.length) return;
    await this.playWithFallback(true);
  }

  private async playWithFallback(startAtNextTrack: boolean): Promise<void> {
    if (!this.tracks.length) return;

    this.advancing = true;
    for (let attempt = 0; attempt < this.tracks.length; attempt++) {
      if (startAtNextTrack || attempt > 0) {
        this.currentIndex = (this.currentIndex + 1) % this.tracks.length;
      }
      startAtNextTrack = false;

      const result = await this.playCurrentTrack();
      if (result.started) {
        this.advancing = false;
        return;
      }
      if (!result.retryable) {
        break;
      }
    }

    this.advancing = false;
    this.broadcast();
  }

  private async playCurrentTrack(): Promise<PlayAttemptResult> {
    if (!this.tracks.length) return { started: false, retryable: false };
    if (!this.discord.isVoiceReady()) {
      this.loading = false;
      this.broadcast();
      console.warn('[PlaybackState] Discord voice connection is not ready; refusing to cycle tracks');
      audioEvent('playback', 'voice connection not ready: not starting a song');
      return { started: false, retryable: false };
    }

    const track = this.tracks[this.currentIndex]!;
    const query = `${track.name} ${track.artists.join(' ')}`;
    this.loading = true;
    this.broadcast();
    const startedAt = Date.now();
    const elapsed = () => `${Date.now() - startedAt} ms`;
    audioEvent('playback', `starting ${songLabel(track)} (${this.currentIndex + 1}/${this.tracks.length})`);
    try {
      // Instant when this song was prefetched while the previous one played
      const audio = await withTimeout(this.audio.open(track), SEARCH_TIMEOUT_MS, 'YouTube search');
      if (!audio) throw new Error(`No YouTube result for: ${query}`);
      audioEvent('playback', `audio stream ready after ${elapsed()}`);
      const { stream: probed, type } = await withTimeout(demuxProbe(audio.stream), STREAM_SETUP_TIMEOUT_MS, 'Audio probe');
      audioEvent('playback', `format ${type} found after ${elapsed()}`);
      const resource = createAudioResource(probed, { inputType: type, metadata: { title: track.name } });
      this.loading = false;
      this.discord.playNow(resource);
      audioEvent('playback', `handed to the Discord player after ${elapsed()}`);
      this.prefetchNext();
      return { started: true, retryable: true };
    } catch (err: any) {
      this.loading = false;
      this.audio.dropCurrent();
      console.warn(`[PlaybackState] Failed to start track "${query}": ${String(err?.message ?? err)}`);
      audioEvent('playback', `failed to start ${songLabel(track)} after ${elapsed()}: ${String(err?.message ?? err)}`);
      return { started: false, retryable: true };
    }
  }

  resetDiscordPlayback(): void {
    this.prevPlayerStatus = undefined;
    this.advancing = true;   // block poll-loop advance while tearing down
    this.playlist = null;
    this.tracks = [];
    this.audio.clear();
    this.advancing = false;
    this.broadcast();
  }

  async loadLocalMode(playlist: Playlist): Promise<void> {
    this.audio.clear();
    this.playlist = playlist;
    this.tracks = shuffle(playlist.tracks);
    this.currentIndex = 0;
    this.broadcast();
  }

  skipLocalMode(): void {
    if (!this.tracks.length) return;
    this.currentIndex = (this.currentIndex + 1) % this.tracks.length;
    this.broadcast();
  }

  /**
   * Remove a track from the live queue (the playlist file is edited separately).
   * If it's the current track, playback moves to the track that slides into its
   * place. In Discord mode that means cutting the current audio and starting the
   * next track. In local mode the browser reloads the stream itself.
   * Returns false if the track isn't in the queue.
   */
  removeTrack(track: Pick<Track, 'name' | 'artists'>, options: { local?: boolean } = {}): boolean {
    const index = this.tracks.findIndex(t => isSameTrack(t, track));
    if (index === -1) return false;

    const wasCurrent = index === this.currentIndex;
    this.tracks.splice(index, 1);
    if (this.playlist) {
      const playlistIndex = this.playlist.tracks.findIndex(t => isSameTrack(t, track));
      if (playlistIndex !== -1) this.playlist.tracks.splice(playlistIndex, 1);
    }

    if (index < this.currentIndex) {
      this.currentIndex--;
    } else if (this.currentIndex >= this.tracks.length) {
      this.currentIndex = 0;
    }

    if (!wasCurrent || options.local) {
      this.prefetchNext();
      this.broadcast();
      return true;
    }

    // Same ordering as load(): reset before stop() so the poll loop doesn't
    // read the forced Idle as a natural track end and advance a second time.
    this.prevPlayerStatus = undefined;
    this.advancing = false;
    this.discord.stop();
    this.audio.dropCurrent();
    this.broadcast();
    if (this.tracks.length) {
      this.playWithFallback(false).catch(() => {});
    }
    return true;
  }

  /**
   * Add a track (moved in from another playlist) to the end of the live queue.
   * Returns false if it's already queued.
   */
  addTrack(track: Track): boolean {
    if (!this.playlist || this.tracks.some(t => isSameTrack(t, track))) return false;
    const copy = { ...track, artists: [...track.artists] };
    this.tracks.push(copy);
    if (!this.playlist.tracks.some(t => isSameTrack(t, track))) this.playlist.tracks.push(copy);
    this.prefetchNext();
    this.broadcast();
    return true;
  }

  /** The song after the current one, or undefined when there's nothing else to play. */
  peekNextTrack(): Track | undefined {
    if (this.tracks.length < 2) return undefined;
    return this.tracks[(this.currentIndex + 1) % this.tracks.length];
  }

  /** Keep the Discord prefetch pointed at the song after the current one. */
  private prefetchNext(): void {
    if (this.audio.active) this.audio.prefetch(this.peekNextTrack());
  }

  private currentLabel(): string {
    const track = this.tracks[this.currentIndex];
    return track ? songLabel(track) : 'no song';
  }

  private logSnapshot(status: AudioPlayerStatus | undefined): void {
    const cache = this.audio.status();
    const describe = (s: { name: string; bytes: number; ended: boolean; paused: boolean } | null) =>
      s ? `"${s.name}" ${kb(s.bytes)} ${s.ended ? 'downloaded' : s.paused ? 'paused' : 'downloading'}` : 'none';
    const backlog = cache.current && !cache.current.ended ? `, backlog ${kb(cache.current.backlogBytes)}` : '';
    audioEvent(
      'snapshot',
      `player ${status ?? 'none'}, loading ${this.loading}, song ${this.currentLabel()}, ` +
        `cache current ${describe(cache.current)}${backlog}, next ${describe(cache.next)}`,
      true
    );
  }

  /** What the Discord audio cache holds (for /debug). */
  audioStatus(): AudioCacheStatus {
    return this.audio.status();
  }

  /**
   * Record a track's thumbs-up count (already saved to the playlist file) on the
   * live queue so SSE clients see it. Returns false if the track isn't queued.
   */
  setThumbsUp(track: Pick<Track, 'name' | 'artists'>, count: number): boolean {
    let found = false;
    for (const t of [...this.tracks, ...(this.playlist?.tracks ?? [])]) {
      if (isSameTrack(t, track)) {
        t.thumbsUp = count;
        found = true;
      }
    }
    if (found) this.broadcast();
    return found;
  }

  /**
   * Record a track's thumbs-down count (already saved in the edits store) on the
   * live queue so SSE clients see it. Returns false if the track isn't queued.
   */
  setThumbsDown(track: Pick<Track, 'name' | 'artists'>, count: number): boolean {
    let found = false;
    for (const t of [...this.tracks, ...(this.playlist?.tracks ?? [])]) {
      if (isSameTrack(t, track)) {
        t.thumbsDown = count;
        found = true;
      }
    }
    if (found) this.broadcast();
    return found;
  }

  pause(): void {
    if (!this.playlist) throw new Error('No active playlist');
    this.discord.pause();
  }

  resume(): void {
    if (!this.playlist) throw new Error('No active playlist');
    this.discord.resume();
  }

  skip(): Promise<void> {
    if (!this.playlist) throw new Error('No active playlist');
    return this.advance();
  }

  isActive(): boolean {
    return this.playlist !== null;
  }

  getState(): NowPlayingState {
    return {
      playlistName: this.playlist?.name ?? null,
      track: this.tracks[this.currentIndex] ?? null,
      trackIndex: this.currentIndex,
      totalTracks: this.tracks.length,
      playerStatus: this.discord.getPlayerStatus() ?? 'idle',
      loading: this.loading,
    };
  }

  addSSEClient(res: Response): void {
    this.sseClients.add(res);
    res.write(`data: ${JSON.stringify(this.getState())}\n\n`);
  }

  removeSSEClient(res: Response): void {
    this.sseClients.delete(res);
  }

  /**
   * Call `listener` with the state on every change pushed to SSE clients (e.g.
   * the Discord now-playing message). Returns a function that removes it.
   */
  onChange(listener: (state: NowPlayingState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private broadcast(): void {
    const state = this.getState();
    const data = JSON.stringify(state);
    for (const client of this.sseClients) {
      client.write(`data: ${data}\n\n`);
    }
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (err: any) {
        console.warn(`[PlaybackState] State listener failed: ${String(err?.message ?? err)}`);
      }
    }
  }

  destroy(): void {
    clearInterval(this.pollInterval);
    this.discord.stop();
    this.audio.clear();
  }
}
