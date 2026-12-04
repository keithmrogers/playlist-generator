import { jest } from '@jest/globals';

const {
  formatNowPlaying, nowPlayingView, encodeVoteId, decodeVoteId, voteReply, viewForState,
  NowPlayingVotes, NowPlayingSync, castVote, handleVoteButton, CUSTOM_ID_MAX, NOTHING_PLAYING,
} = await import('../../src/services/now-playing-message.js');

const song = { name: 'Song', artists: ['A', 'B'], thumbsUp: 3, thumbsDown: 1 };
const other = { name: 'Other', artists: ['C'] };

function playing(track: any, extra: Partial<{ playlistName: string; playerStatus: string; loading: boolean }> = {}) {
  return { playlistName: 'Tavern', track, playerStatus: 'playing', loading: false, ...extra };
}

describe('formatting', () => {
  it('formats **Song** — A, B with both counts on the buttons', () => {
    expect(formatNowPlaying(song)).toBe('**Song** — A, B');
    const view = nowPlayingView('Tavern', song);
    expect(view.content).toBe('**Song** — A, B');
    expect(view.buttons.map(b => b.label)).toEqual(['👍 3', '👎 1']);
  });

  it('shows zero counts for a song with no votes', () => {
    expect(nowPlayingView('Tavern', other).buttons.map(b => b.label)).toEqual(['👍 0', '👎 0']);
  });

  it('escapes markdown in names', () => {
    expect(formatNowPlaying({ name: 'Dance *Now*', artists: ['DJ_X'] })).toBe('**Dance \\*Now\\*** — DJ\\_X');
  });
});

describe('custom_id', () => {
  it('round-trips a track whose name contains ":" and unicode', () => {
    const target = { playlistName: 'Tavern: Night', track: { name: 'Ballade: Mélodie 🎻 | 100%', artists: ['Bjørk', 'Søren'] } };
    const id = encodeVoteId('up', target);
    expect(id.startsWith('vote:up:')).toBe(true);
    expect(id.length).toBeLessThanOrEqual(CUSTOM_ID_MAX);
    expect(decodeVoteId(id)).toEqual({ direction: 'up', target });
    expect(decodeVoteId(encodeVoteId('down', target))).toEqual({ direction: 'down', target });
  });

  it('keeps a song too long for 100 characters under the limit and still decodes it', () => {
    const target = { playlistName: 'Combat', track: { name: 'x'.repeat(150), artists: ['Long Artist Name'] } };
    const id = encodeVoteId('down', target);
    expect(id.length).toBeLessThanOrEqual(CUSTOM_ID_MAX);
    expect(decodeVoteId(id)).toEqual({ direction: 'down', target });
  });

  it('round-trips a playlist or song whose name starts with "#"', () => {
    const target = { playlistName: '#1 Tavern', track: { name: '#hashtag # song', artists: ['#A'] } };
    const id = encodeVoteId('up', target);
    expect(id).toBe('vote:up:%231 Tavern|%23hashtag %23 song|%23A');
    expect(decodeVoteId(id)).toEqual({ direction: 'up', target });
    const literal = { playlistName: 'Tavern', track: { name: 'Song %23 %7C %25', artists: [] } };
    expect(decodeVoteId(encodeVoteId('down', literal))).toEqual({ direction: 'down', target: literal });
  });

  it('rejects ids that are not votes', () => {
    expect(decodeVoteId('other:up:a|b')).toBeNull();
    expect(decodeVoteId('vote:sideways:a|b')).toBeNull();
    expect(decodeVoteId('vote:up:onlyplaylist')).toBeNull();
    expect(decodeVoteId('vote:up:#unknownhash')).toBeNull();
  });
});

