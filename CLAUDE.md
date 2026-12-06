# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

All commands run from `client-app/`:

```bash
npm run build       # Compile TypeScript → dist/
npm run dev         # Watch mode (auto-recompile)
npm start           # Start the server (requires build first)
npm test            # Run all tests
npm test -- discord   # Run test files whose path matches (this Jest rejects --testPathPattern)
```

To run in a container (build first):

```bash
podman build -t soundboard .
podman run --env-file .env -v /path/to/playlists:/app/playlists:ro -v /path/to/data:/app/data -p 3000:3000 soundboard
```

## CI and releases

`.github/workflows/ci.yml` runs the Containerfile `test` stage (uploads coverage) and builds the runtime image on every PR and push to `main`.

Releasing is one click, via `.github/workflows/release.yml`:

1. Merge to `main` and let `ci` go green.
2. Actions -> **release** -> **Run workflow** from `main`, pick the bump (`minor` default, or `patch`/`major`).
3. It checks `ci` passed for that commit, builds and pushes `ghcr.io/keithmrogers/playlist-generator:<tag>`, creates the tag (bumped from the latest `v*.*.*`), and opens a PR on `keithmrogers/homelab` bumping `stacks/playlist-generator/compose.yaml`. If that stack doesn't exist yet, it warns and skips the PR.
4. Merge the homelab PR when ready; that redeploys the soundboard.

If a job fails, use "Re-run failed jobs". Re-running the whole workflow after the tag exists fails by design. `.github/scripts/test.sh` checks the release scripts locally.

**One-time token setup:** the homelab PR needs a fine-grained PAT (owner `keithmrogers`, repo `homelab` only, Contents + Pull requests read/write) saved as the `HOMELAB_TOKEN` Actions secret in this repo. Without it the release still tags and pushes the image, and the run warns.

## Architecture

This is a TypeScript/Node.js HTTP server that streams ambient D&D music playlists to a Discord voice channel. A browser-based soundboard UI (served by the same server) lets you switch moods from a phone or laptop at the table.

**Entry point:** `src/server.ts` → compiles to `dist/server.js`

**Data flow:**
1. On startup, `DiscordService` connects to the configured voice channel and holds that connection for the lifetime of the process.
2. `PlaybackState` (`src/playback-state.ts`) owns the active playlist, shuffled track queue, current index, and SSE broadcaster. It polls `DiscordService.getPlayerStatus()` every 200ms; a Playing→Idle transition triggers auto-advance to the next track.
3. Express serves REST endpoints (`/playlists`, `/play/:name`, `/pause`, `/resume`, `/skip`, and the song edits `DELETE /playlists/:name/tracks` (remove a song), `POST /playlists/:name/tracks/move` (move a song to another mood) and `POST /playlists/:name/tracks/thumbs-up` (one soundboard vote per song play; returns `{ ok, thumbsUp, alreadyVoted }`), all recorded in the edits store and reflected in the live queue) and an SSE stream (`/status`) for real-time now-playing updates.
4. Static files in `src/public/` (HTML/CSS/JS) are served at `/`. The frontend connects to `/status` via `EventSource` and updates the UI without polling. It shows the song's thumbs-up count on the 👍 button and its thumbs-down count next to it (display only; thumbs-down votes come from Discord). The 👍 counts once per song play: after a vote, or when the route returns `alreadyVoted: true` (count unchanged), the button shows as voted and is disabled until a new play starts (the song changes, or `loading` turns on, which covers the same song starting again in Discord mode; local mode never sets `loading`, so there the lock lasts until the song changes).
5. When a mood button is tapped: `POST /play/:name` → `PlaybackState.load()` stops current audio immediately, shuffles the new playlist, and starts track 0. `AudioCache.open()` returns the song's audio (already downloading if it was prefetched, otherwise `YouTubeService` searches YouTube and spawns `yt-dlp`); `DiscordService.playNow()` starts the audio player without blocking.

**Module system:** ESM (`"type": "module"`), TypeScript compiles to `dist/`. Static assets in `src/public/` are not compiled — the server references them via `import.meta.url`-relative path.

