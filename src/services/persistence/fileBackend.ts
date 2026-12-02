import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConfigMeta, StateBackend, StateKey } from './types.js';

const CONFIG_DIR = join(homedir(), '.remote-opencode');

const FILE_BY_KEY: Record<StateKey, string> = {
  data: 'data.json',
  modelSelections: 'model-selections.json',
  modelCatalog: 'model-catalog.json',
  activation: 'activation.json',
  guildPersonalities: 'guild-personalities.json',
  storage: 'storage.json',
  configMeta: 'config.json',
};

function ensureConfigDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(path: string, value: unknown, mode?: number): void {
  ensureConfigDir();
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(value, null, 2);
  writeFileSync(tmp, payload, mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8');
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

export class FileBackend implements StateBackend {
  readonly name = 'file' as const;
  private readonly dir: string;

  constructor(dir: string = CONFIG_DIR) {
    this.dir = dir;
  }

  private pathFor(key: StateKey): string {
    return join(this.dir, FILE_BY_KEY[key]);
  }

  async load(key: StateKey): Promise<unknown> {
    if (key === 'configMeta') {
      const raw = readJsonFile(this.pathFor('configMeta'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const config = raw as Record<string, unknown>;
      const meta: ConfigMeta = {};
      if (config.ports && typeof config.ports === 'object') {
        const ports = config.ports as { min?: unknown; max?: unknown };
        if (typeof ports.min === 'number' && typeof ports.max === 'number') {
          meta.ports = { min: ports.min, max: ports.max };
        }
      }
      if (Array.isArray(config.allowedUserIds)) {
        meta.allowedUserIds = config.allowedUserIds.filter(
          (id): id is string => typeof id === 'string',
        );
      }
      if (meta.ports === undefined && meta.allowedUserIds === undefined) return undefined;
      return meta;
    }

    const raw = readJsonFile(this.pathFor(key));
    return raw === undefined ? undefined : raw;
  }

  async save(key: StateKey, value: unknown): Promise<void> {
    if (key === 'configMeta') {
      const path = this.pathFor('configMeta');
      const existingRaw = readJsonFile(path);
      const existing =
        existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw)
          ? { ...(existingRaw as Record<string, unknown>) }
          : {};
      const meta = (value ?? {}) as ConfigMeta;
      if (meta.ports === undefined) delete existing.ports;
      else existing.ports = meta.ports;
      if (meta.allowedUserIds === undefined) delete existing.allowedUserIds;
      else existing.allowedUserIds = meta.allowedUserIds;
      writeJsonAtomic(path, existing, 0o600);
      return;
    }

    writeJsonAtomic(this.pathFor(key), value);
  }

  async close(): Promise<void> {
    // nothing to release
  }
}