describe('NowPlayingVotes', () => {
  const target = { playlistName: 'Tavern', track: song };

  it("rejects the same user's second vote on a song play, either button", () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(song));
    expect(votes.claim('u1', target)).toEqual({ accepted: true, updateMessage: true });
    expect(votes.claim('u1', target)).toEqual({ accepted: false, updateMessage: false });
    expect(votes.claim('u2', target).accepted).toBe(true);
    expect(voteReply('up', true)).toBe('Thumbs up saved');
    expect(voteReply('down', true)).toBe('Thumbs down saved');
    expect(voteReply('down', false)).toBe('You already voted on this song');
  });

  it('resets the voters when the track changes', () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(song));
    votes.claim('u1', target);
    votes.observe(playing(other, { loading: true }));
    votes.observe(playing(song, { loading: true }));
    expect(votes.claim('u1', target).accepted).toBe(true);
  });

  it('treats the same song starting again as a new play', () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(song));
    votes.claim('u1', target);
    votes.observe(playing(song, { loading: true }));
    expect(votes.claim('u1', target).accepted).toBe(true);
  });

  it('keeps one play when load() shows the song and then starts loading it', () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(other));
    votes.claim('u1', { playlistName: 'Tavern', track: other });
    votes.observe(playing(song, { playerStatus: 'idle' }));
    votes.observe(playing(song, { playerStatus: 'idle', loading: true }));
    expect(votes.claim('u1', target).accepted).toBe(true);
    votes.observe(playing(song, { playerStatus: 'buffering' }));
    votes.observe(playing(song));
    expect(votes.claim('u1', target).accepted).toBe(false);
  });

  it('records a vote for a song no longer playing but says not to update the message', () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(song));
    votes.observe(playing(other, { loading: true }));
    expect(votes.claim('u1', target)).toEqual({ accepted: true, updateMessage: false });
  });

  it('lets a user vote again after their claim is released', () => {
    const votes = new NowPlayingVotes();
    votes.observe(playing(song));
    votes.claim('u1', target);
    votes.release('u1', target);
    expect(votes.claim('u1', target).accepted).toBe(true);
  });
});

describe('viewForState', () => {
  it('shows the song while Discord is playing, loading or paused', () => {
    expect(viewForState(playing(song), true).content).toBe('**Song** — A, B');
    expect(viewForState(playing(song, { playerStatus: 'idle', loading: true }), true).buttons).toHaveLength(2);
    expect(viewForState(playing(song, { playerStatus: 'paused' }), true).buttons).toHaveLength(2);
  });

  it('shows Nothing playing when idle, stopped, in local mode or disconnected', () => {
    expect(viewForState(playing(song, { playerStatus: 'idle' }), true)).toEqual({ content: NOTHING_PLAYING, buttons: [] });
    expect(viewForState({ playlistName: null, track: null, playerStatus: 'idle', loading: false }, true).buttons).toEqual([]);
    expect(viewForState(playing(song), false).buttons).toEqual([]);
  });
});

describe('NowPlayingSync', () => {
  let poster: { postOrEditNowPlaying: jest.Mock<any>; clearNowPlaying: jest.Mock<any> };

  beforeEach(() => {
    jest.useFakeTimers();
    poster = {
      postOrEditNowPlaying: jest.fn(async () => {}),
      clearNowPlaying: jest.fn(async () => {}),
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function settle() {
    await jest.advanceTimersByTimeAsync(1000);
  }

  it('does not post Nothing playing before any song has played', async () => {
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song, { playerStatus: 'idle' }), true);
    await settle();
    expect(poster.postOrEditNowPlaying).not.toHaveBeenCalled();
    expect(poster.clearNowPlaying).not.toHaveBeenCalled();
  });

  it('coalesces a burst of changes into one update, and skips unchanged views', async () => {
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song, { playerStatus: 'idle' }), true);
    sync.update(playing(song, { playerStatus: 'idle', loading: true }), true);
    sync.update(playing(song, { playerStatus: 'buffering' }), true);
    sync.update(playing(song), true);
    await settle();
    expect(poster.postOrEditNowPlaying).toHaveBeenCalledTimes(1);
    expect(poster.postOrEditNowPlaying.mock.calls[0]![0]).toEqual(nowPlayingView('Tavern', song));

    sync.update(playing(song, { playerStatus: 'paused' }), true);
    await settle();
    expect(poster.postOrEditNowPlaying).toHaveBeenCalledTimes(1);
  });

  it('edits for new counts and a new track, then clears when stopped', async () => {
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song), true);
    await settle();
    sync.update(playing({ ...song, thumbsUp: 4 }), true);
    await settle();
    expect(poster.postOrEditNowPlaying.mock.calls[1]![0].buttons[0].label).toBe('👍 4');
    sync.update(playing(other, { loading: true }), true);
    await settle();
    expect(poster.postOrEditNowPlaying.mock.calls[2]![0].content).toBe('**Other** — C');
    sync.update({ playlistName: null, track: null, playerStatus: 'idle', loading: false }, true);
    await settle();
    expect(poster.clearNowPlaying).toHaveBeenCalledTimes(1);
  });

  it('logs a failed update instead of throwing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    poster.postOrEditNowPlaying.mockImplementation(async () => { throw new Error('Missing Access'); });
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song), true);
    await settle();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Missing Access'));
    warn.mockRestore();
  });

  it('retries a failed post on the next state change, even if the view is the same', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    poster.postOrEditNowPlaying.mockImplementationOnce(async () => { throw new Error('Service Unavailable'); });
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song), true);
    await settle();
    expect(poster.postOrEditNowPlaying).toHaveBeenCalledTimes(1);

    // same view (e.g. a pause/resume): still not on Discord, so try again
    sync.update(playing(song, { playerStatus: 'paused' }), true);
    await settle();
    expect(poster.postOrEditNowPlaying).toHaveBeenCalledTimes(2);

    // now it's sent: an unchanged view isn't sent again
    sync.update(playing(song), true);
    await settle();
    expect(poster.postOrEditNowPlaying).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('retries a failed clear on the next state change', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const stopped = { playlistName: null, track: null, playerStatus: 'idle', loading: false };
    const sync = new NowPlayingSync(poster, 100);
    sync.update(playing(song), true);
    await settle();
    poster.clearNowPlaying.mockImplementationOnce(async () => { throw new Error('rate limited'); });
    sync.update(stopped, true);
    await settle();
    sync.update(stopped, true);
    await settle();
    expect(poster.clearNowPlaying).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('resets voters as the track changes', () => {
    const sync = new NowPlayingSync(poster, 100);
    const target = { playlistName: 'Tavern', track: song };
    sync.update(playing(song), true);
    sync.votes.claim('u1', target);
    sync.update(playing(other, { loading: true }), true);
    sync.update(playing(song, { loading: true }), true);
    expect(sync.votes.claim('u1', target).accepted).toBe(true);
    sync.destroy();
  });
});

