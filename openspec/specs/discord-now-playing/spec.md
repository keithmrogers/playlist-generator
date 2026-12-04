## ADDED Requirements

### Requirement: Now-playing message in the voice channel's text chat
In Discord mode the bot SHALL keep one now-playing message in the built-in text chat of the voice channel set by `DISCORD_VOICE_CHANNEL_ID`. No new environment variable is used. The bot needs View Channel, Send Messages and Read Message History in that channel, in addition to Connect and Speak.

#### Scenario: Playback starts
- **WHEN** Discord playback starts
- **THEN** the bot posts a message if it has none yet in this process, otherwise it edits the one it has (even after "Nothing playing", so it may be far up the chat); the content is `**Song** — Artist(s)` (artists joined with `, `) and one button row: `👍 <up count>` and `👎 <down count>`; no embed, cover art or extra fields

#### Scenario: Track changes
- **WHEN** the track changes
- **THEN** the same message is edited to show the new song and its counts; no new message is posted

#### Scenario: Burst of state changes
- **WHEN** several state changes arrive within 300ms
- **THEN** they produce at most one edit, and no edit is sent if the text and buttons are unchanged

#### Scenario: Process restarts
- **WHEN** the process restarts (the message id is kept in memory only)
- **THEN** the next playback start posts a new message; buttons on the old message that aren't hashed still record votes

#### Scenario: Message deleted
- **WHEN** editing the message fails with Discord error 10008 (Unknown Message)
- **THEN** the bot posts a fresh message and edits that one from then on

#### Scenario: Other edit error
- **WHEN** editing the message (including the "Nothing playing" edit) fails with any other error, such as a rate limit or network error
- **THEN** the error is logged, no new message is posted, the message is kept, and the edit is retried on the next state change

#### Scenario: Playback stops
- **WHEN** playback is idle or stopped, or voice disconnects
- **THEN** the message is edited to "Nothing playing" with no buttons

#### Scenario: Local mode
- **WHEN** the browser plays the audio (local mode)
- **THEN** no now-playing message is posted or edited

### Requirement: Vote buttons identify their song
Each button's `custom_id` SHALL name the vote direction, playlist and song, so a press counts for the song the message showed.

#### Scenario: Normal length
- **WHEN** the encoded id fits in Discord's 100-character limit
- **THEN** it is `vote:up|down:<playlist>|<song>|<artist>...` with only `%`, `|` and `#` escaped (`%25`, `%7C`, `%23`, so a payload never starts with `#`), and it decodes back to the same song, including names with `:` or unicode

#### Scenario: Over-long id
- **WHEN** the encoded id would exceed 100 characters
- **THEN** it is `vote:<dir>:#<hash>`, resolved from an in-memory table

#### Scenario: Stale hashed button after restart
- **WHEN** a hashed button is pressed after the process restarted
- **THEN** nothing is recorded and the user gets an ephemeral "That button is no longer active"

### Requirement: One vote per voter per song play
Votes from Discord and the soundboard SHALL go through one helper, `castVote()`, with one shared per-play voter set: Discord users as `discord:<userId>`, the soundboard as `soundboard`. Each voter gets at most one vote (either direction) per play of a song.

#### Scenario: First vote
- **WHEN** a user presses 👍 or 👎 for the song that is playing
- **THEN** the count is saved through the same path as the soundboard (`thumbsUpTrack` + `setThumbsUp`, or `thumbsDownTrack` + `setThumbsDown`), the message shows the new counts, and the user gets an ephemeral "Thumbs up saved" or "Thumbs down saved"

#### Scenario: Second vote on the same play
- **WHEN** the same user presses either button again while that song is still playing
- **THEN** the counts do not change and the user gets an ephemeral "You already voted on this song"

#### Scenario: Soundboard votes share the set
- **WHEN** the soundboard 👍 is used twice during one play
- **THEN** the first vote counts and the second returns `alreadyVoted: true` with the count unchanged; Discord users still get their own vote

#### Scenario: Next play
- **WHEN** the track changes, or (in Discord mode) the same song starts again
- **THEN** the set of voters is cleared

#### Scenario: Vote for a song that is no longer playing
- **WHEN** a press arrives for a song other than the one playing (the button's `custom_id` names the song and playlist)
- **THEN** the vote is saved for that song but the message counts are not edited

#### Scenario: Vote for a song removed since
- **WHEN** a press arrives for a song (or playlist) that is no longer in the playlist files and edits
- **THEN** nothing is saved and the user gets an ephemeral "That song is no longer in the playlist"

#### Scenario: Thumbs-down is a count only
- **WHEN** a song gets thumbs-down votes
- **THEN** nothing is skipped or removed; the count is stored in `track-edits.json` and shown in the soundboard

#### Scenario: Counts belong to the song
- **WHEN** a song with a stored vote count is moved to another mood, or is in more than one playlist
- **THEN** it shows the same 👍/👎 counts everywhere; before any vote is stored, each playlist shows its own file's seed count, which can differ

### Requirement: Vote handling never disturbs playback
The bot SHALL acknowledge each button press within 3 seconds and SHALL contain handler errors.

#### Scenario: Slow disk write
- **WHEN** a vote is pressed
- **THEN** the interaction is deferred as an ephemeral reply before the count is written to disk

#### Scenario: Handler error
- **WHEN** handling a press throws
- **THEN** the error is logged; the process keeps running and playback is unaffected
