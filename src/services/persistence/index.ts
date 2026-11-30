import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { FileBackend } from './fileBackend.js';
import { MongoBackend } from './mongoBackend.js';
import { STATE_KEYS, type ConfigMeta, type StateBackend, type StateKey } from './types.js';

export type { ConfigMeta, StateBackend, StateKey } from './types.js';
export { STATE_KEYS } from './types.js';
export { FileBackend } from './fileBackend.js';
export { MongoBackend } from './mongoBackend.js';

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

let backend: StateBackend | undefined;
let initialized = false;
let initPromise: Promise<void> | undefined;
const cache = new Map<StateKey, unknown>();
const dirty = new Set<StateKey>();
const inFlight = new Map<StateKey, Promise<void>>();
let lastWriteError: Error | undefined;

function defaultValueFor(key: StateKey): unknown {
  switch (key) {
    case 'data':
      return { projects: [], bindings: [] };
    case 'modelSelections':
    case 'activation':
    case 'guildPersonalities':
    case 'storage':
      return {};
    case 'modelCatalog':
      return [];
    case 'configMeta':
      return { allowedUserIds: [] } satisfies ConfigMeta;
    default:
      return undefined;
  }
}

function coerceLoaded(key: StateKey, raw: unknown): unknown {
  if (raw === undefined || raw === null) return defaultValueFor(key);
  switch (key) {
    case 'data':
    case 'modelSelections':
    case 'activation':
    case 'guildPersonalities':
    case 'storage':
    case 'configMeta':
      return typeof raw === 'object' && !Array.isArray(raw) ? raw : defaultValueFor(key);
    case 'modelCatalog':
      return Array.isArray(raw) ? raw : defaultValueFor(key);
    default:
      return raw;
  }
}

function readConfigMetaSync(): ConfigMeta | undefined {
  const path = join(CONFIG_DIR, FILE_BY_KEY.configMeta);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const meta: ConfigMeta = {};
    if (parsed.ports && typeof parsed.ports === 'object') {
      const ports = parsed.ports as { min?: unknown; max?: unknown };
      if (typeof ports.min === 'number' && typeof ports.max === 'number') {
        meta.ports = { min: ports.min, max: ports.max };
      }
    }
    if (Array.isArray(parsed.allowedUserIds)) {
      meta.allowedUserIds = parsed.allowedUserIds.filter((v): v is string => typeof v === 'string');
    }
    return meta.ports || meta.allowedUserIds ? meta : undefined;
  } catch {
    return undefined;
  }
}

function readJsonSync(key: StateKey): unknown {
  if (key === 'configMeta') return readConfigMetaSync();
  const path = join(CONFIG_DIR, FILE_BY_KEY[key]);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return undefined;
  }
}

async function runSaveLoop(key: StateKey): Promise<void> {
  while (dirty.has(key)) {
    dirty.delete(key);
    const value = cache.get(key);
    try {
      await backend!.save(key, value);
      lastWriteError = undefined;
    } catch (error) {
      dirty.add(key);
      lastWriteError = error instanceof Error ? error : new Error(String(error));
      console.error(`[persistence] Failed to save "${key}":`, lastWriteError.message);
      throw lastWriteError;
    }
  }
}

function scheduleSave(key: StateKey): void {
  dirty.add(key);
  if (inFlight.has(key)) return;
  const promise = runSaveLoop(key)
    .catch(() => {
      // error retained in lastWriteError
    })
    .finally(() => {
      inFlight.delete(key);
      if (dirty.has(key)) scheduleSave(key);
    });
  inFlight.set(key, promise);
}

async function hydrateFromFile(fileBackend: FileBackend): Promise<void> {
  for (const key of STATE_KEYS) {
    try {
      const raw = await fileBackend.load(key);
      if (raw !== undefined) cache.set(key, coerceLoaded(key, raw));
    } catch {
      // keep default on read failure
    }
  }
}

async function overlayRemote(): Promise<void> {
  const remote = backend!;
  for (const key of STATE_KEYS) {
    let value: unknown;
    try {
      value = await remote.load(key);
    } catch (error) {
      console.error(
        `[persistence] Failed to load "${key}" from MongoDB, keeping local value:`,
        error instanceof Error ? error.message : error,
      );
      if (cache.has(key)) scheduleSave(key);
      continue;
    }
    if (value !== undefined && value !== null) {
      cache.set(key, coerceLoaded(key, value));
    } else if (cache.has(key)) {
      scheduleSave(key);
    }
  }
}

