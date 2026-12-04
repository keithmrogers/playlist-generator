## ADDED Requirements

### Requirement: Mood grid shows one button per playlist
The UI SHALL build the mood buttons from `GET /playlists`, one per playlist `name`, and SHALL NOT hard-code mood names.

#### Scenario: Page loaded with mode selected
- **WHEN** the soundboard view is shown after mode selection
- **THEN** the UI fetches `GET /playlists` and shows one large button per playlist, labelled with its `name`

#### Scenario: Playlist missing when tapped
- **WHEN** a mood button is tapped but no playlist with that `name` exists any more
- **THEN** the server returns an error and the UI shows a brief error state on that button (e.g., red flash)

### Requirement: Tapping a mood button switches playback immediately
The UI SHALL send `POST /play/:name` when a mood button is tapped and reflect the active playlist visually.

#### Scenario: Tap a mood button
- **WHEN** the user taps a mood button
- **THEN** `POST /play/:name` is sent, the tapped button becomes visually active (highlighted), and any previously active button is deactivated

#### Scenario: Tap the currently active playlist
- **WHEN** the user taps the button for the playlist that is already playing
- **THEN** `POST /play/:name` is sent (restarting from a reshuffled track 1) and the button remains active

### Requirement: Now-playing strip is always visible
The UI SHALL display a persistent strip at the bottom of the viewport showing the current track and playback controls.

#### Scenario: Track is playing
- **WHEN** a track is playing
- **THEN** the strip shows the track name, artist(s), current track index, total tracks, and the active playlist name

#### Scenario: Nothing playing
- **WHEN** no playlist is loaded
- **THEN** the strip shows an idle message (e.g., "No playlist selected")

### Requirement: Playback controls in now-playing strip
The UI SHALL provide pause, resume, and skip buttons in the now-playing strip.

#### Scenario: Pause
- **WHEN** the user taps Pause while a track is playing
- **THEN** `POST /pause` is sent and the button changes to Resume

#### Scenario: Resume
- **WHEN** the user taps Resume while paused
- **THEN** `POST /resume` is sent and the button changes to Pause

#### Scenario: Skip
- **WHEN** the user taps Skip
- **THEN** `POST /skip` is sent and the now-playing strip updates to the next track

### Requirement: Real-time status via SSE
The UI SHALL connect to `GET /status` and update the now-playing strip and active button state without polling.

#### Scenario: Track advances automatically
- **WHEN** the current track ends and the server advances to the next track
- **THEN** the now-playing strip updates automatically within 500ms, with no user action required

#### Scenario: SSE connection drops
- **WHEN** the SSE connection is lost (network blip, container restart)
- **THEN** the browser attempts to reconnect automatically using the browser's native EventSource reconnect behaviour

### Requirement: Mobile-first responsive layout
The UI SHALL be usable on a phone held in one hand without zooming or horizontal scrolling.

#### Scenario: Phone viewport
- **WHEN** the page is opened on a screen narrower than 480px
- **THEN** mood buttons stack into a 2-column grid, the now-playing strip is pinned to the bottom, and all text is legible without zooming

### Requirement: Song vote counts in the now-playing strip
The UI SHALL show the current song's thumbs-up and thumbs-down counts in the now-playing strip, from `track.thumbsUp` and `track.thumbsDown` in the SSE state (missing counts show as 0).

#### Scenario: Track with votes
- **WHEN** a track is playing
- **THEN** the 👍 button shows its thumbs-up count and a 👎 count is shown next to it

#### Scenario: One thumbs-up per song play
- **WHEN** the user taps 👍 and the server counts it, or returns `alreadyVoted: true`
- **THEN** the button shows as voted and is disabled until a new play starts (the song changes, or in Discord mode the same song starts again; local mode doesn't signal a restart, so the lock lasts until the song changes); with `alreadyVoted: true` the displayed count is left as is

#### Scenario: Thumbs-down is display only
- **WHEN** the user taps the 👎 count
- **THEN** nothing happens; thumbs-down votes are cast from the Discord now-playing message

#### Scenario: Count changes elsewhere
- **WHEN** a vote is recorded from Discord
- **THEN** the counts update from the next SSE state without a reload

#### Scenario: Nothing playing
- **WHEN** no track is playing
- **THEN** neither count is shown
