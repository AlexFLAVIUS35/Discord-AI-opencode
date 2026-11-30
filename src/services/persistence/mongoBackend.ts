import { MongoClient, type Collection, type Db } from 'mongodb';
import type { StateBackend, StateKey } from './types.js';

const COLLECTION_NAME = 'state';

interface StateDocument {
  _id: StateKey;
  value: unknown;
  updatedAt: Date;
}

export class MongoBackend implements StateBackend {
  readonly name = 'mongo' as const;
  private readonly uri: string;
  private client: MongoClient | undefined;
  private db: Db | undefined;

  constructor(uri: string) {
    this.uri = uri;
  }

  private collection(): Collection<StateDocument> {
    if (!this.db) throw new Error('MongoDB backend is not initialized');
    return this.db.collection<StateDocument>(COLLECTION_NAME);
  }

  async init(): Promise<void> {
    if (this.client) return;
    this.client = new MongoClient(this.uri, {
      maxPoolSize: 5,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 10_000,
    });
    await this.client.connect();
    this.db = this.client.db();
    await this.collection().createIndex({ updatedAt: -1 });
  }

  async load(key: StateKey): Promise<unknown> {
    const doc = await this.collection().findOne({ _id: key });
    return doc ? doc.value : undefined;
  }

  async save(key: StateKey, value: unknown): Promise<void> {
    await this.collection().updateOne(
      { _id: key },
      { $set: { value, updatedAt: new Date() } },
      { upsert: true },
    );
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = undefined;
      this.db = undefined;
    }
  }
}
