const modePicker      = document.getElementById('mode-picker');
const modeChip        = document.getElementById('mode-chip');
const nowPlayingLabel = document.getElementById('now-playing-label');
const nowPlayingTrack = document.getElementById('now-playing-track');
const bufferingBadge  = document.getElementById('buffering-badge');
const btnPauseResume  = document.getElementById('btn-pause-resume');
const btnSkip         = document.getElementById('btn-skip');
const btnRemove       = document.getElementById('btn-remove');
const btnMove         = document.getElementById('btn-move');
const moveDialog      = document.getElementById('move-dialog');
const moveSong        = document.getElementById('move-song');
const moveTargets     = document.getElementById('move-targets');
const moveCancel      = document.getElementById('move-cancel');
const btnThumbsUp     = document.getElementById('btn-thumbs-up');
const thumbsCount     = document.getElementById('thumbs-count');
const thumbsDown      = document.getElementById('thumbs-down');
const thumbsDownCount = document.getElementById('thumbs-down-count');
const localAudio      = document.getElementById('local-audio');
const moodGrid        = document.getElementById('mood-grid');

const STORAGE_KEY = 'playback-mode';
let activeMode = null;
let paused = false;
let activePlaylistName = null;
let lastState = null;
let moodNames = [];

// --- Buffering timer ---

let bufferingStart = null;
let bufferingTimer = null;

function startBufferingTimer() {
  if (bufferingTimer) return;
  bufferingStart = Date.now();
  bufferingBadge.hidden = false;
  bufferingBadge.textContent = 'Buffering 0s';
  bufferingTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - bufferingStart) / 1000);
    bufferingBadge.textContent = `Buffering ${elapsed}s`;
  }, 1000);
}

function stopBufferingTimer() {
  if (!bufferingTimer) return;
  clearInterval(bufferingTimer);
  bufferingTimer = null;
  bufferingStart = null;
  bufferingBadge.hidden = true;
}

// In local mode the browser fetches /stream itself (search + yt-dlp startup can
// take several seconds), and the server never reports that as loading, so track
// it from the <audio> element instead.
let localBuffering = false;

['loadstart', 'waiting'].forEach(ev =>
  localAudio.addEventListener(ev, () => { localBuffering = true; applyBuffering(); }));
['playing', 'pause', 'ended', 'error', 'emptied'].forEach(ev =>
  localAudio.addEventListener(ev, () => { localBuffering = false; applyBuffering(); }));

function localStreamName() {
  try {
    const path = new URL(localAudio.currentSrc || localAudio.src).pathname;
    return path.startsWith('/stream/') ? decodeURIComponent(path.slice('/stream/'.length)) : null;
  } catch {
    return null;
  }
}

function applyBuffering() {
  let loadingName = null;
  if (activeMode === 'local') {
    if (localBuffering) loadingName = localStreamName() ?? activePlaylistName ?? '';
  } else if (lastState?.playlistName && (lastState.loading || lastState.playerStatus === 'buffering')) {
    loadingName = lastState.playlistName;
  }

  if (loadingName !== null) {
    startBufferingTimer();
    setLoadingButton(loadingName);
  } else {
    stopBufferingTimer();
    setLoadingButton(null);
  }
}

// --- Mode picker ---

function showSoundboard(mode, animate = true) {
  activeMode = mode;
  modeChip.textContent = mode === 'local' ? 'Local Audio' : 'Discord Bot';
  if (animate) {
    modePicker.classList.add('dismissed');
  } else {
    modePicker.style.display = 'none';
  }
}

const savedMode = sessionStorage.getItem(STORAGE_KEY);
if (savedMode) {
  showSoundboard(savedMode, false);
}

modeChip.addEventListener('click', async () => {
  if (activeMode === 'discord') {
    await fetch('/disconnect-discord', { method: 'POST' });
  } else if (activeMode === 'local') {
    localAudio.pause();
    localAudio.src = '';
  }
  sessionStorage.removeItem(STORAGE_KEY);
  activeMode = null;
  modePicker.style.display = '';
  modePicker.classList.remove('dismissed');
});

