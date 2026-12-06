import 'dotenv/config';
import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import { DiscordService } from './services/discord-service.js';
import { PlaylistService } from './services/playlist-service.js';
import { PlaybackState } from './playback-state.js';
import { YouTubeService } from './services/youtube-service.js';
import { AudioCache } from './services/audio-cache.js';
import { TrackEditsStore } from './services/track-edits.js';
import { NowPlayingSync, castVote, handleVoteButton } from './services/now-playing-message.js';
import type { VoteDeps } from './services/now-playing-message.js';
import { DATA_FOLDER, PLAYLIST_FOLDER } from './config.js';
import { audioDebug } from './services/audio-debug.js';

const token = process.env['DISCORD_TOKEN'];
const channelId = process.env['DISCORD_VOICE_CHANNEL_ID'];

if (!token || !channelId) {
  console.error('Missing required environment variables: DISCORD_TOKEN and DISCORD_VOICE_CHANNEL_ID');
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'src', 'public');
const PORT = parseInt(process.env['PORT'] ?? '3000', 10);

const discord = new DiscordService(token, channelId);
const playlists = new PlaylistService(PLAYLIST_FOLDER, new TrackEditsStore(path.join(DATA_FOLDER, 'track-edits.json')));
const cachePath = path.join(__dirname, '..', 'youtube-cache.json');
const playback = new PlaybackState(discord, cachePath);
const localYt = new YouTubeService();
// Local mode (the browser plays): the song playing now plus the next one, fetched ahead
const localAudio = new AudioCache(localYt, 'mp3');
let discordLoggedIn = false;
let discordVoiceConnected = false;
const app = express();

// The now-playing message with 👍/👎 buttons in the voice channel's text chat.
// It follows the same state as SSE, and only shows songs Discord is playing.
const nowPlaying = new NowPlayingSync(discord);
playback.onChange(state => nowPlaying.update(state, discordVoiceConnected));

discord.onDisconnect = () => {
  if (discordVoiceConnected) {
    discordVoiceConnected = false;
    playback.resetDiscordPlayback();
  }
};
app.use(express.json());
app.use(express.static(publicDir));

// --- Helpers ---

async function findPlaylistFile(name: string) {
  const files = await playlists.getPlaylists();
  for (const file of files) {
    const playlist = await playlists.loadPlaylist(file);
    if (playlist.name === name) return { file, playlist };
  }
  return null;
}

async function findPlaylist(name: string) {
  return (await findPlaylistFile(name))?.playlist ?? null;
}

// Thumbs-up/down go through one path, from the soundboard or Discord buttons.
const voteDeps: VoteDeps = { findPlaylistFile, playlists, playback };

discord.onButton = (press) => handleVoteButton(press, nowPlaying.votes, voteDeps);

// --- Routes ---

app.post('/connect-discord', async (_req, res) => {
  try {
    if (!discordLoggedIn) {
      await discord.connect();
      await discord.init();
      discordLoggedIn = true;
    }
    // Always attempt connectVoice — it's idempotent (no-op if already Ready)
    // and recovers from kicks or takes over from another running instance.
    await discord.connectVoice();
    discordVoiceConnected = true;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: String(err.message ?? err) });
  }
});

app.post('/disconnect-discord', (_req, res) => {
  discord.disconnectVoice();
  discordVoiceConnected = false;
  nowPlaying.update(playback.getState(), false);
  res.json({ ok: true });
});

app.get('/playlists', async (_req, res) => {
  const files = await playlists.getPlaylists();
  const result = await Promise.all(
    files.map(async (file) => {
      try {
        const p = await playlists.loadPlaylist(file);
        return { name: p.name, trackCount: p.tracks.length };
      } catch (err) {
        console.error(`Skipping invalid playlist ${file}:`, err);
        return null;
      }
    })
  );
  res.json(
    result
      .filter((p): p is { name: string; trackCount: number } => p !== null)
      .sort((a, b) => a.name.localeCompare(b.name))
  );
});

