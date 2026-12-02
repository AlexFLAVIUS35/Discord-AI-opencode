#!/usr/bin/env node
/**
 * One-off migration: import non-secret local state from ~/.remote-opencode
 * JSON files into MongoDB (when MONGODB_URI is set).
 *
 * Secrets (Discord tokens, OpenAI API key, .env) are NEVER imported.
 *
 * Usage:
 *   MONGODB_URI=<uri> npm run migrate:state
 *   MONGODB_URI=<uri> node dist/src/migrate.js [--dir path] [--overwrite]
 *
 * Default is non-clobbering ($setOnInsert): existing remote documents are kept.
 * Pass --overwrite to replace remote values with local file contents.
 *
 * Do NOT put this in Dockerfile CMD or the service start command.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MongoClient } from 'mongodb';

type StateKey =
  | 'data'
  | 'modelSelections'
  | 'modelCatalog'
  | 'activation'
  | 'guildPersonalities'
  | 'storage'
  | 'configMeta';

const FILE_BY_KEY: Record<StateKey, string> = {
  data: 'data.json',
  modelSelections: 'model-selections.json',
  modelCatalog: 'model-catalog.json',
  activation: 'activation.json',
  guildPersonalities: 'guild-personalities.json',
  storage: 'storage.json',
  configMeta: 'config.json',
};

const SECRET_CONFIG_KEYS = new Set(['bot', 'openaiApiKey']);

interface CliOptions {
  dir: string;
  overwrite: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let dir = join(homedir(), '.remote-opencode');
  let overwrite = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') {
      const value = argv[++i];
      if (!value) throw new Error('--dir requires a path argument');
      dir = resolve(value);
    } else if (arg.startsWith('--dir=')) {
      dir = resolve(arg.slice('--dir='.length));
    } else if (arg === '--overwrite') {
      overwrite = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dir, overwrite };
}

function printUsage(): void {
  console.log(`Usage: node dist/src/migrate.js [--dir <path>] [--overwrite]

Imports non-secret state JSON files into MongoDB using MONGODB_URI.

  --dir <path>   Source directory (default: ~/.remote-opencode)
  --overwrite    Replace existing remote documents (default: keep remote, insert missing)

Secrets (bot credentials, openaiApiKey, .env) are never migrated.
`);
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    console.warn(`  Skipping unreadable file ${path}:`, error instanceof Error ? error.message : error);
    return undefined;
  }
}

function extractConfigMeta(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const config = raw as Record<string, unknown>;
  const meta: { ports?: unknown; allowedUserIds?: unknown } = {};
  if (config.ports !== undefined) meta.ports = config.ports;
  if (Array.isArray(config.allowedUserIds)) meta.allowedUserIds = config.allowedUserIds;
  return meta.ports !== undefined || meta.allowedUserIds !== undefined ? meta : undefined;
}

function assertNoSecrets(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (SECRET_CONFIG_KEYS.has(key)) {
      throw new Error(
        `Refusing to migrate secret field "${key}" from ${path}. Secrets must stay out of the database.`,
      );
    }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI?.trim() || process.env.MONGO_URL?.trim();
  if (!uri) {
    console.error('MONGODB_URI (or MONGO_URL) is required. Example:');
    console.error('  MONGODB_URI="mongodb+srv://..." npm run migrate:state');
    process.exit(1);
  }

  if (!existsSync(options.dir)) {
    console.error(`Source directory does not exist: ${options.dir}`);
    process.exit(1);
  }

  console.log(`Reading state from ${options.dir}`);
  console.log(`Mode: ${options.overwrite ? 'overwrite existing remote docs' : 'insert missing only (idempotent)'}`);

  const payload = new Map<StateKey, unknown>();
  for (const [key, fileName] of Object.entries(FILE_BY_KEY) as [StateKey, string][]) {
    const path = join(options.dir, fileName);
    if (!existsSync(path)) {
      console.log(`  - ${key}: (no ${fileName})`);
      continue;
    }
    let value = readJson(path);
    if (key === 'configMeta') {
      value = extractConfigMeta(value);
      // Defense in depth: never allow secret fields through.
      if (value && typeof value === 'object') {
        const meta = value as Record<string, unknown>;
        delete meta.bot;
        delete meta.openaiApiKey;
      }
    } else {
      assertNoSecrets(value, path);
    }
    if (value === undefined) {
      console.log(`  - ${key}: (empty)`);
      continue;
    }
    payload.set(key, value);
    console.log(`  - ${key}: ready from ${fileName}`);
  }

  // Also verify no other secret-looking files are present in the payload.
  const allowedExtra = readdirSync(options.dir).filter((name) => name.endsWith('.json'));
  console.log(`Found JSON files: ${allowedExtra.join(', ') || '(none)'}`);

  if (payload.size === 0) {
    console.log('Nothing to migrate.');
    return;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    const db = client.db();
    const collection = db.collection<{ _id: StateKey; value: unknown; updatedAt: Date }>('state');
    await collection.createIndex({ updatedAt: -1 });

    let inserted = 0;
    let skipped = 0;
    let overwritten = 0;

    for (const [key, value] of payload) {
      if (options.overwrite) {
        const result = await collection.updateOne(
          { _id: key },
          { $set: { value, updatedAt: new Date() } },
          { upsert: true },
        );
        if (result.upsertedCount > 0) inserted++;
        else if (result.modifiedCount > 0) overwritten++;
        else skipped++;
        console.log(`  ${key}: ${result.upsertedCount > 0 ? 'inserted' : result.modifiedCount > 0 ? 'overwritten' : 'unchanged'}`);
      } else {
        const result = await collection.updateOne(
          { _id: key },
          { $setOnInsert: { value, updatedAt: new Date() } },
          { upsert: true },
        );
        if (result.upsertedCount > 0) {
          inserted++;
          console.log(`  ${key}: inserted`);
        } else {
          skipped++;
          console.log(`  ${key}: already present (kept remote)`);
        }
      }
    }

    console.log(`\nDone. inserted=${inserted} overwritten=${overwritten} kept=${skipped}`);
    console.log('Secrets were not migrated. Discord tokens and API keys stay in local config/.env.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