document.querySelectorAll('.mode-opt-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;

    if (mode === 'discord') {
      const label = btn.querySelector('.mode-opt-label');
      const orig = label.textContent;
      label.textContent = 'Connecting…';
      btn.disabled = true;
      try {
        const res = await fetch('/connect-discord', { method: 'POST' });
        if (!res.ok) throw new Error('connect failed');
      } catch {
        label.textContent = orig;
        btn.disabled = false;
        return;
      }
    }

    sessionStorage.setItem(STORAGE_KEY, mode);
    showSoundboard(mode, true);
  });
});

// --- Mood buttons ---

function setActiveButton(name) {
  document.querySelectorAll('.mood-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.name === name);
  });
}

function setLoadingButton(name) {
  document.querySelectorAll('.mood-btn').forEach(btn => {
    btn.classList.toggle('loading', btn.dataset.name === name);
  });
}

function flashError(name) {
  const btn = document.querySelector(`.mood-btn[data-name="${CSS.escape(name)}"]`);
  if (!btn) return;
  btn.classList.remove('error');
  void btn.offsetWidth;
  btn.classList.add('error');
  btn.addEventListener('animationend', () => btn.classList.remove('error'), { once: true });
}

// --- Local playback (this device plays the audio) ---

async function loadLocalStream(name) {
  localAudio.src = `/stream/${encodeURIComponent(name)}`;
  try {
    await localAudio.play();
    return true;
  } catch {
    return false;
  }
}

async function localNextTrack() {
  await fetch('/skip?local=1', { method: 'POST' });
  if (activePlaylistName) await loadLocalStream(activePlaylistName);
}

// Auto-advance when a song ends. Reusing the same <audio> element means iPhone
// Safari lets the next song start without another tap.
localAudio.addEventListener('ended', () => {
  if (activeMode === 'local') localNextTrack();
});

// A song that can't be found or streamed: move on, but stop after a few failures
// in a row so a dead connection doesn't spin through the whole playlist.
const MAX_LOCAL_FAILURES = 3;
let localFailures = 0;
localAudio.addEventListener('playing', () => { localFailures = 0; });
localAudio.addEventListener('error', () => {
  if (activeMode !== 'local' || localStreamName() === null) return; // e.g. src cleared on disconnect
  if (++localFailures > MAX_LOCAL_FAILURES) return;
  localNextTrack();
});

// Keep the pause button right when playback is paused or resumed elsewhere
// (lock screen, Control Center, headphones).
localAudio.addEventListener('play', () => {
  if (activeMode !== 'local') return;
  paused = false;
  btnPauseResume.textContent = '⏸';
});
localAudio.addEventListener('pause', () => {
  if (activeMode !== 'local' || localAudio.ended) return;
  paused = true;
  btnPauseResume.textContent = '▶';
});

// Lock-screen / Control Center controls and now-playing info
if ('mediaSession' in navigator) {
  const handlers = {
    play: () => localAudio.play(),
    pause: () => localAudio.pause(),
    nexttrack: () => { if (activeMode === 'local') localNextTrack(); },
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported action */ }
  }
}

function updateMediaSession(state) {
  if (!('mediaSession' in navigator) || activeMode !== 'local' || typeof MediaMetadata === 'undefined') return;
  const track = state.track;
  navigator.mediaSession.metadata = track
    ? new MediaMetadata({
        title: track.name,
        artist: (track.artists ?? []).join(', '),
        album: state.playlistName ?? 'Soundboard',
      })
    : null;
}

async function playPlaylist(name) {
  if (activeMode === 'local') {
    localFailures = 0;
    if (!(await loadLocalStream(name))) flashError(name);
  } else {
    const res = await fetch(`/play/${encodeURIComponent(name)}`, { method: 'POST' });
    if (!res.ok) flashError(name);
  }
}