async function doInit(options?: { backend?: StateBackend; fileBackend?: FileBackend }): Promise<void> {
  const fileBackend = options?.fileBackend ?? new FileBackend();
  if (options?.backend) {
    backend = options.backend;
    if (backend.name === 'mongo') {
      await hydrateFromFile(fileBackend);
      await overlayRemote();
    } else {
      await hydrateFromFile(backend as FileBackend);
    }
    initialized = true;
    return;
  }

  const uri = process.env.MONGODB_URI?.trim() || process.env.MONGO_URL?.trim();
  if (uri) {
    const mongo = new MongoBackend(uri);
    await mongo.init();
    backend = mongo;
    await hydrateFromFile(fileBackend);
    await overlayRemote();
  } else {
    backend = fileBackend;
    await hydrateFromFile(fileBackend);
  }
  initialized = true;
}

/**
 * Initialize the persistence layer.
 * - With MONGODB_URI / MONGO_URL: MongoDB backend, hydrating from local files first.
 * - Without: local JSON file backend (same paths as before).
 */
export async function initPersistence(options?: { backend?: StateBackend; fileBackend?: FileBackend }): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;

  initPromise = doInit(options).catch((error) => {
    initPromise = undefined;
    initialized = false;
    backend = undefined;
    cache.clear();
    dirty.clear();
    inFlight.clear();
    throw error;
  });

  await initPromise;
}

/**
 * Ensure a usable backend exists for sync store APIs.
 * - Already initialized → no-op
 * - No MONGODB_URI → sync-initialize the file backend from disk
 * - MONGODB_URI set but not initialized → throws (must await initPersistence first)
 */
export function ensurePersistence(): void {
  if (initialized) return;
  const uri = process.env.MONGODB_URI?.trim() || process.env.MONGO_URL?.trim();
  if (uri) {
    throw new Error(
      'Persistence is not initialized. Await initPersistence() before reading or writing state when MONGODB_URI is set.',
    );
  }
  backend = new FileBackend();
  for (const key of STATE_KEYS) {
    try {
      const raw = readJsonSync(key);
      if (raw !== undefined) cache.set(key, coerceLoaded(key, raw));
    } catch {
      // keep default
    }
  }
  initialized = true;
}

export function isPersistenceInitialized(): boolean {
  return initialized;
}

export function getPersistenceBackendName(): 'file' | 'mongo' | undefined {
  return backend?.name;
}

export function readState<T>(key: StateKey, fallback: T): T {
  ensurePersistence();
  if (!cache.has(key)) return fallback;
  return cache.get(key) as T;
}

export function writeState(key: StateKey, value: unknown): void {
  ensurePersistence();
  cache.set(key, value);
  scheduleSave(key);
}

export function mutateState<T>(key: StateKey, fallback: T, mutate: (current: T) => T): T {
  const current = readState(key, fallback);
  const next = mutate(structuredClone(current) as T);
  writeState(key, next);
  return next;
}

export async function flushPersistence(): Promise<void> {
  if (!initialized) return;
  const pending = [...inFlight.values()];
  if (pending.length > 0) {
    await Promise.all(pending.map((p) => p.catch(() => undefined)));
  }
  for (let pass = 0; pass < 10 && dirty.size > 0; pass++) {
    const keys = [...dirty];
    await Promise.all(
      keys.map((key) =>
        runSaveLoop(key).catch((error) => {
          lastWriteError = error instanceof Error ? error : new Error(String(error));
        }),
      ),
    );
  }
  if (lastWriteError) {
    const error = lastWriteError;
    lastWriteError = undefined;
    throw error;
  }
}

export async function closePersistence(): Promise<void> {
  try {
    await flushPersistence();
  } finally {
    if (backend) await backend.close();
    backend = undefined;
    initialized = false;
    initPromise = undefined;
    cache.clear();
    dirty.clear();
    inFlight.clear();
    lastWriteError = undefined;
  }
}

export function hasPendingWrites(): boolean {
  return dirty.size > 0 || inFlight.size > 0;
}

/** Test helper: drop all in-memory state without touching the backend. */
export function resetPersistenceForTests(): void {
  backend = undefined;
  initialized = false;
  initPromise = undefined;
  cache.clear();
  dirty.clear();
  inFlight.clear();
  lastWriteError = undefined;
}