app.post('/play/:name', async (req, res) => {
  const playlist = await findPlaylist(req.params['name']!);
  if (!playlist) {
    res.status(404).json({ error: `Playlist "${req.params['name']}" not found` });
    return;
  }
  await playback.load(playlist);
  res.json({ ok: true, playlist: playlist.name });
});

app.post('/pause', (_req, res) => {
  if (!playback.isActive()) {
    res.status(409).json({ error: 'No active playlist' });
    return;
  }
  playback.pause();
  res.json({ ok: true });
});

app.post('/resume', (_req, res) => {
  if (!playback.isActive()) {
    res.status(409).json({ error: 'No active playlist' });
    return;
  }
  playback.resume();
  res.json({ ok: true });
});

app.post('/skip', async (req, res) => {
  if (!playback.isActive()) {
    res.status(409).json({ error: 'No active playlist' });
    return;
  }
  if (req.query['local'] === '1') {
    playback.skipLocalMode();
  } else {
    await playback.skip();
  }
  res.json({ ok: true });
});

// Permanently remove a track from a playlist file (and from the live queue if
// that playlist is playing). Body: { name: string, artists: string[] }.
// ?local=1 means the browser is playing it and will reload the stream itself.
app.delete('/playlists/:name/tracks', async (req, res) => {
  const { name, artists } = req.body ?? {};
  if (typeof name !== 'string' || !Array.isArray(artists) || !artists.every(a => typeof a === 'string')) {
    res.status(400).json({ error: 'Body must be { name: string, artists: string[] }' });
    return;
  }

  const found = await findPlaylistFile(req.params['name']!);
  if (!found) {
    res.status(404).json({ error: `Playlist "${req.params['name']}" not found` });
    return;
  }

  try {
    const updated = await playlists.removeTrack(found.file, { name, artists });
    if (!updated) {
      res.status(404).json({ error: `Track "${name}" not found in "${found.playlist.name}"` });
      return;
    }
    if (playback.getState().playlistName === updated.name) {
      playback.removeTrack({ name, artists }, { local: req.query['local'] === '1' });
    }
    res.json({ ok: true, playlist: updated.name, trackCount: updated.tracks.length });
  } catch (err: any) {
    res.status(500).json({ error: String(err.message ?? err) });
  }
});

// Move a track to another playlist (e.g. a song in the wrong mood).
// Body: { name, artists, to }. ?local=1 as for removing.
app.post('/playlists/:name/tracks/move', async (req, res) => {
  const { name, artists, to } = req.body ?? {};
  if (
    typeof name !== 'string' || !Array.isArray(artists) || !artists.every(a => typeof a === 'string') ||
    typeof to !== 'string'
  ) {
    res.status(400).json({ error: 'Body must be { name: string, artists: string[], to: string }' });
    return;
  }
  if (to === req.params['name']) {
    res.status(400).json({ error: 'The song is already in that playlist' });
    return;
  }

  const source = await findPlaylistFile(req.params['name']!);
  if (!source) {
    res.status(404).json({ error: `Playlist "${req.params['name']}" not found` });
    return;
  }
  const target = await findPlaylistFile(to);
  if (!target) {
    res.status(404).json({ error: `Playlist "${to}" not found` });
    return;
  }

  try {
    const moved = await playlists.moveTrack(source.file, target.file, { name, artists });
    if (!moved) {
      res.status(404).json({ error: `Track "${name}" not found in "${source.playlist.name}"` });
      return;
    }
    const active = playback.getState().playlistName;
    if (active === moved.from.name) {
      playback.removeTrack({ name, artists }, { local: req.query['local'] === '1' });
    } else if (active === moved.to.name) {
      playback.addTrack(moved.track);
    }
    res.json({ ok: true, from: moved.from.name, to: moved.to.name, trackCount: moved.from.tracks.length });
  } catch (err: any) {
    res.status(500).json({ error: String(err.message ?? err) });
  }
});