async function loadMoodButtons() {
  try {
    const res = await fetch('/playlists');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    moodNames = list.map(({ name }) => name);
    moodGrid.replaceChildren(...list.map(({ name }) => {
      const btn = document.createElement('button');
      btn.className = 'mood-btn';
      btn.dataset.name = name;
      btn.textContent = name;
      btn.addEventListener('click', () => playPlaylist(name));
      return btn;
    }));
    // SSE may have delivered state before the buttons existed
    if (lastState) updateUI(lastState);
  } catch (err) {
    console.error('Failed to load playlists', err);
  }
}

// --- Playback controls ---

btnPauseResume.addEventListener('click', async () => {
  if (activeMode === 'local') {
    // The play/pause listeners update the button
    if (localAudio.paused) {
      try { await localAudio.play(); } catch { /* ignore */ }
    } else {
      localAudio.pause();
    }
  } else {
    if (paused) {
      await fetch('/resume', { method: 'POST' });
    } else {
      await fetch('/pause', { method: 'POST' });
    }
  }
});

btnSkip.addEventListener('click', async () => {
  if (activeMode === 'local') {
    localFailures = 0;
    await localNextTrack();
  } else {
    await fetch('/skip', { method: 'POST' });
  }
});

btnRemove.addEventListener('click', async () => {
  const track = lastState?.track;
  const playlistName = activePlaylistName;
  if (!track || !playlistName) return;
  if (!confirm(`Remove "${track.name}" from ${playlistName}?`)) return;

  btnRemove.disabled = true;
  try {
    const local = activeMode === 'local' ? '?local=1' : '';
    const res = await fetch(`/playlists/${encodeURIComponent(playlistName)}/tracks${local}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: track.name, artists: track.artists ?? [] }),
    });
    if (!res.ok) {
      const { error } = await res.json().catch(() => ({}));
      alert(error ?? `Couldn't remove the song (HTTP ${res.status})`);
      return;
    }
    // Local mode: the server moved to the next track; reload the stream like skip does.
    if (activeMode === 'local') await loadLocalStream(playlistName);
  } finally {
    btnRemove.disabled = false;
  }
});

// --- Move a song to another mood ---

async function moveCurrentSong(target) {
  const track = lastState?.track;
  const playlistName = activePlaylistName;
  if (!track || !playlistName) return;

  btnMove.disabled = true;
  try {
    const local = activeMode === 'local' ? '?local=1' : '';
    const res = await fetch(`/playlists/${encodeURIComponent(playlistName)}/tracks/move${local}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: track.name, artists: track.artists ?? [], to: target }),
    });
    if (!res.ok) {
      const { error } = await res.json().catch(() => ({}));
      alert(error ?? `Couldn't move the song (HTTP ${res.status})`);
      return;
    }
    // It was the current song, so the server moved on; in local mode reload the stream.
    if (activeMode === 'local') await loadLocalStream(playlistName);
  } finally {
    btnMove.disabled = false;
  }
}

btnMove.addEventListener('click', () => {
  const track = lastState?.track;
  if (!track || !activePlaylistName) return;
  const artists = (track.artists ?? []).join(', ');
  moveSong.textContent = artists ? `"${track.name}" by ${artists}` : `"${track.name}"`;
  moveTargets.replaceChildren(...moodNames
    .filter(name => name !== activePlaylistName)
    .map(name => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'move-target';
      btn.textContent = name;
      btn.addEventListener('click', () => {
        moveDialog.close();
        moveCurrentSong(name);
      });
      return btn;
    }));
  moveDialog.showModal();
});

moveCancel.addEventListener('click', () => moveDialog.close());
// Tapping the dimmed area outside the sheet closes it. (Taps on the sheet's own
// padding also target the dialog, so check the position, not just the target.)
moveDialog.addEventListener('click', (e) => {
  if (e.target !== moveDialog) return;
  const r = moveDialog.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  if (!inside) moveDialog.close();
});

