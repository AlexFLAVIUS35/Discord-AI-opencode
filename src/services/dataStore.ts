import type { DataStore, ProjectConfig, ChannelBinding, ThreadSession, WorktreeMapping, PassthroughThread, QueuedMessage, QueueSettings, UserPersonality, MemoryEntry } from '../types/index.js';
import { sanitizeModel } from '../utils/stringUtils.js';
import { readState, writeState } from './persistence/index.js';

type PersistentModelCatalogEntry = { id: string; input: string[]; runtimeProviderID?: string };
type PersistentDataStore = DataStore & { modelCatalog?: PersistentModelCatalogEntry[] };
type ModelSelections = Record<string, string>;

function defaultData(): PersistentDataStore {
  return { projects: [], bindings: [] };
}

function loadData(): PersistentDataStore {
  return readState<PersistentDataStore>('data', defaultData());
}

function saveData(data: PersistentDataStore): void {
  writeState('data', data);
}

function loadModelSelections(): ModelSelections {
  const parsed = readState<Record<string, unknown>>('modelSelections', {});
  const result: ModelSelections = {};
  for (const [channelId, value] of Object.entries(parsed)) {
    if (typeof value === 'string') result[channelId] = sanitizeModel(value);
  }
  return result;
}

function saveModelSelections(selections: ModelSelections): void {
  writeState('modelSelections', selections);
}

