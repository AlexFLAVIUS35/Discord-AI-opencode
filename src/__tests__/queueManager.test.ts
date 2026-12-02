import { describe, it, expect, vi, beforeEach } from 'vitest';
import { processNextInQueue, isBusy } from '../services/queueManager.js';
import * as dataStore from '../services/dataStore.js';
import * as executionService from '../services/executionService.js';
import * as sessionManager from '../services/sessionManager.js';

vi.mock('../services/dataStore.js');
vi.mock('../services/executionService.js');
vi.mock('../services/sessionManager.js');
vi.mock('../services/voiceService.js');

import * as voiceService from '../services/voiceService.js';

const defaultSettings = {
  paused: false,
  continueOnFailure: false,
  freshContext: false,
};

describe('queueManager', () => {
  const threadId = 'thread-1';
  const parentId = 'channel-1';
  const mockChannel = {
    send: vi.fn().mockResolvedValue({}),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(dataStore.getQueueSettings).mockReturnValue({ ...defaultSettings });
    vi.mocked(dataStore.getQueue).mockReturnValue([]);
    vi.mocked(dataStore.clearQueue).mockImplementation(() => {});
  });

  describe('isBusy', () => {
    it('should return true if sseClient is connected', () => {
      vi.mocked(sessionManager.getSseClient).mockReturnValue({
        isConnected: () => true,
      } as any);
      expect(isBusy(threadId)).toBe(true);
    });

    it('should return false if sseClient is not connected', () => {
      vi.mocked(sessionManager.getSseClient).mockReturnValue({
        isConnected: () => false,
      } as any);
      expect(isBusy(threadId)).toBe(false);
    });

    it('should return false if sseClient is missing', () => {
      vi.mocked(sessionManager.getSseClient).mockReturnValue(undefined);
      expect(isBusy(threadId)).toBe(false);
    });
  });

  describe('processNextInQueue', () => {
    it('should do nothing if queue is paused', async () => {
      vi.mocked(dataStore.getQueueSettings).mockReturnValue({
        paused: true,
        continueOnFailure: false,
        freshContext: true,
      });

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(dataStore.popFromQueue).not.toHaveBeenCalled();
    });

    it('should pop and run coalesced prompt if not paused', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: 'test prompt',
        userId: 'user-1',
        timestamp: Date.now(),
      });

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(dataStore.popFromQueue).toHaveBeenCalledWith(threadId);
      expect(dataStore.clearQueue).toHaveBeenCalledWith(threadId);
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        mockChannel,
        threadId,
        expect.stringContaining('[user-1] test prompt'),
        parentId,
        'user-1',
        undefined,
        [],
      );
    });

    it('should do nothing if queue is empty', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue(undefined);

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(executionService.runPrompt).not.toHaveBeenCalled();
    });

    it('should coalesce multiple queued prompts into one runPrompt', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: 'first',
        userId: 'user-1',
        timestamp: Date.now(),
      });
      vi.mocked(dataStore.getQueue).mockReturnValue([
        { prompt: 'second', userId: 'user-2', timestamp: Date.now() },
      ]);

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(executionService.runPrompt).toHaveBeenCalledTimes(1);
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        mockChannel,
        threadId,
        expect.stringContaining('[user-1] first'),
        parentId,
        'user-1',
        undefined,
        [],
      );
      const promptArg = vi.mocked(executionService.runPrompt).mock.calls[0][2] as string;
      expect(promptArg).toContain('[user-2] second');
    });

    it('should transcribe queued voice message and run prompt', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: '',
        userId: 'user-1',
        timestamp: Date.now(),
        voiceAttachmentUrl: 'https://cdn.discord/voice.ogg',
        voiceAttachmentSize: 2048,
      });
      vi.mocked(voiceService.transcribe).mockResolvedValue('Queued voice text');

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(voiceService.transcribe).toHaveBeenCalledWith(
        'https://cdn.discord/voice.ogg',
        2048,
      );
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        mockChannel,
        threadId,
        expect.stringContaining('[user-1] Queued voice text'),
        parentId,
        'user-1',
        undefined,
        [],
      );
    });

    it('should skip failed voice transcription without calling runPrompt when only item', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: '',
        userId: 'user-1',
        timestamp: Date.now(),
        voiceAttachmentUrl: 'https://cdn.discord/voice.ogg',
        voiceAttachmentSize: 1024,
      });
      vi.mocked(voiceService.transcribe).mockRejectedValue(new Error('Whisper API error'));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(executionService.runPrompt).not.toHaveBeenCalled();
      expect(dataStore.popFromQueue).toHaveBeenCalledTimes(1);
      consoleSpy.mockRestore();
    });

    it('should skip empty voice transcription without calling runPrompt when only item', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: '',
        userId: 'user-1',
        timestamp: Date.now(),
        voiceAttachmentUrl: 'https://cdn.discord/voice.ogg',
        voiceAttachmentSize: 1024,
      });
      vi.mocked(voiceService.transcribe).mockResolvedValue('   ');
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(executionService.runPrompt).not.toHaveBeenCalled();
      expect(dataStore.popFromQueue).toHaveBeenCalledTimes(1);
      consoleSpy.mockRestore();
    });

    it('should drop failed voice item and still run remaining text items', async () => {
      vi.mocked(dataStore.popFromQueue).mockReturnValue({
        prompt: '',
        userId: 'user-1',
        timestamp: Date.now(),
        voiceAttachmentUrl: 'https://cdn.discord/voice.ogg',
        voiceAttachmentSize: 1024,
      });
      vi.mocked(dataStore.getQueue).mockReturnValue([
        { prompt: 'after voice', userId: 'user-2', timestamp: Date.now() },
      ]);
      vi.mocked(voiceService.transcribe).mockRejectedValue(new Error('Whisper API error'));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await processNextInQueue(mockChannel as any, threadId, parentId);

      expect(dataStore.popFromQueue).toHaveBeenCalledTimes(1);
      expect(executionService.runPrompt).toHaveBeenCalledWith(
        mockChannel,
        threadId,
        expect.stringContaining('[user-2] after voice'),
        parentId,
        'user-2',
        undefined,
        [],
      );
      consoleSpy.mockRestore();
    });
  });
});