## Key Implementation Details

- **Discord voice UDP workaround:** `DiscordService` uses reflection-based networking state to work around `discord.js` issue #9185 (keepalive bug).
- **Non-blocking playback:** `DiscordService.playNow()` starts the audio player without awaiting — `PlaybackState`'s poll loop handles advancement via the Playing→Idle state transition. This avoids concurrent `playResource` promise conflicts when switching playlists mid-song.
- **Playlist switching — immediate cut:** `PlaybackState.load()` resets `prevPlayerStatus = undefined` before calling `discord.stop()`, preventing the poll loop from misreading the forced Idle as a natural track end and triggering a spurious advance.
- **YouTube subprocess:** `YouTubeService.openAudio()` uses `child_process.spawn` (not `execFile`) to avoid buffer size limits; errors are suppressed to prevent unhandled rejections. Each call returns its own `AudioStreamHandle`.
- **Pre-buffering (`AudioCache`, `src/services/audio-cache.ts`):** owns all song downloads, one cache for Discord (`webm`) in `PlaybackState` and one for the browser (`mp3`) in `server.ts`. It keeps the song playing now plus the next one: once a song starts, `prefetch(peekNextTrack())` downloads the next song into memory (up to 8 MB until it plays), so the song change has no buffering gap. When it starts is set by `prefetchAfter`: the mp3 cache uses the default `'delay'` (3s after the song starts); the Discord cache uses `'downloaded'` (only once the current song's download has ended or failed), so two yt-dlp processes (each with Node) never run at once, because Discord needs every 20 ms Opus frame on time and has no client buffer to hide CPU spikes. A waiting prefetch is re-checked whenever it could start and dropped if it is no longer the next song. Opening a different song drops the others and kills their processes. The mp3 cache keeps a song for replays up to 32 MB; the Discord cache is `replayable: false` (audio is held only until its one reader takes it, so a repeat of the same song downloads again), which saves that memory. Each reader has its own queue: it is handed one chunk per `_read` and its end only after it has taken every chunk, because `demuxProbe` puts the bytes it read back with `push()`, which fails after the end is queued (a fully prefetched song never started) and reorders audio if later chunks are already buffered. A reader whose queue reaches 1 MB pauses the download until it catches up. Queue changes (remove, move in, skip) refresh the prefetch.
- **Local mode (browser plays the audio, incl. iPhone):** `GET /stream/:name` pipes yt-dlp through ffmpeg and serves `audio/mpeg`, since iPhone Safari is unreliable with WebM/Opus. A repeat request for the same song (Safari probes a media URL, then re-requests it) replays from the `AudioCache` buffer; a closing request only detaches its own reader. The browser auto-advances on `ended` (via `POST /skip?local=1`) and sets Media Session metadata for lock-screen controls.
- **Discord now-playing message:** in Discord mode the bot keeps one message in the voice channel's built-in text chat (the `DISCORD_VOICE_CHANNEL_ID` channel; no extra setting): `**Song** — Artist(s)` plus `👍 <count>` / `👎 <count>` buttons. The message id is kept in memory only: the bot posts a message when it has none yet in this process and edits that one from then on, including when playback starts again after "Nothing playing" (so it may be far up the chat). If an edit fails with Discord error 10008 (Unknown Message, i.e. the message was deleted), it posts a fresh one. Any other edit error (rate limit, network) is logged, the message is kept, and the edit is retried on the next state change; `clearNowPlaying()` handles errors the same way. After a restart it posts a new message; the old one's non-hashed buttons still work. When playback stops or voice disconnects it becomes "Nothing playing" with no buttons. `NowPlayingSync` follows `PlaybackState.onChange` (fired from `broadcast()`, like SSE), waits 300ms so a burst of changes becomes one edit, and only edits when the text or buttons change. Local mode doesn't post the message. Code: `src/services/now-playing-message.ts` (formatting, `custom_id`, voters, `castVote`), `DiscordService.postOrEditNowPlaying()`/`clearNowPlaying()`.
- **Button `custom_id`:** `vote:up|down:<playlist>|<song>|<artist>...` (only `%`, `|` and `#` escaped, as `%25`, `%7C`, `%23`, so a payload never starts with the hashed-id marker `#`). Discord caps it at 100 characters; a longer one becomes `vote:<dir>:#<hash>`, looked up in memory, so after a restart such a button replies "That button is no longer active".
- **Votes: one per voter per song play.** `castVote()` is the single vote path, used by the thumbs-up route (voter `soundboard`) and the Discord buttons (voter `discord:<userId>`). They share one per-play voter set, reset when the track changes or (Discord mode) the same song starts again. A repeat vote (either button) changes nothing: Discord replies ephemerally "You already voted on this song", the route returns `alreadyVoted: true`. A vote for a song that isn't playing now is still counted, without touching the message. Counts are saved via `thumbsUpTrack`/`setThumbsUp` or `thumbsDownTrack`/`setThumbsDown`. Thumbs-down is a count only: nothing is skipped or removed. Discord interactions are deferred (ephemeral) before writing to disk; handler errors are logged, never thrown into playback.
- **Discord permissions:** in the voice channel the bot needs Connect and Speak (audio), plus View Channel, Send Messages and Read Message History (the now-playing message). Button clicks need only the `Guilds` gateway intent; no privileged intents.
- **Audio debug log (`src/services/audio-debug.ts`):** `audioEvent(source, message, detail?)` records playback events: songs starting and ending, cache opens, downloads requested/started/ended/dropped, prefetch decisions, Discord player state changes and errors, voice connection changes. Key events are always kept in memory (the last 500) and printed nowhere; `GET /debug/audio` shows them as plain text (readable on a phone), so after a problem the history is there without a restart. Verbose mode (`AUDIO_DEBUG=1`, or `GET /debug/audio?verbose=on` / `off` at runtime) also records a snapshot every 5 s (player status, `loading`, download progress, paused state and reader backlog) and prints every event to the server log as `[audio-debug] ...`. Keep events to a few per song (no per-chunk logging) so 500 covers a session. `GET /debug` (JSON) also shows the caches' `status()`.
- **SSE:** `GET /status` uses Server-Sent Events (one-way, browser auto-reconnects). State is pushed to all connected clients on every player status change (within 200ms poll interval).

## Invariants (don't break these)

- **One advancement path.** Only the poll loop's `Playing→Idle` transition (with `!advancing`) calls `advance()`. Every path that sets `advancing = true` must reset it on every exit, or auto-advance freezes.
- **Load ordering.** `load()` resets `prevPlayerStatus`/`advancing` *before* `discord.stop()` and `audio.clear()`.
- **Timeouts.** Search, stream setup and `demuxProbe` stay wrapped in `withTimeout`. A buffering stall over 20s skips the track. If voice isn't ready, playback refuses to cycle (non-retryable).
- **Subprocesses.** Every `spawn` gets no-op `error` handlers on proc, stdout and stderr, and must be killable through its `AudioStreamHandle.cancel()` (SIGINT, then SIGTERM, then SIGKILL), which `AudioCache` calls when it drops a song.
- **yt-dlp binary.** Must work when the bundled binary is absent. The container sets `YOUTUBE_DL_SKIP_DOWNLOAD=true` and installs yt-dlp via pip.
- **SSE shape.** `NowPlayingState` fields (`playlistName, track, trackIndex, totalTracks, playerStatus, loading`, with `track.thumbsUp`/`track.thumbsDown` counts) are read by `src/public/app.js`. Change both together.
- **Frontend** is vanilla static HTML/CSS/JS: no framework, build step or CDN (it may run on a LAN with no internet). Mood buttons come from `GET /playlists`. Never hard-code them.
- **ESM.** Relative imports end in `.js`. Resolve runtime paths via `import.meta.url`.
- **New env vars or runtime files** go in both `.env.example` files, this file, and the Containerfile's final stage.
- **Releases.** Never push tags or images, dispatch `release.yml`, or open homelab PRs on your own. Prepare the change and tell the user the step.

## Testing

- Tests use ESM mocking: call `jest.unstable_mockModule(...)` at top level, then `await import('../../src/....js')` the subject afterwards. A static import or `jest.mock` hoisting won't see the mocks.
- Never spawn real yt-dlp, hit YouTube or log in to Discord. Mock `child_process`, `youtube-dl-exec` and the Discord service.
- `PlaybackState` starts a 200ms interval in its constructor. Call `destroy()` in `afterEach`, and prefer fake timers for poll-loop tests.
- `tests/discord-playback.test.ts` plays real WebM/Opus files (`tests/fixtures/audio/`, 3 s each) through the real `AudioCache`, `demuxProbe` and a real `AudioPlayer` with no voice connection, with only yt-dlp faked. It checks every song plays all its frames (including a next song that is still downloading at the song change), songs change quickly, and only one download runs at a time. On failure it reports what played, the player state and errors, and what the soundboard sees. Extend it for any change to Discord playback. It does not cover the voice connection itself (UDP, network) or the CPU load of real yt-dlp.

## Agent fleet

Three agents in `.claude/agents/`: **lead** (plans, files issues, owns docs, CI and the REST/SSE contract), **builder** (one issue per PR, `client-app/` only) and **reviewer** (reviews PRs, never edits). See `docs/FLEET.md` for the loop. Keith merges; agents never merge to `main`, push tags or dispatch releases.

## Environment Variables

```
DISCORD_TOKEN               # required
DISCORD_VOICE_CHANNEL_ID    # required
PORT                        # optional, default 3000
PLAYLIST_FOLDER             # optional, default ./playlists (read-only is fine)
DATA_FOLDER                 # optional, default ./data; must be writable (soundboard edits)
AUDIO_DEBUG                 # optional; 1 starts the audio debug log verbose (see "Audio debug log")
```

## Playlist Format

Each JSON file in `PLAYLIST_FOLDER` must have a `name` field (used as the mood button label) and a `tracks` array. The server never writes playlist files, so the folder can be mounted read-only.

```json
{
  "name": "Combat",
  "tracks": [
    { "name": "Track Title", "artists": ["Artist Name"] },
    { "name": "Another Track", "artists": ["Artist Name"], "thumbsUp": 3, "thumbsDown": 1 }
  ]
}
```

Edits made from the soundboard and Discord are stored in `DATA_FOLDER/track-edits.json` and applied whenever a playlist is loaded (`TrackEditsStore`, `src/services/track-edits.ts`). The file is `version: 2`:

- `playlists`: per playlist `name`, `removed` songs and `added` songs (moved in from another mood). A moved song is hidden in its old playlist and appended to the new one.
- `votes`: a top-level list, one entry per song (`{ name, artists, thumbsUp?, thumbsDown? }`, matched on name + exact artist list). Counts belong to the song, not the playlist: once the song has a stored count (or the playlist files agree on it), it shows the same count in every playlist it's in, and a moved song keeps its counts. Before that, each playlist shows its own file's seed, which can differ; the first vote starts from the seed of the playlist it was cast in.

A version-1 file (counts per playlist) is migrated on load: the same song's counts from different playlists are summed, and the file is rewritten as version 2. Removals and moves carry over unchanged. The version-1 file is first copied to `track-edits.v1.bak.json` (an existing backup is never overwritten). A `track-edits.json` that isn't valid JSON or isn't shaped like an edits file is renamed to `track-edits.corrupt-<timestamp>.json` and logged, and the store starts empty, so the next write can't destroy it.

Optional `thumbsUp` and `thumbsDown` numbers on a track in a playlist file seed that song's counts. Re-copying playlist files keeps edits, except ones the new files already reflect (the campaign repo folds edits into its playlist files and re-copies them). On load:

- a removal whose song is gone from that playlist's file is dropped, and so is a moved-in song the file now has;
- a stored count (thumbs-up and thumbs-down checked separately) is dropped only when every playlist file passes a shape check (`name`, a `tracks` array, each track with a `name` and `artists` array; if any fails, all counts are kept) and every playlist file containing the song carries that same count, and the song isn't a moved-in edit in any playlist. Otherwise it is kept, so votes aren't lost from a playlist that wasn't folded in.
