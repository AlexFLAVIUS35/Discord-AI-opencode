import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readState, writeState } from './persistence/index.js';

interface StorageState {
  enabled: boolean;
  path?: string;
}

type StorageMap = Record<string, StorageState>;

const CHAT_ROOT = join(tmpdir(), 'discord-opencode-chat');

function load(): StorageMap {
  return readState<StorageMap>('storage', {});
}

function save(data: StorageMap): void {
  writeState('storage', data);
}

export function getDefaultPath(): string {
  const configured = process.env.OPENCODE_STORAGE_PATH?.trim();
  if (!configured) throw new Error('OPENCODE_STORAGE_PATH is not configured. Set it before using /storage activate.');
  return resolve(configured);
}

export function activate(threadId: string, path?: string): string {
  const target = resolve(path?.trim() || getDefaultPath());
  if (!existsSync(target)) mkdirSync(target, { recursive: true });
  const data = load();
  data[threadId] = { enabled: true, path: target };
  save(data);
  return target;
}

export function deactivate(threadId: string): void {
  const data = load();
  delete data[threadId];
  save(data);
}

export function isEnabled(threadId: string): boolean {
  return load()[threadId]?.enabled === true;
}

export function getPath(threadId: string): string | undefined {
  const state = load()[threadId];
  return state?.enabled ? state.path : undefined;
}

export function getStatus(threadId: string): StorageState {
  return load()[threadId] ?? { enabled: false };
}

export function getChatWorkspace(_threadId: string): string {
  // All no-storage chats share one isolated, permission-denied workspace.
  // This lets serveManager reuse the same OpenCode server across channels/threads.
  if (!existsSync(CHAT_ROOT)) mkdirSync(CHAT_ROOT, { recursive: true });
  return CHAT_ROOT;
}

export function getWorkspace(threadId: string): string {
  return getPath(threadId) ?? getChatWorkspace(threadId);
}