// Add a thumbs-up to a track, once per play of the song that's playing now
// (shared with Discord listeners); other songs always count. Body: { name, artists }.
app.post('/playlists/:name/tracks/thumbs-up', async (req, res) => {
  const { name, artists } = req.body ?? {};
  if (typeof name !== 'string' || !Array.isArray(artists) || !artists.every(a => typeof a === 'string')) {
    res.status(400).json({ error: 'Body must be { name: string, artists: string[] }' });
    return;
  }

  try {
    const target = { playlistName: req.params['name']!, track: { name, artists } };
    const result = await castVote(nowPlaying.votes, voteDeps, 'soundboard', target, 'up');
    if (result.status === 'no-playlist') {
      res.status(404).json({ error: `Playlist "${req.params['name']}" not found` });
      return;
    }
    if (result.status === 'no-track') {
      res.status(404).json({ error: `Track "${name}" not found in "${result.playlistName}"` });
      return;
    }
    res.json({ ok: true, thumbsUp: result.count, alreadyVoted: result.status === 'already-voted' });
  } catch (err: any) {
    res.status(500).json({ error: String(err.message ?? err) });
  }
});

app.get('/stream/:name', async (req, res) => {
  // Safari often probes a media URL and closes it straight away; don't start a
  // pipeline for a request that's already gone.
  let clientGone = false;
  res.on('close', () => { clientGone = true; });

  const playlist = await findPlaylist(req.params['name']!);
  if (!playlist) {
    res.status(404).json({ error: `Playlist "${req.params['name']}" not found` });
    return;
  }

  // Load playlist in local mode if it changed
  const state = playback.getState();
  if (state.playlistName !== playlist.name) {
    await playback.loadLocalMode(playlist);
  }

  const track = playback.getState().track;
  if (!track) {
    res.status(503).json({ error: 'No track available' });
    return;
  }

  try {
    // MP3, not WebM/Opus: plays in iPhone Safari as well as desktop browsers.
    // Instant when this song was prefetched while the previous one played, and
    // a repeat request for the same song (Safari) replays it from memory.
    const audio = await localAudio.open(track);
    if (!audio) {
      res.status(404).json({ error: 'No YouTube result for track' });
      return;
    }
    if (clientGone) {
      audio.cancel();
      return;
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    audio.stream.pipe(res);
    // Stop feeding only this request; the download itself is owned by the cache
    res.on('close', () => audio.cancel());
    localAudio.prefetch(playback.peekNextTrack());
  } catch {
    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream audio' });
  }
});

app.get('/debug', (_req, res) => {
  const conn = discord.getVoiceConnection();
  res.json({
    discord: {
      clientReady: discord.healthCheck().clientReady,
      connectionStatus: conn?.state.status ?? 'none',
      connectionPing: conn?.ping,
      playerError: discord.getPlayerError() ?? null,
    },
    playback: playback.getState(),
    prefetch: { discord: playback.audioStatus(), local: localAudio.status() },
  });
});

// Audio debug log as plain text (readable on a phone). `?verbose=on|off`
// switches detailed logging (also printed to the server log) at runtime.
app.get('/debug/audio', (req, res) => {
  const v = String(req.query['verbose'] ?? '').toLowerCase();
  if (['on', '1', 'true'].includes(v)) audioDebug.setVerbose(true);
  else if (['off', '0', 'false'].includes(v)) audioDebug.setVerbose(false);
  const events = audioDebug.recent();
  res.type('text/plain').setHeader('Cache-Control', 'no-store');
  res.send(
    [
      `verbose: ${audioDebug.verbose ? 'on' : 'off'} (switch with ?verbose=on or ?verbose=off)`,
      `events: ${events.length}, oldest first`,
      '',
      ...events,
      '',
    ].join('\n')
  );
});

app.get('/status', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  playback.addSSEClient(res);
  req.on('close', () => playback.removeSSEClient(res));
});

// --- Start ---

const server = app.listen(PORT);

process.on('SIGTERM', () => {
  nowPlaying.destroy();
  playback.destroy();
  localAudio.clear();
  discord.destroy();
  server.close(() => process.exit(0));
});
