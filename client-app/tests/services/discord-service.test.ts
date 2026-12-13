import { jest } from '@jest/globals';

// Fake discord.js client: no login, no network.
const handlers: Record<string, (arg: any) => void> = {};
const channel = {
  isTextBased: () => true,
  send: jest.fn<any>(),
  messages: { edit: jest.fn<any>() },
};
const fakeClient = {
  on: jest.fn((event: string, fn: (arg: any) => void) => { handlers[event] = fn; }),
  once: jest.fn(),
  login: jest.fn(),
  destroy: jest.fn(),
  channels: { fetch: jest.fn(async () => channel) },
};

class FakeButton {
  data: any = {};
  setCustomId(id: string) { this.data.custom_id = id; return this; }
  setLabel(label: string) { this.data.label = label; return this; }
  setStyle(style: number) { this.data.style = style; return this; }
}
class FakeRow {
  components: FakeButton[] = [];
  addComponents(buttons: FakeButton[]) { this.components.push(...buttons); return this; }
}

jest.unstable_mockModule('discord.js', () => ({
  Client: jest.fn(() => fakeClient),
  GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 128 },
  MessageFlags: { Ephemeral: 64 },
  ButtonStyle: { Secondary: 2 },
  ButtonBuilder: FakeButton,
  ActionRowBuilder: FakeRow,
}));

jest.unstable_mockModule('@discordjs/voice', () => ({
  joinVoiceChannel: jest.fn(),
  createAudioPlayer: jest.fn(),
  getVoiceConnection: jest.fn(),
  entersState: jest.fn(),
  AudioPlayerStatus: { Idle: 'idle' },
  VoiceConnectionStatus: { Ready: 'ready' },
}));

const { DiscordService } = await import('../../src/services/discord-service.js');

const view = {
  content: '**Song** — A',
  buttons: [{ customId: 'vote:up:T|Song|A', label: '👍 0' }, { customId: 'vote:down:T|Song|A', label: '👎 0' }],
};

function buttonInteraction(customId = 'vote:up:T|Song|A') {
  const interaction: any = {
    customId,
    user: { id: 'u1' },
    deferred: false,
    isButton: () => true,
    deferReply: jest.fn(async () => { interaction.deferred = true; }),
    editReply: jest.fn(async () => {}),
  };
  return interaction;
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
}