function makeDeps(active = 'Tavern') {
  const counts = { up: 3, down: 1 };
  const deps = {
    findPlaylistFile: jest.fn(async (name: string) => (name === 'Tavern' ? { file: 'tavern.json', playlist: { name: 'Tavern' } } : null)),
    playlists: {
      thumbsUpTrack: jest.fn(async (_file: string, track: any) => (track.name === 'Song' ? ++counts.up : null)),
      thumbsDownTrack: jest.fn(async (_file: string, track: any) => (track.name === 'Song' ? ++counts.down : null)),
    },
    playback: {
      getState: jest.fn(() => ({ playlistName: active, track: { name: 'Song', artists: ['A', 'B'], thumbsUp: counts.up, thumbsDown: counts.down } })),
      setThumbsUp: jest.fn(() => true),
      setThumbsDown: jest.fn(() => true),
    },
  };
  return deps;
}

const songTarget = { playlistName: 'Tavern', track: { name: 'Song', artists: ['A', 'B'] } };

function votesPlaying(track: any = song) {
  const votes = new NowPlayingVotes();
  votes.observe(playing(track));
  return votes;
}

describe('castVote (shared by the thumbs-up route and the Discord buttons)', () => {
  it('saves a thumbs-up and shows it on the live queue', async () => {
    const deps = makeDeps();
    await expect(castVote(votesPlaying(), deps, 'soundboard', songTarget, 'up'))
      .resolves.toEqual({ status: 'ok', playlistName: 'Tavern', count: 4 });
    expect(deps.playlists.thumbsUpTrack).toHaveBeenCalledWith('tavern.json', { name: 'Song', artists: ['A', 'B'] });
    expect(deps.playback.setThumbsUp).toHaveBeenCalledWith({ name: 'Song', artists: ['A', 'B'] }, 4);
    expect(deps.playlists.thumbsDownTrack).not.toHaveBeenCalled();
  });

  it('saves a thumbs-down through thumbsDownTrack + setThumbsDown', async () => {
    const deps = makeDeps();
    await expect(castVote(votesPlaying(), deps, 'discord:u1', songTarget, 'down'))
      .resolves.toEqual({ status: 'ok', playlistName: 'Tavern', count: 2 });
    expect(deps.playback.setThumbsDown).toHaveBeenCalledWith({ name: 'Song', artists: ['A', 'B'] }, 2);
  });

  it('counts two soundboard thumbs-ups in one play once, and again after a track change', async () => {
    const deps = makeDeps();
    const votes = votesPlaying();
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).resolves.toMatchObject({ status: 'ok', count: 4 });
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).resolves.toEqual({ status: 'already-voted', playlistName: 'Tavern', count: 4 });
    expect(deps.playlists.thumbsUpTrack).toHaveBeenCalledTimes(1);

    votes.observe(playing(other, { loading: true }));
    votes.observe(playing(song, { loading: true }));
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).resolves.toMatchObject({ status: 'ok', count: 5 });
  });

  it('shares the voter set between the soundboard and Discord without mixing voters', async () => {
    const deps = makeDeps();
    const votes = votesPlaying();
    await castVote(votes, deps, 'soundboard', songTarget, 'up');
    await expect(castVote(votes, deps, 'discord:u1', songTarget, 'up')).resolves.toMatchObject({ status: 'ok' });
    await expect(castVote(votes, deps, 'discord:u1', songTarget, 'down')).resolves.toMatchObject({ status: 'already-voted' });
  });

  it('always counts a song that is not playing now', async () => {
    const deps = makeDeps();
    const votes = votesPlaying(other);
    await castVote(votes, deps, 'soundboard', songTarget, 'up');
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).resolves.toMatchObject({ status: 'ok', count: 5 });
  });

  it('updates the live queue even when the vote came through another playlist (counts are per song)', async () => {
    const deps = makeDeps('Combat');
    await castVote(new NowPlayingVotes(), deps, 'soundboard', songTarget, 'up');
    expect(deps.playback.setThumbsUp).toHaveBeenCalledWith({ name: 'Song', artists: ['A', 'B'] }, 4);
    await castVote(new NowPlayingVotes(), deps, 'discord:u1', songTarget, 'down');
    expect(deps.playback.setThumbsDown).toHaveBeenCalledWith({ name: 'Song', artists: ['A', 'B'] }, 2);
  });

  it('reports an unknown playlist or song, and lets the voter try again', async () => {
    const deps = makeDeps();
    const votes = votesPlaying(other);
    const otherTarget = { playlistName: 'Tavern', track: other };
    await expect(castVote(votes, deps, 'soundboard', { ...songTarget, playlistName: 'Nope' }, 'up')).resolves.toEqual({ status: 'no-playlist' });
    await expect(castVote(votes, deps, 'soundboard', otherTarget, 'up')).resolves.toEqual({ status: 'no-track', playlistName: 'Tavern' });
    await expect(castVote(votes, deps, 'soundboard', otherTarget, 'up')).resolves.toMatchObject({ status: 'no-track' });
  });

  it('gives the vote back when saving fails', async () => {
    const deps = makeDeps();
    deps.playlists.thumbsUpTrack.mockImplementationOnce(async () => { throw new Error('disk full'); });
    const votes = votesPlaying();
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).rejects.toThrow('disk full');
    await expect(castVote(votes, deps, 'soundboard', songTarget, 'up')).resolves.toMatchObject({ status: 'ok' });
  });
});

