import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const { isVoiceEnabled, transcribe } = await import('../services/voiceService.js');

describe('local whisper.cpp voiceService', () => {
  let testDir: string;
  let binaryPath: string;
  let modelPath: string;

  function mockChild(stdoutText: string, exitCode = 0, stderrText = '') {
    const child = new EventEmitter() as any;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();

    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.write(stdoutText);
        child.stdout.end();
        child.stderr.end(stderrText);
        child.emit('close', exitCode, null);
      });
      return child;
    });
    return child;
  }

  function mockSuccessfulDownload(bytes = new ArrayBuffer(1024)) {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => String(bytes.byteLength) },
      arrayBuffer: () => Promise.resolve(bytes),
    } as unknown as Response);
  }

  beforeEach(async () => {
    mockFetch.mockReset();
    mocks.spawn.mockReset();
    testDir = await mkdtemp(join(tmpdir(), 'voice-service-test-'));
    binaryPath = join(testDir, 'whisper-cli');
    modelPath = join(testDir, 'ggml-tiny.bin');
    await writeFile(binaryPath, 'test executable placeholder');
    await writeFile(modelPath, 'test model placeholder');
    vi.stubEnv('WHISPER_CPP_PATH', binaryPath);
    vi.stubEnv('WHISPER_MODEL_PATH', modelPath);
    vi.stubEnv('WHISPER_THREADS', '2');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(testDir, { recursive: true, force: true });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  describe('isVoiceEnabled', () => {
    it('is enabled when the local executable and model are installed', () => {
      expect(isVoiceEnabled()).toBe(true);
    });

    it('is disabled if the local model is missing', async () => {
      await unlink(modelPath);
      expect(isVoiceEnabled()).toBe(false);
    });

    it('does not depend on an OpenAI API key', () => {
      expect(isVoiceEnabled()).toBe(true);
    });
  });

  describe('transcribe', () => {
    const attachmentUrl = 'https://cdn.discordapp.com/attachments/123/voice.ogg';

    it('downloads the Discord OGG and transcribes it with local Whisper', async () => {
      mockSuccessfulDownload();
      mockChild('Hello from local Whisper');

      const result = await transcribe(attachmentUrl, 1024);

      expect(result).toBe('Hello from local Whisper');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        attachmentUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(mocks.spawn).toHaveBeenCalledWith(
        binaryPath,
        expect.arrayContaining([
          '--model', modelPath,
          '--language', 'auto',
          '--no-timestamps',
          '--no-prints',
          '--threads', '2',
        ]),
        expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
      );
    });

    it('trims whitespace from the transcription', async () => {
      mockSuccessfulDownload();
      mockChild('  Hello world  \n');

      await expect(transcribe(attachmentUrl)).resolves.toBe('Hello world');
    });

    it('does not call an external speech API', async () => {
      mockSuccessfulDownload();
      mockChild('Only local inference');

      await transcribe(attachmentUrl);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(String(mockFetch.mock.calls[0][0])).toBe(attachmentUrl);
    });

    it('rejects attachments larger than 25MB before downloading', async () => {
      await expect(transcribe(attachmentUrl, 26 * 1024 * 1024)).rejects.toThrow('25MB');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('rejects a downloaded file that exceeds 25MB', async () => {
      const oversized = new ArrayBuffer(26 * 1024 * 1024);
      mockSuccessfulDownload(oversized);

      await expect(transcribe(attachmentUrl)).rejects.toThrow('25MB');
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('rejects URLs that are not Discord CDN attachments', async () => {
      await expect(transcribe('https://example.com/voice.ogg')).rejects.toThrow('Discord CDN');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an empty attachment', async () => {
      mockSuccessfulDownload(new ArrayBuffer(0));

      await expect(transcribe(attachmentUrl)).rejects.toThrow('empty');
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('reports a local Whisper process failure without calling an API', async () => {
      mockSuccessfulDownload();
      mockChild('', 1, 'model failed to load');

      await expect(transcribe(attachmentUrl)).rejects.toThrow(/model failed to load/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('rejects transcription when the local model is unavailable', async () => {
      await unlink(modelPath);

      await expect(transcribe(attachmentUrl)).rejects.toThrow('Local Whisper is unavailable');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('handles a failed Discord CDN download', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 } as unknown as Response);

      await expect(transcribe(attachmentUrl)).rejects.toThrow('HTTP 404');
    });
  });
});
