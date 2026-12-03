import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
  ThreadChannel,
} from 'discord.js';
import * as dataStore from '../services/dataStore.js';
import type { Command } from './index.js';
import { sanitizeModel } from '../utils/stringUtils.js';
import { getAllInstances } from '../services/serveManager.js';
import { assertNotAuthError, getAuthHeaders } from '../services/serverAuth.js';

type ModelInfo = {
  id: string;
  input: string[];
  runtimeProviderID?: string;
  variants?: string[];
};

const NATIVE_GOOGLE_MODELS: ReadonlyArray<ModelInfo> = [
  { id: 'google/gemini-3.7-flash', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-3.6-flash', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-3.5-flash', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-3.5-flash-lite', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-3.1-flash-lite', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-2.5-flash', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-2.5-flash-lite', input: ['text'], runtimeProviderID: 'google' },
  { id: 'google/gemini-2.5-pro', input: ['text'], runtimeProviderID: 'google' },
];

// Do not read persisted state at module import time: cli.ts imports commands
// before startBot() awaits initPersistence(), and MongoDB requires async initialization.
let catalog: ModelInfo[] = [];
let catalogLoaded = false;
let catalogFresh = false;
let refreshPromise: Promise<ModelInfo[]> | undefined;

function ensureCatalogLoaded(): void {
  if (catalogLoaded) return;
  catalog = dataStore.getModelCatalog();
  catalogLoaded = true;
}

function normalizeVariants(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(item => {
      if (typeof item === 'string') return [item];
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        return [(item as { id: string }).id];
      }
      return [];
    });
  }
  if (value && typeof value === 'object') return Object.keys(value);
  return [];
}

function normalizeInput(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name);
  }
  if (typeof value === 'string') return [value];
  return [];
}

type RuntimeModel = {
  id?: unknown;
  modelID?: unknown;
  providerID?: unknown;
  enabled?: unknown;
  capabilities?: { input?: unknown };
  variants?: unknown;
};

