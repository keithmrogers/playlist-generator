/**
 * Debug log for Discord audio (song downloads, the cache, the audio player).
 *
 * - Key events (a song starting, a download ending, a player state change or
 *   error) are always kept in memory, the last `MAX_EVENTS` of them, so after
 *   something goes wrong `GET /debug/audio` shows what led up to it without a
 *   restart. They aren't printed unless verbose is on.
 * - Verbose mode (`AUDIO_DEBUG=1`, or `GET /debug/audio?verbose=on`) also
 *   records detail events (a 5 s snapshot of the player and downloads) and prints
 *   every event to the server log as `[audio-debug] ...`.
 */

const MAX_EVENTS = 500;

const envVerbose = (process.env['AUDIO_DEBUG'] ?? '').toLowerCase();
let verbose = envVerbose === '1' || envVerbose === 'true' || envVerbose === 'on';
const events: string[] = [];

/**
 * Record an audio event. `detail` events are only kept (and printed) in
 * verbose mode; others are always kept and printed in verbose mode.
 */
export function audioEvent(source: string, message: string, detail = false): void {
  if (detail && !verbose) return;
  const line = `${new Date().toISOString()} [${source}] ${message}`;
  events.push(line);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  if (verbose) console.log(`[audio-debug] ${line}`);
}

export const audioDebug = {
  get verbose(): boolean {
    return verbose;
  },
  setVerbose(on: boolean): void {
    if (on === verbose) return;
    verbose = on;
    // Recorded either way, so the log shows when detail starts and stops
    events.push(`${new Date().toISOString()} [debug] verbose ${on ? 'on' : 'off'}`);
    console.log(`[audio-debug] verbose ${on ? 'on' : 'off'}`);
  },
  /** The recorded events, oldest first. */
  recent(): string[] {
    return [...events];
  },
  /** For tests. */
  clear(): void {
    events.length = 0;
  },
};

/** A song as it appears in the log. */
export const songLabel = (t: { name: string; artists: string[] }) => `"${t.name}" (${t.artists.join(', ')})`;

/** Bytes as KB, for the log. */
export const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;
