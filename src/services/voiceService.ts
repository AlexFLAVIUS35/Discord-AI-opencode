import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_FILE_SIZE = 25 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const WHISPER_TIMEOUT_MS = 180_000;
const MAX_STDOUT_CHARS = 1_000_000;
const MAX_STDERR_CHARS = 8_000;
const ALLOWED_AUDIO_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

function getWhisperBinary(): string {
  return process.env.WHISPER_CPP_PATH?.trim() || '/usr/local/bin/whisper-cli';
}

function getWhisperModel(): string {
  return process.env.WHISPER_MODEL_PATH?.trim() || '/opt/whisper/models/ggml-tiny.bin';
}

function getWhisperThreads(): string {
  const configured = Number.parseInt(process.env.WHISPER_THREADS ?? '2', 10);
  return String(Number.isFinite(configured) ? Math.max(1, Math.min(4, configured)) : 2);
}

export function isVoiceEnabled(): boolean {
  return existsSync(getWhisperBinary()) && existsSync(getWhisperModel());
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function runWhisper(audioPath: string): Promise<string> {
  const args = [
    '--model', getWhisperModel(),
    '--file', audioPath,
    '--language', 'auto',
    '--no-timestamps',
    '--no-prints',
    '--suppress-nst',
    '--no-fallback',
    '--threads', getWhisperThreads(),
  ];

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(getWhisperBinary(), args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new Error('Could not start the local Whisper transcription process: ' + (error instanceof Error ? error.message : String(error))));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout;

    const finish = (error?: Error, result?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result ?? '');
    };

    child.stdout?.on('data', chunk => {
      stdout = (stdout + chunk.toString()).slice(-MAX_STDOUT_CHARS);
    });
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
    });
    child.once('error', error => {
      finish(new Error('Could not start local Whisper: ' + error.message));
    });
    child.once('close', (code, signal) => {
      if (code !== 0) {
        const detail = stderr.trim();
        finish(new Error(
          'Local Whisper exited with ' + (signal ? 'signal ' + signal : 'code ' + code) +
          (detail ? ': ' + detail : ''),
        ));
        return;
      }
      finish(undefined, stdout.trim());
    });

    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Local Whisper transcription timed out.'));
    }, WHISPER_TIMEOUT_MS);
  });
}

// Keep only one model process active in this container. Five Discord bot clients
// share this process, and concurrent whisper.cpp workers would multiply RAM use.
let inferenceQueue: Promise<void> = Promise.resolve();

function runWhisperSerially(audioPath: string): Promise<string> {
  const result = inferenceQueue.then(() => runWhisper(audioPath));
  inferenceQueue = result.then(() => undefined, () => undefined);
  return result;
}

export async function transcribe(attachmentUrl: string, fileSize?: number): Promise<string> {
  if (!isVoiceEnabled()) {
    throw new Error('Local Whisper is unavailable: the whisper.cpp executable or model is missing from this deployment.');
  }

  if (typeof fileSize === 'number' && fileSize > MAX_FILE_SIZE) {
    throw new Error('File size exceeds the 25MB limit.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(attachmentUrl);
  } catch {
    throw new Error('Invalid Discord voice attachment URL.');
  }
  if (parsedUrl.protocol !== 'https:' || !ALLOWED_AUDIO_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    throw new Error('Voice transcription only accepts Discord CDN audio attachments.');
  }

  const audioResponse = await fetchWithTimeout(attachmentUrl, DOWNLOAD_TIMEOUT_MS);
  if (!audioResponse.ok) {
    throw new Error('Failed to download the Discord voice attachment: HTTP ' + audioResponse.status);
  }

  const contentLength = Number(audioResponse.headers.get('content-length') ?? 0);
  if (contentLength > MAX_FILE_SIZE) {
    throw new Error('File size exceeds the 25MB limit.');
  }

  const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
  if (!audioBuffer.byteLength) {
    throw new Error('The Discord voice attachment was empty.');
  }
  if (audioBuffer.byteLength > MAX_FILE_SIZE) {
    throw new Error('File size exceeds the 25MB limit.');
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'huebot-whisper-'));
  const audioPath = join(tempDir, 'voice.ogg');
  try {
    await writeFile(audioPath, audioBuffer);
    const transcription = await runWhisperSerially(audioPath);
    return transcription.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
