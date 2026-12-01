const modePicker      = document.getElementById('mode-picker');
const modeChip        = document.getElementById('mode-chip');
const nowPlayingLabel = document.getElementById('now-playing-label');
const nowPlayingTrack = document.getElementById('now-playing-track');
const bufferingBadge  = document.getElementById('buffering-badge');
const btnPauseResume  = document.getElementById('btn-pause-resume');
const btnSkip         = document.getElementById('btn-skip');
const btnRemove       = document.getElementById('btn-remove');
const btnThumbsUp     = document.getElementById('btn-thumbs-up');
const thumbsCount     = document.getElementById('thumbs-count');
const localAudio      = document.getElementById('local-audio');
const moodGrid        = document.getElementById('mood-grid');

const STORAGE_KEY = 'playback-mode';
let activeMode = null;
let paused = false;
let activePlaylistName = null;
let lastState = null;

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

async function playPlaylist(name) {
  if (activeMode === 'local') {
    localAudio.src = `/stream/${encodeURIComponent(name)}`;
    try {
      await localAudio.play();
    } catch {
      flashError(name);
    }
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
    if (paused) {
      await localAudio.play();
    } else {
      localAudio.pause();
    }
    paused = !paused;
    btnPauseResume.textContent = paused ? '▶' : '⏸';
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
    await fetch('/skip?local=1', { method: 'POST' });
    if (activePlaylistName) {
      localAudio.src = `/stream/${encodeURIComponent(activePlaylistName)}`;
      try { await localAudio.play(); } catch { /* ignore */ }
    }
  } else {
    await fetch('/skip', { method: 'POST' });
  }
});

btnRemove.addEventListener('click', async () => {
  const track = lastState?.track;
  const playlistName = activePlaylistName;
  if (!track || !playlistName) return;
  if (!confirm(`Remove "${track.name}" from ${playlistName}? This edits the playlist file.`)) return;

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
    if (activeMode === 'local') {
      localAudio.src = `/stream/${encodeURIComponent(playlistName)}`;
      try { await localAudio.play(); } catch { /* ignore */ }
    }
  } finally {
    btnRemove.disabled = false;
  }
});

// Every tap counts. Requests are sent one at a time so the count only ever moves forward.
let thumbsChain = Promise.resolve();

btnThumbsUp.addEventListener('click', () => {
  const track = lastState?.track;
  const playlistName = activePlaylistName;
  if (!track || !playlistName) return;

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
      const { thumbsUp } = await res.json();
      // Only show it if that song is still the one on screen
      if (lastState?.track?.name === track.name && activePlaylistName === playlistName) {
        thumbsCount.textContent = String(thumbsUp);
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
  lastState = state;
  activePlaylistName = state.playlistName;
  setActiveButton(activePlaylistName);

  if (!state.playlistName) {
    nowPlayingLabel.textContent = 'No playlist selected';
    nowPlayingTrack.textContent = '';
    btnPauseResume.hidden = true;
    btnSkip.hidden = true;
    btnRemove.hidden = true;
    btnThumbsUp.hidden = true;
    stopBufferingTimer();
    setLoadingButton(null);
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
  btnThumbsUp.hidden = !state.track;
  thumbsCount.textContent = String(state.track?.thumbsUp ?? 0);
}

// --- Init ---

loadMoodButtons();
connectSSE();
