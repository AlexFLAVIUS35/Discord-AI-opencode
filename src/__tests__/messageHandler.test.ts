import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../services/dataStore.js');
vi.mock('../services/executionService.js');
vi.mock('../services/queueManager.js');
vi.mock('../services/configStore.js');
vi.mock('../services/voiceService.js');
vi.mock('../services/activationService.js');
vi.mock('../services/sessionManager.js');
vi.mock('../services/discordContextService.js');
vi.mock('../utils/requestGuard.js');
vi.mock('../utils/aiEnumerationGuard.js');

import { handleMessageCreate } from '../handlers/messageHandler.js';
import * as dataStore from '../services/dataStore.js';
import * as executionService from '../services/executionService.js';
import * as queueManager from '../services/queueManager.js';
import * as configStore from '../services/configStore.js';
import * as voiceService from '../services/voiceService.js';
import * as activation from '../services/activationService.js';
import * as sessionManager from '../services/sessionManager.js';
import { MessageFlags } from 'discord.js';

function createMockMessage(overrides: Record<string, unknown> = {}) {
  const reactFn = vi.fn().mockResolvedValue(undefined);
  const replyFn = vi.fn().mockResolvedValue(undefined);
  const removeFn = vi.fn().mockResolvedValue(undefined);

  return {
    id: 'msg-1',
    author: { bot: false, id: 'user-1', globalName: 'User', username: 'user' },
    system: false,
    content: '',
    member: { displayName: 'User' },
    channel: {
      isThread: () => true,
      id: 'thread-1',
      parentId: 'channel-1',
      messages: { fetch: vi.fn().mockResolvedValue([]) },
    },
    flags: {
      has: vi.fn().mockReturnValue(false),
    },
    attachments: {
      first: vi.fn().mockReturnValue(undefined),
      values: vi.fn(() => [][Symbol.iterator]()),
    },
    react: reactFn,
    reply: replyFn,
    reactions: {
      cache: {
        get: vi.fn().mockReturnValue({
          users: { remove: removeFn },
        }),
      },
    },
    client: { user: { id: 'bot-user-id' } },
    ...overrides,
  } as any;
}

async function advanceActiveSilence() {
  await vi.advanceTimersByTimeAsync(3_000);
}