describe('handleVoteButton', () => {
  it('saves the first vote and refuses the second from the same user', async () => {
    const deps = makeDeps();
    const votes = votesPlaying();
    const up = encodeVoteId('up', songTarget);
    const down = encodeVoteId('down', songTarget);
    await expect(handleVoteButton({ customId: up, userId: 'u1' }, votes, deps)).resolves.toBe('Thumbs up saved');
    await expect(handleVoteButton({ customId: down, userId: 'u1' }, votes, deps)).resolves.toBe('You already voted on this song');
    await expect(handleVoteButton({ customId: down, userId: 'u2' }, votes, deps)).resolves.toBe('Thumbs down saved');
    expect(deps.playlists.thumbsUpTrack).toHaveBeenCalledTimes(1);
    expect(deps.playlists.thumbsDownTrack).toHaveBeenCalledTimes(1);
  });

  it('ignores buttons it cannot decode', async () => {
    const deps = makeDeps();
    await expect(handleVoteButton({ customId: 'nope', userId: 'u1' }, new NowPlayingVotes(), deps))
      .resolves.toBe('That button is no longer active');
    expect(deps.findPlaylistFile).not.toHaveBeenCalled();
  });

  it('says so when the song is gone from the playlist', async () => {
    const deps = makeDeps();
    const id = encodeVoteId('up', { playlistName: 'Tavern', track: other });
    await expect(handleVoteButton({ customId: id, userId: 'u1' }, new NowPlayingVotes(), deps))
      .resolves.toBe('That song is no longer in the playlist');
  });
});
