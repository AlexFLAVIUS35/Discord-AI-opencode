export type StateKey =
  | 'data'
  | 'modelSelections'
  | 'modelCatalog'
  | 'activation'
  | 'guildPersonalities'
  | 'storage'
  | 'configMeta';

export const STATE_KEYS: readonly StateKey[] = [
  'data',
  'modelSelections',
  'modelCatalog',
  'activation',
  'guildPersonalities',
  'storage',
  'configMeta',
] as const;

export interface StateBackend {
  readonly name: 'file' | 'mongo';
  load(key: StateKey): Promise<unknown>;
  save(key: StateKey, value: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface ConfigMeta {
  ports?: { min: number; max: number };
  allowedUserIds?: string[];
}

export function isStateKey(value: string): value is StateKey {
  return (STATE_KEYS as readonly string[]).includes(value);
}
