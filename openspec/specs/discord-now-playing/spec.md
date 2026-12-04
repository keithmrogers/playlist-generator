## ADDED Requirements

### Requirement: Now-playing message in the voice channel's text chat
In Discord mode the bot SHALL keep one now-playing message in the built-in text chat of the voice channel set by `DISCORD_VOICE_CHANNEL_ID`. No new environment variable is used. The bot needs View Channel, Send Messages and Read Message History in that channel, in addition to Connect and Speak.

#### Scenario: Playback starts
- **WHEN** Discord playback starts
- **THEN** the bot posts one message whose content is `**Song** — Artist(s)` (artists joined with `, `) and one button row: `👍 <up count>` and `👎 <down count>`; no embed, cover art or extra fields

#### Scenario: Track changes
- **WHEN** the track changes
- **THEN** the same message is edited to show the new song and its counts; no new message is posted

#### Scenario: Message deleted or edit fails
- **WHEN** the message was deleted or editing it fails
- **THEN** the bot posts a fresh message and edits that one from then on

#### Scenario: Playback stops
- **WHEN** playback is idle or stopped, or voice disconnects
- **THEN** the message is edited to "Nothing playing" with no buttons

#### Scenario: Local mode
- **WHEN** the browser plays the audio (local mode)
- **THEN** no now-playing message is posted or edited

### Requirement: One vote per Discord user per song play
The bot SHALL record 👍 and 👎 button presses as thumbs-up and thumbs-down votes for the song the message was showing, at most one vote per Discord user per play of that song.

#### Scenario: First vote
- **WHEN** a user presses 👍 or 👎 for the song that is playing
- **THEN** the count is saved through the same path as the soundboard (`thumbsUpTrack` + `setThumbsUp`, or `thumbsDownTrack` + `setThumbsDown`), the message shows the new counts, and the user gets an ephemeral "Thumbs up saved" or "Thumbs down saved"

#### Scenario: Second vote on the same play
- **WHEN** the same user presses either button again while that song is still playing
- **THEN** the counts do not change and the user gets an ephemeral "You already voted on this song"

#### Scenario: Next play
- **WHEN** the track changes
- **THEN** the set of users who voted is cleared

#### Scenario: Vote for a song that is no longer playing
- **WHEN** a press arrives for a song other than the one playing (the button's `custom_id` names the song and playlist)
- **THEN** the vote is saved for that song but the message counts are not edited

#### Scenario: Thumbs-down is a count only
- **WHEN** a song gets thumbs-down votes
- **THEN** nothing is skipped or removed; the count is stored in `track-edits.json` and shown in the soundboard

### Requirement: Vote handling never disturbs playback
The bot SHALL acknowledge each button press within 3 seconds and SHALL contain handler errors.

#### Scenario: Slow disk write
- **WHEN** a vote is pressed
- **THEN** the interaction is deferred as an ephemeral reply before the count is written to disk

#### Scenario: Handler error
- **WHEN** handling a press throws
- **THEN** the error is logged; the process keeps running and playback is unaffected
