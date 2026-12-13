import path from 'path';

// Path to the playlists folder (default to 'playlists' or override via PLAYLIST_FOLDER env var)
export const PLAYLIST_FOLDER = process.env['PLAYLIST_FOLDER'] || path.join(process.cwd(), 'playlists');

// Writable folder for soundboard edits (removed songs, thumbs-up counts), so the
// playlists folder can stay read-only. Override via DATA_FOLDER.
export const DATA_FOLDER = process.env['DATA_FOLDER'] || path.join(process.cwd(), 'data');
