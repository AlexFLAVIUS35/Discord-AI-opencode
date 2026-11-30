import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initPersistence,
  ensurePersistence,
  flushPersistence,
  closePersistence,
  readState,
  writeState,
  mutateState,
  resetPersistenceForTests,
  getPersistenceBackendName,
  hasPendingWrites,
  FileBackend,
  type StateBackend,
  type StateKey,
} from '../services/persistence/index.js';

describe('persistence', () => {
  let dir: string;
  const originalMongo = process.env.MONGODB_URI;
  const originalMongoUrl = process.env.MONGO_URL;

  beforeEach(() => {
    resetPersistenceForTests();
    dir = mkdtempSync(join(tmpdir(), 'persistence-test-'));
    delete process.env.MONGODB_URI;
    delete process.env.MONGO_URL;
  });

  afterEach(async () => {
    try {
      await closePersistence();
    } catch {
      // ignore
    }
    resetPersistenceForTests();
    if (originalMongo === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongo;
    if (originalMongoUrl === undefined) delete process.env.MONGO_URL;
    else process.env.MONGO_URL = originalMongoUrl;
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the file backend when MONGODB_URI is unset', async () => {
    await initPersistence();
    expect(getPersistenceBackendName()).toBe('file');
  });

  it('reads and writes state through the file backend', async () => {
    await initPersistence({ backend: new FileBackend(dir) });
    expect(getPersistenceBackendName()).toBe('file');

    writeState('modelSelections', { 'thread-1': 'gpt-4o' });
    await flushPersistence();

    const onDisk = JSON.parse(readFileSync(join(dir, 'model-selections.json'), 'utf-8'));
    expect(onDisk).toEqual({ 'thread-1': 'gpt-4o' });
    expect(readState('modelSelections', {})).toEqual({ 'thread-1': 'gpt-4o' });
  });

  it('mutates state and tracks dirty writes', async () => {
    await initPersistence({ backend: new FileBackend(dir) });
    mutateState<{ n: number }>('activation', { n: 0 }, (cur) => ({ n: cur.n + 1 }));
    expect(hasPendingWrites()).toBe(true);
    await flushPersistence();
    expect(hasPendingWrites()).toBe(false);
    expect(readState<{ n: number }>('activation', { n: 0 })).toEqual({ n: 1 });
  });

  it('merges configMeta into config.json without wiping secrets', async () => {
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ discordToken: 'secret-token', ports: { min: 1, max: 2 } }),
      { mode: 0o600 },
    );
    await initPersistence({ backend: new FileBackend(dir) });

    writeState('configMeta', { ports: { min: 10, max: 20 }, allowedUserIds: ['u1'] });
    await flushPersistence();

    const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'));
    expect(config.discordToken).toBe('secret-token');
    expect(config.ports).toEqual({ min: 10, max: 20 });
    expect(config.allowedUserIds).toEqual(['u1']);
  });

  it('hydrates from local files when initializing', async () => {
    writeFileSync(join(dir, 'model-catalog.json'), JSON.stringify([{ id: 'm1' }]));
    writeFileSync(join(dir, 'data.json'), JSON.stringify({ projects: [{ path: '/p' }], bindings: [] }));

    await initPersistence({ backend: new FileBackend(dir) });

    expect(readState('modelCatalog', [])).toEqual([{ id: 'm1' }]);
    expect(readState<{ projects: unknown[]; bindings: unknown[] }>('data', { projects: [], bindings: [] }).projects).toHaveLength(1);
  });

  it('throws from ensurePersistence when MONGODB_URI is set but not initialized', () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    expect(() => ensurePersistence()).toThrow(/not initialized/i);
  });

  it('ensurePersistence sync-initializes the file backend without MONGODB_URI', () => {
    ensurePersistence();
    expect(getPersistenceBackendName()).toBe('file');
    expect(isSafeDefault()).toBe(true);
  });

  it('overlays remote values over local when both exist', async () => {
    writeFileSync(join(dir, 'model-selections.json'), JSON.stringify({ 'local-thread': 'local-model' }));

    const remote = new Map<StateKey, unknown>([
      ['modelSelections', { 'remote-thread': 'remote-model' }],
    ]);
    const backend: StateBackend = {
      name: 'mongo',
      async load(key) {
        return remote.get(key);
      },
      async save(key, value) {
        remote.set(key, value);
      },
      async close() {},
    };

    await initPersistence({ backend, fileBackend: new FileBackend(dir) });
    expect(getPersistenceBackendName()).toBe('mongo');

    // Remote wins for keys present remotely; local-only keys remain.
    expect(readState('modelSelections', {})).toEqual({ 'remote-thread': 'remote-model' });
  });

  it('pushes local-only state up to remote on init', async () => {
    writeFileSync(join(dir, 'guild-personalities.json'), JSON.stringify({ g1: 'friendly' }));

    const remote = new Map<StateKey, unknown>();
    const backend: StateBackend = {
      name: 'mongo',
      async load(key) {
        return remote.get(key);
      },
      async save(key, value) {
        remote.set(key, value);
      },
      async close() {},
    };

    await initPersistence({ backend, fileBackend: new FileBackend(dir) });
    await flushPersistence();

    expect(remote.get('guildPersonalities')).toEqual({ g1: 'friendly' });
  });

  it('FileBackend atomic save writes valid JSON', async () => {
    const fb = new FileBackend(dir);
    await fb.save('storage', { buckets: 1 });
    const parsed = JSON.parse(readFileSync(join(dir, 'storage.json'), 'utf-8'));
    expect(parsed).toEqual({ buckets: 1 });
    // no leftover tmp files
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
  });
});

function isSafeDefault(): boolean {
  try {
    return Array.isArray(readState('modelCatalog', []));
  } catch {
    return false;
  }
}