async function readServerCatalog(port: number, directory: string): Promise<ModelInfo[] | null> {
  const query = new URLSearchParams({ "location[directory]": directory });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/model?${query.toString()}`, {
      headers: getAuthHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      assertNotAuthError(response.status, "Failed to read OpenCode model catalog");
      return null;
    }

    const payload = await response.json() as { data?: RuntimeModel[] };
    if (!Array.isArray(payload.data)) return null;

    const models = new Map<string, ModelInfo>();
    for (const runtimeModel of payload.data) {
      if (runtimeModel.enabled !== true) continue;
      if (typeof runtimeModel.providerID !== "string" || typeof runtimeModel.modelID !== "string") continue;

      const id = sanitizeModel(`${runtimeModel.providerID}/${runtimeModel.modelID}`);
      if (!id.includes("/")) continue;

      // Preserve the native Google IDs as declared above, but only expose one
      // when this live OpenCode location reports that exact provider/model.
      const nativeGoogleModel = NATIVE_GOOGLE_MODELS.find(entry => entry.id === id);
      const runtimeInput = runtimeModel.capabilities?.input;
      const input = runtimeInput === undefined
        ? (nativeGoogleModel?.input ?? [])
        : normalizeInput(runtimeInput);
      models.set(id, {
        id,
        input,
        runtimeProviderID: runtimeModel.providerID,
        variants: normalizeVariants(runtimeModel.variants),
      });
    }
    return [...models.values()];
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) {
      throw error;
    }
    console.warn(`[model] Failed to read V2 model catalog from port ${port} for ${directory}:`, error instanceof Error ? error.message : error);
    return null;
  }
}

export type ResolvedOpenCodeModel = { providerID: string; id: string; variant?: string };

// /api/info can be ready before OpenCode has finished loading provider models.
// Retry an incomplete catalog on the exact server used by the current prompt.
// A null result means the catalog request itself failed and is not retried.
const MODEL_RESOLUTION_RETRY_DELAYS_MS = [300, 600, 1200, 1800] as const;

export async function resolveModelForInstance(
  port: number,
  directory: string,
  model: string,
  preferredVariant?: string,
): Promise<ResolvedOpenCodeModel | null> {
  const clean = sanitizeModel(model);
  const separator = clean.indexOf("/");
  if (separator <= 0 || separator === clean.length - 1) return null;

  for (let attempt = 0; attempt <= MODEL_RESOLUTION_RETRY_DELAYS_MS.length; attempt++) {
    const models = await readServerCatalog(port, directory);
    // readServerCatalog returns null for request/HTTP/response errors.
    if (models === null) return null;

    const match = models.find(entry => entry.id === clean);
    if (match) {
      return {
        providerID: match.runtimeProviderID ?? clean.slice(0, separator),
        id: clean.slice(separator + 1),
        ...(preferredVariant && match.variants?.includes(preferredVariant) ? { variant: preferredVariant } : {}),
      };
    }

    if (attempt < MODEL_RESOLUTION_RETRY_DELAYS_MS.length) {
      await new Promise(resolve => setTimeout(resolve, MODEL_RESOLUTION_RETRY_DELAYS_MS[attempt]));
    }
  }

  return null;
}

export async function refreshModelCatalog(): Promise<ModelInfo[]> {
  ensureCatalogLoaded();
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const instances = getAllInstances();
    if (!instances.length) {
      catalogFresh = false;
      catalog = [];
      return catalog;
    }

    const results = await Promise.all(instances.map(instance => readServerCatalog(instance.port, instance.directory)));
    const successful = results.filter((result): result is ModelInfo[] => result !== null);
    if (!successful.length) {
      catalogFresh = false;
      catalog = [];
      return catalog;
    }

    const merged = new Map<string, ModelInfo>();
    for (const models of successful) {
      for (const model of models) {
        const existing = merged.get(model.id);
        if (!existing || model.input.length > existing.input.length) merged.set(model.id, model);
      }
    }

    catalog = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    catalogFresh = true;
    dataStore.setModelCatalog(catalog);
    return catalog;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = undefined;
  }
}

export function getCachedModels(): string[] {
  ensureCatalogLoaded();
  return catalogFresh ? catalog.map(model => model.id) : [];
}

export function resolveCatalogModel(model: string): { providerID: string; id: string } | null {
  const clean = sanitizeModel(model);
  if (!catalogFresh || !catalog.some(entry => entry.id === clean)) return null;
  const separator = clean.indexOf('/');
  if (separator <= 0 || separator === clean.length - 1) return null;
  return {
    providerID: clean.slice(0, separator),
    id: clean.slice(separator + 1),
  };
}

function getEffectiveChannelId(interaction: ChatInputCommandInteraction): string {
  const channel = interaction.channel;
  return channel?.isThread()
    ? (channel as ThreadChannel).parentId ?? interaction.channelId
    : interaction.channelId;
}

function splitForDiscord(text: string, maxLength = 1900): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (current && current.length + line.length + 1 > maxLength) {
      chunks.push(current);
      current = '';
    }
    current += `${current ? '\n' : ''}${line}`;
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [''];
}

function formatCatalog(models: ModelInfo[]): string[] {
  const groups = new Map<string, string[]>();
  for (const model of models) {
    const separator = model.id.indexOf('/');
    const provider = separator === -1 ? model.id : model.id.slice(0, separator);
    const list = groups.get(provider) ?? [];
    list.push(model.id);
    groups.set(provider, list);
  }

  const lines = ['### 🤖 Available Models', ''];
  for (const [provider, providerModels] of groups) {
    lines.push(`**${provider}**`);
    for (const model of providerModels) lines.push(`• \`${model}\``);
    lines.push('');
  }
  return splitForDiscord(lines.join('\n'));
}

function autocompleteRank(modelId: string, focused: string): [number, number, string] {
  const id = modelId.toLowerCase();
  const query = focused.toLowerCase().trim();
  if (!query) return [3, 0, id];
  if (id === query) return [0, 0, id];
  if (id.startsWith(`${query}/`)) return [1, 0, id];
  if (id.startsWith(query)) return [1, 1, id];
  const separator = id.indexOf('/');
  const provider = separator === -1 ? id : id.slice(0, separator);
  const model = separator === -1 ? id : id.slice(separator + 1);
  if (provider === query) return [1, 2, id];
  if (provider.startsWith(query)) return [1, 3, id];
  if (model.startsWith(query)) return [2, 0, id];
  if (id.includes(query)) return [2, 1, id];
  return [3, 0, id];
}

