import { jest } from '@jest/globals';

describe('audio debug log', () => {
  afterEach(() => {
    delete process.env['AUDIO_DEBUG'];
    jest.restoreAllMocks();
  });

  it('keeps key events quietly, and detail events only when verbose', async () => {
    const { audioDebug, audioEvent } = await import('../../src/services/audio-debug.js');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    audioDebug.clear();
    audioEvent('cache', 'song started');
    audioEvent('cache', 'download paused', true);
    expect(audioDebug.recent()).toEqual([expect.stringMatching(/^\S+Z \[cache\] song started$/)]);
    expect(log).not.toHaveBeenCalled();

    audioDebug.setVerbose(true);
    audioEvent('cache', 'download paused', true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[audio-debug] '));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[cache] download paused'));
    expect(audioDebug.recent().at(-1)).toContain('[cache] download paused');
    audioDebug.setVerbose(false);
  });

  it('keeps only the last 500 events', async () => {
    const { audioDebug, audioEvent } = await import('../../src/services/audio-debug.js');
    audioDebug.clear();
    for (let i = 0; i < 520; i++) audioEvent('t', `event ${i}`);
    const events = audioDebug.recent();
    expect(events).toHaveLength(500);
    expect(events[0]).toContain('event 20');
    expect(events.at(-1)).toContain('event 519');
  });

  it('starts verbose when AUDIO_DEBUG=1', async () => {
    jest.resetModules();
    process.env['AUDIO_DEBUG'] = '1';
    const { audioDebug } = await import('../../src/services/audio-debug.js');
    expect(audioDebug.verbose).toBe(true);
    jest.resetModules();
    delete process.env['AUDIO_DEBUG'];
    const fresh = await import('../../src/services/audio-debug.js');
    expect(fresh.audioDebug.verbose).toBe(false);
  });
});
