import { createHash } from 'crypto';
import { isSameTrack } from './playlist-service.js';
import type { Track } from './playlist-service.js';

/**
 * The Discord now-playing message: its text, the 👍/👎 button ids, the
 * one-vote-per-user-per-song-play rule, and keeping one message in step with
 * the playback state. Nothing here talks to Discord directly, so it's testable
 * without a client.
 */

export type VoteDirection = 'up' | 'down';

type TrackKey = Pick<Track, 'name' | 'artists'>;

/** The song a button was shown for. */
export interface VoteTarget {
  playlistName: string;
  track: TrackKey;
}

export interface NowPlayingButton {
  customId: string;
  label: string;
}

/** What the message should say. No buttons means "Nothing playing". */
export interface NowPlayingView {
  content: string;
  buttons: NowPlayingButton[];
}

/** The parts of `NowPlayingState` the message follows. */
export interface NowPlayingSnapshot {
  playlistName: string | null;
  track: Track | null;
  playerStatus: string;
  loading: boolean;
}

export const NOTHING_PLAYING = 'Nothing playing';

/** Discord rejects a button `custom_id` longer than this. */
export const CUSTOM_ID_MAX = 100;

const PREFIX = 'vote';
/** Marks a custom_id whose song is too long to fit, looked up by hash instead. */
const HASHED = '#';

function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>])/g, '\\$1');
}

/** `**Song** — Artist A, Artist B` */
export function formatNowPlaying(track: TrackKey): string {
  const song = `**${escapeMarkdown(track.name)}**`;
  return track.artists.length ? `${song} — ${escapeMarkdown(track.artists.join(', '))}` : song;
}

export function nowPlayingView(playlistName: string, track: Track): NowPlayingView {
  const target = { playlistName, track };
  return {
    content: formatNowPlaying(track),
    buttons: [
      { customId: encodeVoteId('up', target), label: `👍 ${track.thumbsUp ?? 0}` },
      { customId: encodeVoteId('down', target), label: `👎 ${track.thumbsDown ?? 0}` },
    ],
  };
}

export function nothingPlayingView(): NowPlayingView {
  return { content: NOTHING_PLAYING, buttons: [] };
}