describe('messageHandler - voice messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(dataStore.isPassthroughEnabled).mockReturnValue(true);
    vi.mocked(configStore.isAuthorized).mockReturnValue(true);
    vi.mocked(queueManager.isBusy).mockReturnValue(false);
    vi.mocked(voiceService.isVoiceEnabled).mockReturnValue(true);
    vi.mocked(activation.isActive).mockReturnValue(true);
    vi.mocked(sessionManager.isExecutionActive).mockReturnValue(false);
    vi.mocked(sessionManager.resolveLinkedGifAttachments).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('voice message detection', () => {
    it('should detect and transcribe a voice message successfully', async () => {
      const msg = createMockMessage();
      msg.flags.has.mockImplementation((flag: number) => flag === MessageFlags.IsVoiceMessage);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 1024 });
      vi.mocked(voiceService.transcribe).mockResolvedValue('Hello from voice');

      await handleMessageCreate(msg);

      expect(voiceService.transcribe).toHaveBeenCalledWith('https://cdn.discord/voice.ogg', 1024);
      expect(msg.react).toHaveBeenCalledWith('🎙️');
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('Hello from voice'),
        'channel-1',
        'user-1',
        undefined,
        [],
      );
    });

    it('should ignore voice messages when voice is not enabled', async () => {
      vi.mocked(voiceService.isVoiceEnabled).mockReturnValue(false);
      const msg = createMockMessage();
      msg.flags.has.mockReturnValue(true);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 1024 });

      await handleMessageCreate(msg);

      expect(voiceService.transcribe).not.toHaveBeenCalled();
      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });

    it('should ignore non-voice messages with empty content', async () => {
      const msg = createMockMessage();
      msg.flags.has.mockReturnValue(false);

      await handleMessageCreate(msg);

      expect(voiceService.transcribe).not.toHaveBeenCalled();
      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });
  });

  describe('voice message queuing when busy', () => {
    it('should queue voice attachment metadata when thread is busy', async () => {
      vi.mocked(queueManager.isBusy).mockReturnValue(true);
      const msg = createMockMessage();
      msg.flags.has.mockImplementation((flag: number) => flag === MessageFlags.IsVoiceMessage);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 2048 });

      await handleMessageCreate(msg);

      expect(voiceService.transcribe).not.toHaveBeenCalled();
      expect(dataStore.addToQueue).toHaveBeenCalledWith('thread-1', {
        prompt: '',
        userId: 'user-1',
        timestamp: expect.any(Number),
        voiceAttachmentUrl: 'https://cdn.discord/voice.ogg',
        voiceAttachmentSize: 2048,
      });
      expect(msg.react).toHaveBeenCalledWith('📥');
    });

    it('should queue text messages normally when busy', async () => {
      vi.mocked(queueManager.isBusy).mockReturnValue(true);
      const msg = createMockMessage({ content: 'text prompt' });

      await handleMessageCreate(msg);

      expect(dataStore.addToQueue).toHaveBeenCalledWith('thread-1', {
        prompt: 'text prompt',
        userId: 'user-1',
        timestamp: expect.any(Number),
        media: [],
      });
      expect(msg.react).toHaveBeenCalledWith('📥');
    });
  });

  describe('transcription error handling', () => {
    function setupVoiceMessage() {
      const msg = createMockMessage();
      msg.flags.has.mockImplementation((flag: number) => flag === MessageFlags.IsVoiceMessage);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 1024 });
      return msg;
    }

    it('should show the local Whisper unavailable message and react with ❌', async () => {
      const msg = setupVoiceMessage();
      vi.mocked(voiceService.transcribe).mockRejectedValue(
        new Error('Local Whisper is unavailable: the executable or model is missing.'),
      );
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await handleMessageCreate(msg);

      expect(msg.react).toHaveBeenCalledWith('❌');
      expect(msg.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('Local Whisper transcription failed'),
      });
      expect(executionService.runPrompt).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('should show the local Whisper process failure message and react with ❌', async () => {
      const msg = setupVoiceMessage();
      vi.mocked(voiceService.transcribe).mockRejectedValue(
        new Error('Local Whisper exited with code 1: model failed to load'),
      );
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await handleMessageCreate(msg);

      expect(msg.react).toHaveBeenCalledWith('❌');
      expect(msg.reply).toHaveBeenCalledWith({
        content: expect.stringContaining('Local Whisper transcription failed'),
      });
      expect(executionService.runPrompt).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('should handle empty transcription result', async () => {
      const msg = setupVoiceMessage();
      vi.mocked(voiceService.transcribe).mockResolvedValue('   ');

      await handleMessageCreate(msg);

      expect(msg.react).toHaveBeenCalledWith('❌');
      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });
  });

  describe('reaction resilience', () => {
    it('should not block STT when react fails', async () => {
      const msg = createMockMessage();
      msg.flags.has.mockImplementation((flag: number) => flag === MessageFlags.IsVoiceMessage);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 1024 });
      msg.react.mockRejectedValue(new Error('Missing Permissions'));
      vi.mocked(voiceService.transcribe).mockResolvedValue('Voice text');
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await handleMessageCreate(msg);

      expect(voiceService.transcribe).toHaveBeenCalled();
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('Voice text'),
        'channel-1',
        'user-1',
        undefined,
        [],
      );
      consoleSpy.mockRestore();
    });

    it('should not block STT when remove reaction fails', async () => {
      const removeFn = vi.fn().mockRejectedValue(new Error('Unknown Message'));
      const msg = createMockMessage();
      msg.flags.has.mockImplementation((flag: number) => flag === MessageFlags.IsVoiceMessage);
      msg.attachments.first.mockReturnValue({ url: 'https://cdn.discord/voice.ogg', size: 1024 });
      msg.reactions.cache.get.mockReturnValue({ users: { remove: removeFn } });
      vi.mocked(voiceService.transcribe).mockResolvedValue('Voice text');
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await handleMessageCreate(msg);

      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('Voice text'),
        'channel-1',
        'user-1',
        undefined,
        [],
      );
      consoleSpy.mockRestore();
    });
  });

  describe('non-voice message passthrough', () => {
    it('should process text messages normally after silence delay', async () => {
      const msg = createMockMessage({ content: 'regular text prompt' });

      await handleMessageCreate(msg);
      await advanceActiveSilence();

      expect(voiceService.transcribe).not.toHaveBeenCalled();
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('regular text prompt'),
        'channel-1',
        'user-1',
        undefined,
        [],
      );
    });

    it('should skip bot messages', async () => {
      const msg = createMockMessage({ author: { bot: true, id: 'bot-1' }, content: 'bot message' });

      await handleMessageCreate(msg);
      await advanceActiveSilence();

      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });

    it('should skip unauthorized users', async () => {
      vi.mocked(configStore.isAuthorized).mockReturnValue(false);
      const msg = createMockMessage({ content: 'unauthorized' });

      await handleMessageCreate(msg);
      await advanceActiveSilence();

      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });

    it('should process non-thread channels as a single conversation', async () => {
      const msg = createMockMessage({ content: 'text' });
      msg.channel.isThread = () => false;

      await handleMessageCreate(msg);
      await advanceActiveSilence();

      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('text'),
        'thread-1',
        'user-1',
        undefined,
        [],
      );
    });

    it('should process messages when passthrough is not enabled', async () => {
      vi.mocked(dataStore.isPassthroughEnabled).mockReturnValue(false);
      const msg = createMockMessage({ content: 'text' });

      await handleMessageCreate(msg);
      await advanceActiveSilence();

      expect(executionService.runPrompt).toHaveBeenCalledWith(
        msg.channel,
        'thread-1',
        expect.stringContaining('text'),
        'channel-1',
        'user-1',
        undefined,
        [],
      );
    });
  });
});