function normalizeCatalog(models: PersistentModelCatalogEntry[]): PersistentModelCatalogEntry[] {
  const normalized = new Map<string, PersistentModelCatalogEntry>();
  for (const model of models) {
    const id = sanitizeModel(model.id);
    if (!id.includes('/')) continue;
    const input = Array.isArray(model.input)
      ? model.input.filter((value): value is string => typeof value === 'string')
      : [];
    normalized.set(id, {
      id,
      input,
      runtimeProviderID: typeof model.runtimeProviderID === 'string' ? model.runtimeProviderID : undefined,
    });
  }
  return [...normalized.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function loadModelCatalog(): PersistentModelCatalogEntry[] {
  const raw = readState<unknown>('modelCatalog', []);
  if (!Array.isArray(raw)) return [];
  const items: PersistentModelCatalogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as { id?: unknown; input?: unknown; runtimeProviderID?: unknown };
    if (typeof entry.id !== 'string') continue;
    items.push({
      id: entry.id,
      input: Array.isArray(entry.input)
        ? entry.input.filter((v): v is string => typeof v === 'string')
        : [],
      runtimeProviderID: typeof entry.runtimeProviderID === 'string' ? entry.runtimeProviderID : undefined,
    });
  }
  return normalizeCatalog(items);
}

function saveModelCatalog(models: PersistentModelCatalogEntry[]): void {
  writeState('modelCatalog', normalizeCatalog(models));
}

function personalityKey(botId: string, userId: string): string {
  return `${botId}:${userId}`;
}

export function setUserPersonality(botId: string, userId: string, personality: string): void {
  const d = loadData();
  if (!d.userPersonalities) d.userPersonalities = [];
  const key = personalityKey(botId, userId);
  const i = d.userPersonalities.findIndex((p) => p.userId === key);
  const v: UserPersonality = { userId: key, personality, updatedAt: Date.now() };
  if (i >= 0) d.userPersonalities[i] = v;
  else d.userPersonalities.push(v);
  saveData(d);
}

export function getUserPersonality(botId: string, userId: string): string | undefined {
  const d = loadData();
  const key = personalityKey(botId, userId);
  return d.userPersonalities?.find((p) => p.userId === key)?.personality;
}

export function removeUserPersonality(botId: string, userId: string): boolean {
  const d = loadData();
  if (!d.userPersonalities) return false;
  const key = personalityKey(botId, userId);
  const i = d.userPersonalities.findIndex((p) => p.userId === key);
  if (i < 0) return false;
  d.userPersonalities.splice(i, 1);
  saveData(d);
  return true;
}

export function addProject(alias: string, path: string): void {
  const d = loadData();
  const i = d.projects.findIndex((p) => p.alias === alias);
  if (i >= 0) d.projects[i].path = path;
  else d.projects.push({ alias, path });
  saveData(d);
}

export function getProjects(): ProjectConfig[] {
  return loadData().projects;
}

export function getProject(alias: string): ProjectConfig | undefined {
  return loadData().projects.find((p) => p.alias === alias);
}

export function removeProject(alias: string): boolean {
  const d = loadData();
  const i = d.projects.findIndex((p) => p.alias === alias);
  if (i < 0) return false;
  d.projects.splice(i, 1);
  d.bindings = d.bindings.filter((b) => b.projectAlias !== alias);
  saveData(d);
  return true;
}

export function setChannelBinding(channelId: string, projectAlias: string, model?: string): void {
  const d = loadData();
  const i = d.bindings.findIndex((b) => b.channelId === channelId);
  if (i >= 0) {
    d.bindings[i].projectAlias = projectAlias;
    if (model !== undefined) d.bindings[i].model = model;
  } else {
    d.bindings.push({ channelId, projectAlias, model });
  }
  saveData(d);
}

export function setChannelModel(channelId: string, model: string): boolean {
  const selections = loadModelSelections();
  selections[channelId] = sanitizeModel(model);
  saveModelSelections(selections);
  return true;
}

export function getChannelModel(channelId: string): string {
  const selections = loadModelSelections();
  const selected = selections[channelId];
  if (selected) return selected;
  const d = loadData();
  return sanitizeModel(d.channelModels?.[channelId] ?? d.bindings.find((b) => b.channelId === channelId)?.model ?? '');
}

export function setModelCatalog(models: PersistentModelCatalogEntry[]): void {
  saveModelCatalog(models);
}

export function getModelCatalog(): PersistentModelCatalogEntry[] {
  return loadModelCatalog();
}

export function getChannelBinding(channelId: string): string | undefined {
  return loadData().bindings.find((b) => b.channelId === channelId)?.projectAlias;
}

export function getChannelProjectPath(channelId: string): string | undefined {
  const a = getChannelBinding(channelId);
  return a ? getProject(a)?.path : undefined;
}

export function getThreadSession(threadId: string): ThreadSession | undefined {
  return loadData().threadSessions?.find((s) => s.threadId === threadId);
}

export function setThreadSession(session: ThreadSession): void {
  const d = loadData();
  if (!d.threadSessions) d.threadSessions = [];
  const i = d.threadSessions.findIndex((s) => s.threadId === session.threadId);
  if (i >= 0) d.threadSessions[i] = session;
  else d.threadSessions.push(session);
  saveData(d);
}

export function updateThreadSessionLastUsed(threadId: string): void {
  const d = loadData();
  const s = d.threadSessions?.find((s) => s.threadId === threadId);
  if (s) {
    s.lastUsedAt = Date.now();
    saveData(d);
  }
}

export function clearThreadSession(threadId: string): void {
  const d = loadData();
  if (d.threadSessions) {
    d.threadSessions = d.threadSessions.filter((s) => s.threadId !== threadId);
    saveData(d);
  }
}

export function getAllThreadSessions(): ThreadSession[] {
  return loadData().threadSessions ?? [];
}

export function setWorktreeMapping(m: WorktreeMapping): void {
  const d = loadData();
  if (!d.worktreeMappings) d.worktreeMappings = [];
  const i = d.worktreeMappings.findIndex((x) => x.threadId === m.threadId);
  if (i >= 0) d.worktreeMappings[i] = m;
  else d.worktreeMappings.push(m);
  saveData(d);
}

export function getWorktreeMapping(id: string): WorktreeMapping | undefined {
  return loadData().worktreeMappings?.find((m) => m.threadId === id);
}

export function getWorktreeMappingByBranch(p: string, b: string): WorktreeMapping | undefined {
  return loadData().worktreeMappings?.find((m) => m.projectPath === p && m.branchName === b);
}

export function removeWorktreeMapping(id: string): boolean {
  const d = loadData();
  if (!d.worktreeMappings) return false;
  const i = d.worktreeMappings.findIndex((m) => m.threadId === id);
  if (i < 0) return false;
  d.worktreeMappings.splice(i, 1);
  saveData(d);
  return true;
}

export function getAllWorktreeMappings(): WorktreeMapping[] {
  return loadData().worktreeMappings ?? [];
}

export function getWorktreeMappingsByProject(p: string): WorktreeMapping[] {
  return loadData().worktreeMappings?.filter((m) => m.projectPath === p) ?? [];
}

export function setPassthroughMode(id: string, enabled: boolean, userId: string): void {
  const d = loadData();
  if (!d.passthroughThreads) d.passthroughThreads = [];
  const v: PassthroughThread = { threadId: id, enabled, enabledBy: userId, enabledAt: Date.now() };
  const i = d.passthroughThreads.findIndex((p) => p.threadId === id);
  if (i >= 0) d.passthroughThreads[i] = v;
  else d.passthroughThreads.push(v);
  saveData(d);
}

export function getPassthroughMode(id: string): PassthroughThread | undefined {
  return loadData().passthroughThreads?.find((p) => p.threadId === id);
}

export function isPassthroughEnabled(id: string): boolean {
  return getPassthroughMode(id)?.enabled ?? false;
}

export function removePassthroughMode(id: string): boolean {
  const d = loadData();
  if (!d.passthroughThreads) return false;
  const i = d.passthroughThreads.findIndex((p) => p.threadId === id);
  if (i < 0) return false;
  d.passthroughThreads = d.passthroughThreads.filter((p) => p.threadId !== id);
  saveData(d);
  return true;
}

export function setProjectAutoWorktree(a: string, e: boolean): boolean {
  const d = loadData();
  const p = d.projects.find((p) => p.alias === a);
  if (!p) return false;
  p.autoWorktree = e;
  saveData(d);
  return true;
}

export function getProjectAutoWorktree(a: string): boolean {
  return getProject(a)?.autoWorktree ?? false;
}

export function setProjectAutoPassthrough(a: string, e: boolean): boolean {
  const d = loadData();
  const p = d.projects.find((p) => p.alias === a);
  if (!p) return false;
  p.autoPassthrough = e;
  saveData(d);
  return true;
}

export function getProjectAutoPassthrough(a: string): boolean {
  return getProject(a)?.autoPassthrough ?? false;
}

export function getQueue(id: string): QueuedMessage[] {
  return loadData().queues?.[id] ?? [];
}

export function addToQueue(id: string, m: QueuedMessage): void {
  const d = loadData();
  if (!d.queues) d.queues = {};
  if (!d.queues[id]) d.queues[id] = [];
  d.queues[id].push(m);
  saveData(d);
}

export function popFromQueue(id: string): QueuedMessage | undefined {
  const d = loadData();
  if (!d.queues?.[id]?.length) return undefined;
  const m = d.queues[id].shift();
  saveData(d);
  return m;
}

export function clearQueue(id: string): void {
  const d = loadData();
  if (d.queues?.[id]) {
    delete d.queues[id];
    saveData(d);
  }
}

export function getQueueSettings(id: string): QueueSettings {
  return (
    loadData().queueSettings?.[id] ?? { paused: false, continueOnFailure: false, freshContext: false }
  );
}

export function updateQueueSettings(id: string, s: Partial<QueueSettings>): void {
  const d = loadData();
  if (!d.queueSettings) d.queueSettings = {};
  d.queueSettings[id] = { ...getQueueSettings(id), ...s };
  saveData(d);
}

export function getMemories(): MemoryEntry[] {
  return loadData().memories ?? [];
}

export function setMemories(memories: MemoryEntry[]): void {
  const d = loadData();
  d.memories = memories;
  saveData(d);
}