// One thumbs-up per song play (the server keeps the voter set, shared with Discord).
// Requests are sent one at a time so the count only ever moves forward.
let thumbsChain = Promise.resolve();
// Counts song plays: bumped when the song on screen changes or a play starts
// (`loading` turns on, which also covers the same song starting again).
// The 👍 stays locked only while the play it was used on is still the current one.
// An extra unlock is harmless: the server answers alreadyVoted.
let playSeq = 0;
let votedPlaySeq = -1;

function playKey(state) {
  if (!state?.track) return null;
  return JSON.stringify([state.playlistName, state.trackIndex, state.track.name, state.track.artists ?? []]);
}

function isNewPlay(prev, next) {
  return playKey(prev) !== playKey(next) || (!!next?.loading && !prev?.loading);
}

function applyVoted() {
  const voted = votedPlaySeq === playSeq && !!lastState?.track;
  btnThumbsUp.disabled = voted;
  btnThumbsUp.classList.toggle('voted', voted);
  btnThumbsUp.setAttribute('aria-pressed', String(voted));
}

btnThumbsUp.addEventListener('click', () => {
  const track = lastState?.track;
  const playlistName = activePlaylistName;
  if (!track || !playlistName || btnThumbsUp.disabled) return;
  const seq = playSeq;

  btnThumbsUp.classList.remove('bumped');
  void btnThumbsUp.offsetWidth;
  btnThumbsUp.classList.add('bumped');

  thumbsChain = thumbsChain.then(async () => {
    try {
      const res = await fetch(`/playlists/${encodeURIComponent(playlistName)}/tracks/thumbs-up`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: track.name, artists: track.artists ?? [] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { thumbsUp, alreadyVoted } = await res.json();
      // Only show it if that play is still the one on screen
      if (playSeq === seq) {
        // alreadyVoted: the count didn't change, so keep what's shown
        if (!alreadyVoted) thumbsCount.textContent = String(thumbsUp);
        votedPlaySeq = seq;
        applyVoted();
      }
    } catch (err) {
      console.error('Thumbs-up failed', err);
    }
  });
});

// --- SSE status updates ---

function connectSSE() {
  const es = new EventSource('/status');
  es.onmessage = (e) => {
    const state = JSON.parse(e.data);
    updateUI(state);
  };
  es.onerror = () => {};
}

function updateUI(state) {
  if (isNewPlay(lastState, state)) playSeq++;
  lastState = state;
  activePlaylistName = state.playlistName;
  setActiveButton(activePlaylistName);

  if (!state.playlistName) {
    nowPlayingLabel.textContent = 'No playlist selected';
    nowPlayingTrack.textContent = '';
    btnPauseResume.hidden = true;
    btnSkip.hidden = true;
    btnRemove.hidden = true;
    btnMove.hidden = true;
    btnThumbsUp.hidden = true;
    thumbsDown.hidden = true;
    applyBuffering();
    return;
  }

  applyBuffering();

  const isPaused = state.playerStatus === 'paused';

  if (activeMode !== 'local') {
    paused = isPaused;
    btnPauseResume.textContent = isPaused ? '▶' : '⏸';
  }

  const trackNum = `${state.trackIndex + 1}/${state.totalTracks}`;
  nowPlayingLabel.textContent = `${state.playlistName}  ·  ${trackNum}`;

  if (state.track) {
    const artists = state.track.artists?.join(', ') ?? '';
    nowPlayingTrack.textContent = artists
      ? `${state.track.name} — ${artists}`
      : state.track.name;
  } else {
    nowPlayingTrack.textContent = '';
  }

  btnPauseResume.hidden = false;
  btnSkip.hidden = false;
  btnRemove.hidden = !state.track;
  btnMove.hidden = !state.track || moodNames.length < 2;
  btnThumbsUp.hidden = !state.track;
  thumbsCount.textContent = String(state.track?.thumbsUp ?? 0);
  thumbsDown.hidden = !state.track;
  thumbsDownCount.textContent = String(state.track?.thumbsDown ?? 0);
  applyVoted();
  updateMediaSession(state);
}

// --- Init ---

loadMoodButtons();
connectSSE();