// Fields are joined with `|`. Only `%`, `|` and `#` are escaped, so unicode
// stays one character each and as much as possible fits in Discord's 100
// characters. Escaping `#` means a payload never starts with the hash marker.
function escapeField(field: string): string {
  return field.replace(/%/g, '%25').replace(/\|/g, '%7C').replace(/#/g, '%23');
}

function unescapeField(field: string): string {
  return field.replace(/%23/g, '#').replace(/%7C/g, '|').replace(/%25/g, '%');
}

function targetHash(target: VoteTarget): string {
  return createHash('sha256')
    .update(JSON.stringify([target.playlistName, target.track.name, target.track.artists]))
    .digest('base64url')
    .slice(0, 22);
}

/**
 * Songs whose custom_id would be too long, by hash. Lives for the process; a
 * button on a message from before a restart can't be resolved and is ignored.
 */
const longTargets = new Map<string, VoteTarget>();

/** `vote:up|down:<playlist>|<song>|<artist>...`, or `vote:up|down:#<hash>` when that's over 100 characters. */
export function encodeVoteId(direction: VoteDirection, target: VoteTarget): string {
  const fields = [target.playlistName, target.track.name, ...target.track.artists].map(escapeField);
  const id = `${PREFIX}:${direction}:${fields.join('|')}`;
  if (id.length <= CUSTOM_ID_MAX) return id;

  const hash = targetHash(target);
  longTargets.set(hash, { playlistName: target.playlistName, track: { name: target.track.name, artists: [...target.track.artists] } });
  return `${PREFIX}:${direction}:${HASHED}${hash}`;
}

/** The vote a button stands for, or null if the id isn't one of ours (or its song is unknown). */
export function decodeVoteId(customId: string): { direction: VoteDirection; target: VoteTarget } | null {
  const first = customId.indexOf(':');
  const second = customId.indexOf(':', first + 1);
  if (first === -1 || second === -1 || customId.slice(0, first) !== PREFIX) return null;

  const direction = customId.slice(first + 1, second);
  if (direction !== 'up' && direction !== 'down') return null;
  const payload = customId.slice(second + 1);

  if (payload.startsWith(HASHED)) {
    const target = longTargets.get(payload.slice(HASHED.length));
    return target ? { direction, target } : null;
  }

  const fields = payload.split('|').map(unescapeField);
  if (fields.length < 2) return null;
  const [playlistName, name, ...artists] = fields as [string, string, ...string[]];
  return { direction, target: { playlistName, track: { name, artists } } };
}

export function voteReply(direction: VoteDirection, accepted: boolean): string {
  if (!accepted) return 'You already voted on this song';
  return direction === 'up' ? 'Thumbs up saved' : 'Thumbs down saved';
}

function sameTarget(a: VoteTarget, b: VoteTarget): boolean {
  return a.playlistName === b.playlistName && isSameTrack(a.track, b.track);
}

export interface VoteClaim {
  /** False if this voter already voted on this song play: don't count it. */
  accepted: boolean;
  /** True if the song is still playing, so the message counts should change. */
  updateMessage: boolean;
}

/**
 * Who has voted on the song playing now: Discord users (`discord:<id>`) and the
 * soundboard (`soundboard`). One vote per voter per song play, either button;
 * the voters reset when the track changes. A vote for a song that isn't playing
 * now has no voter set, so it's always counted.
 */
export class NowPlayingVotes {
  private current?: { target: VoteTarget; voters: Set<string> };
  private wasLoading = false;

  /** Follow the playback state; a new song (or the same song starting again) is a new play. */
  observe(state: NowPlayingSnapshot): void {
    const target = state.playlistName && state.track
      ? { playlistName: state.playlistName, track: { name: state.track.name, artists: [...state.track.artists] } }
      : undefined;
    const restarted = state.loading && !this.wasLoading;
    this.wasLoading = state.loading;

    if (!target) {
      this.current = undefined;
      return;
    }
    if (this.current && sameTarget(this.current.target, target)) {
      // load() shows the song, then starts loading it: one play, not two.
      if (!restarted || !this.current.voters.size) return;
    }
    this.current = { target, voters: new Set() };
  }

  /** Claim a voter's vote for the song a button was shown for. */
  claim(voterId: string, target: VoteTarget): VoteClaim {
    if (!this.current || !sameTarget(this.current.target, target)) {
      return { accepted: true, updateMessage: false };
    }
    if (this.current.voters.has(voterId)) return { accepted: false, updateMessage: false };
    this.current.voters.add(voterId);
    return { accepted: true, updateMessage: true };
  }

  /** Give a claim back (saving the vote failed), so the voter can try again. */
  release(voterId: string, target: VoteTarget): void {
    if (this.current && sameTarget(this.current.target, target)) this.current.voters.delete(voterId);
  }
}

/** Where the message lives: `DiscordService` in the app, a fake in tests. */
export interface NowPlayingPoster {
  /** Edit the session's message, or post a new one if there's none (or the edit failed). */
  postOrEditNowPlaying(view: NowPlayingView): Promise<void>;
  /** Edit the session's message to "Nothing playing" with no buttons. No-op if there isn't one. */
  clearNowPlaying(): Promise<void>;
}

const PLAYING_STATUSES = new Set(['playing', 'buffering', 'paused', 'autopaused']);

/** What the message should show for this state. */
export function viewForState(state: NowPlayingSnapshot, discordActive: boolean): NowPlayingView {
  const playing = discordActive && state.playlistName && state.track &&
    (state.loading || PLAYING_STATUSES.has(state.playerStatus));
  return playing ? nowPlayingView(state.playlistName!, state.track!) : nothingPlayingView();
}

function sameView(a: NowPlayingView, b: NowPlayingView): boolean {
  return a.content === b.content &&
    a.buttons.length === b.buttons.length &&
    a.buttons.every((btn, i) => btn.customId === b.buttons[i]!.customId && btn.label === b.buttons[i]!.label);
}

const SYNC_DELAY_MS = 300;

/**
 * Keeps the one Discord message in step with the playback state. Updates are
 * debounced and only sent when the text or buttons change, one request at a
 * time. Errors are logged, never thrown.
 */
export class NowPlayingSync {
  readonly votes = new NowPlayingVotes();
  private poster: NowPlayingPoster;
  private delayMs: number;
  private wanted?: NowPlayingView;
  private sent?: NowPlayingView;
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;

  constructor(poster: NowPlayingPoster, delayMs = SYNC_DELAY_MS) {
    this.poster = poster;
    this.delayMs = delayMs;
  }

  /** Call on every playback state change. `discordActive` is false in local mode or when voice is down. */
  update(state: NowPlayingSnapshot, discordActive: boolean): void {
    this.votes.observe(state);
    this.wanted = viewForState(state, discordActive);
    if (this.timer || this.sending) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.delayMs);
  }

  private async flush(): Promise<void> {
    this.sending = true;
    try {
      while (this.wanted && !(this.sent && sameView(this.wanted, this.sent))) {
        const view = this.wanted;
        // Nothing to clear before the first song: don't post "Nothing playing".
        if (!view.buttons.length && !this.sent) break;
        try {
          if (view.buttons.length) {
            await this.poster.postOrEditNowPlaying(view);
          } else {
            await this.poster.clearNowPlaying();
          }
        } catch (err: any) {
          // Leave `sent` as it was, so the next state change tries again.
          console.warn(`[NowPlaying] Failed to update the Discord message: ${String(err?.message ?? err)}`);
          break;
        }
        this.sent = view;
      }
    } finally {
      this.sending = false;
    }
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

// --- Votes, shared by the soundboard route and the Discord buttons ---

export interface VoteDeps {
  findPlaylistFile(name: string): Promise<{ file: string; playlist: { name: string } } | null>;
  playlists: {
    thumbsUpTrack(file: string, track: TrackKey): Promise<number | null>;
    thumbsDownTrack(file: string, track: TrackKey): Promise<number | null>;
  };
  playback: {
    getState(): { track: Pick<Track, 'name' | 'artists' | 'thumbsUp' | 'thumbsDown'> | null };
    setThumbsUp(track: TrackKey, count: number): boolean;
    setThumbsDown(track: TrackKey, count: number): boolean;
  };
}

export type VoteResult =
  | { status: 'no-playlist' }
  | { status: 'no-track'; playlistName: string }
  | { status: 'ok'; playlistName: string; count: number }
  /** This voter already voted on this song play; `count` is the unchanged total. */
  | { status: 'already-voted'; playlistName: string; count: number };

/**
 * Add one thumbs-up or thumbs-down to a song, at most once per voter per song
 * play: saved in the edits store, then shown on the live queue. Used by the
 * soundboard route (voter `soundboard`) and the Discord buttons (`discord:<userId>`).
 */
export async function castVote(
  votes: NowPlayingVotes,
  deps: VoteDeps,
  voterId: string,
  target: VoteTarget,
  direction: VoteDirection,
): Promise<VoteResult> {
  const found = await deps.findPlaylistFile(target.playlistName);
  if (!found) return { status: 'no-playlist' };
  const key = { name: target.track.name, artists: target.track.artists };
  const claimTarget = { playlistName: found.playlist.name, track: key };

  if (!votes.claim(voterId, claimTarget).accepted) {
    // Already voted means it's the song playing now, so the live queue has its count.
    const current = deps.playback.getState().track;
    const count = (direction === 'up' ? current?.thumbsUp : current?.thumbsDown) ?? 0;
    return { status: 'already-voted', playlistName: found.playlist.name, count };
  }

  let count: number | null;
  try {
    count = direction === 'up'
      ? await deps.playlists.thumbsUpTrack(found.file, key)
      : await deps.playlists.thumbsDownTrack(found.file, key);
  } catch (err) {
    votes.release(voterId, claimTarget);
    throw err;
  }
  if (count === null) {
    votes.release(voterId, claimTarget);
    return { status: 'no-track', playlistName: found.playlist.name };
  }

  // Counts are per song, so the live queue shows it whichever playlist the vote
  // came through (a no-op when the song isn't queued).
  if (direction === 'up') deps.playback.setThumbsUp(key, count);
  else deps.playback.setThumbsDown(key, count);
  return { status: 'ok', playlistName: found.playlist.name, count };
}

/**
 * Handle a press of a now-playing button as voter `discord:<userId>`.
 * Returns the ephemeral reply text.
 */
export async function handleVoteButton(
  press: { customId: string; userId: string },
  votes: NowPlayingVotes,
  deps: VoteDeps,
): Promise<string> {
  const vote = decodeVoteId(press.customId);
  if (!vote) return 'That button is no longer active';

  // Counts on the message follow the playback state, so a vote for the song
  // that's playing shows up there; one for an earlier song doesn't.
  const result = await castVote(votes, deps, `discord:${press.userId}`, vote.target, vote.direction);
  switch (result.status) {
    case 'ok': return voteReply(vote.direction, true);
    case 'already-voted': return voteReply(vote.direction, false);
    default: return 'That song is no longer in the playlist';
  }
}