describe('DiscordService now-playing message', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    channel.send.mockImplementation(async () => ({ id: 'm1' }));
    channel.messages.edit.mockImplementation(async () => ({}));
  });

  it('posts once, then edits the same message', async () => {
    const discord = new DiscordService('token', 'voice-1');
    await discord.postOrEditNowPlaying(view);
    await discord.postOrEditNowPlaying({ ...view, content: '**Next** — B' });

    expect(fakeClient.channels.fetch).toHaveBeenCalledWith('voice-1');
    expect(channel.send).toHaveBeenCalledTimes(1);
    const sent = channel.send.mock.calls[0]![0] as any;
    expect(sent.content).toBe('**Song** — A');
    expect(sent.components[0].components.map((b: FakeButton) => b.data)).toEqual([
      { custom_id: 'vote:up:T|Song|A', label: '👍 0', style: 2 },
      { custom_id: 'vote:down:T|Song|A', label: '👎 0', style: 2 },
    ]);
    expect(channel.messages.edit).toHaveBeenCalledWith('m1', expect.objectContaining({ content: '**Next** — B' }));
  });

  it('posts a fresh message when the old one was deleted (Unknown Message)', async () => {
    const discord = new DiscordService('token', 'voice-1');
    await discord.postOrEditNowPlaying(view);
    channel.messages.edit.mockImplementationOnce(async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); });
    channel.send.mockImplementationOnce(async () => ({ id: 'm2' }));
    await discord.postOrEditNowPlaying(view);
    expect(channel.send).toHaveBeenCalledTimes(2);

    await discord.clearNowPlaying();
    expect(channel.messages.edit).toHaveBeenLastCalledWith('m2', expect.objectContaining({ content: 'Nothing playing', components: [] }));
  });

  it('keeps the message and throws on other edit errors (rate limit, network)', async () => {
    const discord = new DiscordService('token', 'voice-1');
    await discord.postOrEditNowPlaying(view);
    channel.messages.edit.mockImplementationOnce(async () => { throw Object.assign(new Error('You are being rate limited'), { code: 429 }); });
    await expect(discord.postOrEditNowPlaying(view)).rejects.toThrow('rate limited');
    expect(channel.send).toHaveBeenCalledTimes(1);

    await discord.postOrEditNowPlaying(view);
    expect(channel.messages.edit).toHaveBeenLastCalledWith('m1', expect.anything());
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('clearNowPlaying keeps the message on other errors and forgets it once deleted', async () => {
    const discord = new DiscordService('token', 'voice-1');
    await discord.postOrEditNowPlaying(view);
    channel.messages.edit.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
    await expect(discord.clearNowPlaying()).rejects.toThrow('socket hang up');
    channel.messages.edit.mockImplementationOnce(async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); });
    await discord.clearNowPlaying();
    expect(channel.messages.edit).toHaveBeenCalledTimes(2);

    // forgotten: the next song posts a fresh message
    await discord.postOrEditNowPlaying(view);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it('clearNowPlaying does nothing without a message', async () => {
    const discord = new DiscordService('token', 'voice-1');
    await discord.clearNowPlaying();
    expect(channel.messages.edit).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('defers a button press ephemerally, then replies with the handler text', async () => {
    const discord = new DiscordService('token', 'voice-1');
    discord.onButton = jest.fn(async () => 'Thumbs up saved');
    const interaction = buttonInteraction();
    handlers['interactionCreate']!(interaction);
    await flush();

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 64 });
    expect(discord.onButton).toHaveBeenCalledWith({ customId: 'vote:up:T|Song|A', userId: 'u1' });
    expect(interaction.editReply).toHaveBeenCalledWith('Thumbs up saved');
    const deferOrder = interaction.deferReply.mock.invocationCallOrder[0];
    const handlerOrder = (discord.onButton as jest.Mock).mock.invocationCallOrder[0];
    expect(deferOrder).toBeLessThan(handlerOrder!);
  });

  it('catches and logs handler errors', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const discord = new DiscordService('token', 'voice-1');
    discord.onButton = jest.fn(async () => { throw new Error('disk full'); });
    const interaction = buttonInteraction();
    handlers['interactionCreate']!(interaction);
    await flush();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(interaction.editReply).toHaveBeenCalledWith('Sorry, that vote was not saved');
    warn.mockRestore();
  });

  it('ignores interactions that are not button presses', async () => {
    const discord = new DiscordService('token', 'voice-1');
    discord.onButton = jest.fn(async () => 'x');
    handlers['interactionCreate']!({ isButton: () => false });
    await flush();
    expect(discord.onButton).not.toHaveBeenCalled();
  });
});

describe('audio debug log', () => {
  it("records the Discord player's state changes and errors", async () => {
    const { EventEmitter } = await import('events');
    const { createAudioPlayer } = await import('@discordjs/voice');
    const { audioDebug } = await import('../../src/services/audio-debug.js');
    const player = Object.assign(new EventEmitter(), { play: jest.fn() });
    (createAudioPlayer as jest.Mock).mockReturnValue(player);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    audioDebug.clear();

    const service = new DiscordService('token', 'channel');
    service.playNow({} as any);
    const resource = { metadata: { title: 'Tavern Song' }, playbackDuration: 61_000 };
    player.emit('stateChange', { status: 'buffering', resource }, { status: 'playing', resource });
    player.emit('stateChange', { status: 'playing', resource }, { status: 'idle' });
    player.emit('error', new Error('stream.push() after EOF'));

    const log = audioDebug.recent().join('\n');
    expect(log).toContain('[discord-player] buffering → playing ("Tavern Song", 61s played)');
    expect(log).toContain('[discord-player] playing → idle ("Tavern Song", 61s played)');
    expect(log).toContain('[discord-player] error: stream.push() after EOF');
    warn.mockRestore();
  });
});