function getAutocompleteModels(focused: string): ModelInfo[] {
  ensureCatalogLoaded();
  const query = focused.toLowerCase().trim();
  if (!catalogFresh) return [];
  return [...catalog]
    .filter(model => {
      if (!query) return true;
      return model.id.toLowerCase().includes(query);
    })
    .sort((a, b) => {
      const [ar, as, aid] = autocompleteRank(a.id, query);
      const [br, bs, bid] = autocompleteRank(b.id, query);
      return ar - br || as - bs || aid.localeCompare(bid);
    });
}

export const model: Command = {
  data: new SlashCommandBuilder()
    .setName('model')
    .setDescription('Manage AI models for the current channel')
    .addSubcommand(subcommand => subcommand.setName('list').setDescription('List all models available from OpenCode'))
    .addSubcommand(subcommand => subcommand.setName('media').setDescription('Show models that support image input'))
    .addSubcommand(subcommand => subcommand.setName('text').setDescription('Show models that support text input'))
    .addSubcommand(subcommand => subcommand.setName('refresh').setDescription('Re-read the model catalog from OpenCode'))
    .addSubcommand(subcommand =>
      subcommand
        .setName('set')
        .setDescription('Set the exact OpenCode provider/model for this channel')
        .addStringOption(option =>
          option
            .setName('name')
            .setDescription('Exact provider/model ID')
            .setRequired(true)
            .setAutocomplete(true),
        ),
    ) as SlashCommandBuilder,

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'refresh') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const models = await refreshModelCatalog();
      if (!models.length) {
        await interaction.editReply('❌ OpenCode returned no models. Make sure the OpenCode server is running and its provider catalog is available.');
        return;
      }

      const textCount = models.filter(model => model.input.includes('text')).length;
      const imageCount = models.filter(model => model.input.includes('image')).length;
      await interaction.editReply(
        `✅ Model catalog rebuilt from OpenCode. Found **${models.length}** models (**${textCount}** text, **${imageCount}** image-capable).`,
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const models = await refreshModelCatalog();

    if (!models.length) {
      await interaction.editReply('❌ No models were returned by the OpenCode server. Check the OpenCode provider catalog/configuration.');
      return;
    }

    if (subcommand === 'list') {
      const chunks = formatCatalog(models);
      await interaction.editReply(chunks[0]);
      for (const chunk of chunks.slice(1)) await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral });
      return;
    }

    if (subcommand === 'media' || subcommand === 'text') {
      const input = subcommand === 'media' ? 'image' : 'text';
      const matching = models.filter(model => model.input.includes(input));
      const label = input === 'image' ? '🖼️ Image-capable models' : '📝 Text-capable models';

      if (!matching.length) {
        await interaction.editReply(`No models in OpenCode declare **${input}** input support.`);
        return;
      }

      const chunks = splitForDiscord([`### ${label}`, '', ...matching.map(model => `• \`${model.id}\``)].join('\n'));
      await interaction.editReply(chunks[0]);
      for (const chunk of chunks.slice(1)) await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral });
      return;
    }

    const requested = sanitizeModel(interaction.options.getString('name', true));
    const selected = models.find(entry => entry.id === requested);

    if (!selected) {
      await interaction.editReply(
        `❌ Model \`${requested}\` is not in the current OpenCode catalog. Use the exact \`provider/model\` ID shown by \`/model list\`.`,
      );
      return;
    }

    const channelId = getEffectiveChannelId(interaction);
    const exactModelId = selected.id;
    dataStore.setChannelModel(channelId, exactModelId);

    const persistedModelId = dataStore.getChannelModel(channelId);
    if (persistedModelId !== exactModelId) {
      await interaction.editReply(`❌ Failed to persist the selected model \`${exactModelId}\`. The channel model was not changed.`);
      return;
    }

    await interaction.editReply(`✅ Model for this channel set to \`${exactModelId}\`.`);
  },

  async autocomplete(interaction: AutocompleteInteraction) {
    const focused = interaction.options.getFocused();
    if (!catalogFresh && !refreshPromise) await refreshModelCatalog();

    const filtered = getAutocompleteModels(focused);
    try {
      await interaction.respond(filtered.slice(0, 25).map(model => ({ name: model.id, value: model.id })));
    } catch {
      // Discord can close an autocomplete interaction before the response arrives.
    }
  },
};
