import { readState, writeState } from './persistence/index.js';

type ActivationMap = Record<string, boolean>;

function load(): ActivationMap {
  return readState<ActivationMap>('activation', {});
}

function save(data: ActivationMap): void {
  writeState('activation', data);
}

export function isActive(channelOrThreadId: string, defaultValue = false): boolean {
  const data = load();
  return data[channelOrThreadId] ?? defaultValue;
}

export function activate(channelOrThreadId: string): void {
  const data = load();
  data[channelOrThreadId] = true;
  save(data);
}

export function deactivate(channelOrThreadId: string): void {
  const data = load();
  // Keep an explicit false value so DM conversations can be default-active
  // while still allowing /deactivate to turn them off.
  data[channelOrThreadId] = false;
  save(data);
}
