import type { SSEClient } from "./sseClient.js";
import * as dataStore from "./dataStore.js";
import { refreshModelCatalog, resolveCatalogModel } from "../commands/model.js";
import { getAuthHeaders, assertNotAuthError } from "./serverAuth.js";
import sharp from "sharp";

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const threadSseClients = new Map<string, SSEClient>();
const activeExecutions = new Set<string>();

function jsonHeaders(): Record<string, string> { return { "Content-Type": "application/json", ...getAuthHeaders() }; }
export function beginExecution(threadId: string): boolean { activeExecutions.add(threadId); return true; }
export function endExecution(threadId: string): void { activeExecutions.delete(threadId); }
export function isExecutionActive(threadId: string): boolean { return activeExecutions.has(threadId); }

export async function createSession(port: number, projectPath: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/session`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ location: { directory: projectPath } }) });
  if (!response.ok) { assertNotAuthError(response.status, "Failed to create session"); throw new Error(`Failed to create session: ${response.status} ${response.statusText}`); }
  const payload = await response.json() as { data?: { id?: string } };
  if (!payload.data?.id) throw new Error("Invalid OpenCode v2 session response: missing data.id");
  return payload.data.id;
}
export interface PromptMediaAttachment { url: string; name: string; mime?: string | null; }

function isSupportedImageMime(mime: string | null | undefined): boolean {
  return ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes((mime ?? '').split(';')[0].toLowerCase());
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '0.0.0.0' || host === '::1') return true;
  const parts = host.split('.').map(Number);
  if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts;
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && a === 192 && b === 168) || a === 0;
  }
  return false;
}

function safeUrl(value: string, base?: string): string | null {
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || isPrivateHostname(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

function extractMetaMedia(html: string, baseUrl: string): string[] {
  const results: string[] = [];
  const patterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["'][^>]+content=["']([^"']+)["'][^>]*>/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["'][^>]*>/gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const url = safeUrl(match[1], baseUrl);
      if (url && !results.includes(url)) results.push(url);
    }
  }
  for (const match of html.matchAll(/<(?:img|source)[^>]+(?:src|srcset)=["']([^"']+)["'][^>]*>/gi)) {
    const candidate = match[1].split(',')[0].trim().split(/\s+/)[0];
    const url = safeUrl(candidate, baseUrl);
    if (url && /\.(?:gif|webp|png|jpe?g)(?:[?#]|$)/i.test(url) && !results.includes(url)) results.push(url);
    if (results.length >= 10) break;
  }
  return results.slice(0, 10);
}

async function fetchExternal(url: string): Promise<Response | null> {
  const initial = safeUrl(url);
  if (!initial) return null;
  try {
    const response = await fetch(initial, {
      headers: { 'User-Agent': 'Mozilla/5.0 Leeha/1.0', Accept: 'text/html,application/xhtml+xml,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (!safeUrl(response.url || initial)) return null;
    return response;
  } catch { return null; }
}

async function responseToMedia(response: Response): Promise<{ url: string; mime: string } | null> {
  const mime = response.headers.get('content-type')?.split(';')[0].toLowerCase();
  if (!isSupportedImageMime(mime)) return null;
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > MAX_MEDIA_BYTES) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_MEDIA_BYTES) return null;
  return { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`, mime: mime! };
}

function isDiscordAttachmentUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    return (hostname === 'cdn.discordapp.com' || hostname === 'media.discordapp.net') && /^\/attachments\//i.test(url.pathname);
  } catch { return false; }
}

async function refreshDiscordAttachmentUrl(url: string): Promise<string | null> {
  if (!isDiscordAttachmentUrl(url)) return null;
  const token = process.env.DISCORD_BOT_TOKEN ?? process.env.DISCORD_TOKEN;
  if (!token) {
    console.error('[Media] Discord CDN refresh skipped: no DISCORD_BOT_TOKEN/DISCORD_TOKEN');
    return null;
  }
  try {
    const response = await fetch('https://discord.com/api/v10/attachments/refresh-urls', {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Leeha/1.0 (+https://github.com/AlexFLAVIUS35/Discord-AI-opencode)',
      },
      body: JSON.stringify({ attachment_urls: [url] }),
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) {
      console.error(`[Media] Discord CDN refresh failed: ${response.status} ${response.statusText}`);
      return null;
    }
    const data = await response.json() as { refreshed_urls?: Array<{ original?: string; refreshed?: string }> };
    const refreshed = data.refreshed_urls?.find(item => item.original === url)?.refreshed ?? data.refreshed_urls?.[0]?.refreshed;
    if (!refreshed) {
      console.error('[Media] Discord CDN refresh returned no refreshed URL');
      return null;
    }
    return refreshed;
  } catch (error) {
    console.error('[Media] Discord CDN refresh error:', error instanceof Error ? error.message : error);
    return null;
  }
}

function isDiscordGifUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.hostname.toLowerCase() === 'cdn.discordapp.com' || url.hostname.toLowerCase() === 'media.discordapp.net') && /\.gif$/i.test(url.pathname);
  } catch { return false; }
}

async function discordGifToPng(response: Response): Promise<{ url: string; mime: string } | null> {
  try {
    const contentLength = Number(response.headers.get('content-length') ?? 0);
    if (contentLength > MAX_MEDIA_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > MAX_MEDIA_BYTES) return null;
    const png = await sharp(bytes, { pages: 1, page: 0 }).png().toBuffer();
    if (png.byteLength > MAX_MEDIA_BYTES) return null;
    return { url: `data:image/png;base64,${png.toString('base64')}`, mime: 'image/png' };
  } catch (error) {
    console.error('[Media] Failed to convert Discord GIF to PNG:', error instanceof Error ? error.message : error);
    return null;
  }
}

function isKlipyPageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === 'klipy.com' && /^\/gifs\//i.test(url.pathname);
  } catch { return false; }
}

function klipySlug(value: string): string | null {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/gifs\/([^/?#]+)/i);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch { return null; }
}

function findKlipyMediaUrl(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKlipyMediaUrl(item);
      if (found) return found;
    }
    return null;
  }
  const object = value as Record<string, unknown>;
  for (const key of ['gif', 'mediumgif', 'tinygif', 'nanogif', 'url']) {
    const candidate = object[key];
    if (typeof candidate === 'string' && /^https:\/\/static\d?\.klipy\.com\/.+\.(?:gif|webp|png|jpe?g)(?:[?#].*)?$/i.test(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      const found = findKlipyMediaUrl(candidate);
      if (found) return found;
    }
  }
  for (const candidate of Object.values(object)) {
    const found = findKlipyMediaUrl(candidate);
    if (found) return found;
  }
  return null;
}

async function resolveKlipyGif(url: string): Promise<{ url: string; mime: string } | null> {
  const appKey = process.env.KLIPY_API_KEY ?? process.env.KLIPY_APP_KEY;
  const slug = klipySlug(url);
  if (!appKey || !slug) {
    console.error(`[Media] KLIPY link needs KLIPY_API_KEY/KLIPY_APP_KEY: ${url}`);
    return null;
  }
  try {
    const endpoint = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(appKey)}/gifs/items`);
    endpoint.searchParams.set('slugs', slug);
    const response = await fetch(endpoint, {
      headers: { 'User-Agent': 'Leeha/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) {
      console.error(`[Media] KLIPY API failed for ${url}: ${response.status} ${response.statusText}`);
      return null;
    }
    const data: unknown = await response.json();
    const mediaUrl = findKlipyMediaUrl(data);
    if (!mediaUrl) {
      console.error(`[Media] KLIPY API returned no GIF media for ${url}`);
      return null;
    }
    const mediaResponse = await fetchExternal(mediaUrl);
    if (!mediaResponse || !mediaResponse.ok) {
      console.error(`[Media] Failed to fetch KLIPY media: ${mediaUrl} (${mediaResponse?.status ?? 'network error'})`);
      return null;
    }
    return responseToMedia(mediaResponse);
  } catch (error) {
    console.error('[Media] Failed to resolve KLIPY GIF:', error instanceof Error ? error.message : error);
    return null;
  }
}

async function resolveLinkedMedia(url: string): Promise<{ url: string; mime: string } | null> {
  if (isKlipyPageUrl(url)) {
    const klipyMedia = await resolveKlipyGif(url);
    if (klipyMedia) return klipyMedia;
  }
  const refreshedDiscordUrl = await refreshDiscordAttachmentUrl(url);
  const fetchUrl = refreshedDiscordUrl ?? url;
  const response = await fetchExternal(fetchUrl);
  if (!response || !response.ok) {
    console.error(`[Media] Failed to fetch linked media: ${url} (${response?.status ?? 'network error'})`);
    return null;
  }
  const responseMime = response.headers.get('content-type')?.split(';')[0].toLowerCase();
  if (isDiscordGifUrl(fetchUrl) && responseMime === 'image/gif') {
    const png = await discordGifToPng(response);
    if (png) return png;
    return null;
  }
  if (isSupportedImageMime(responseMime)) return responseToMedia(response);
  if (!responseMime?.includes('html') && !responseMime?.includes('xhtml')) return null;
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > 2 * 1024 * 1024) return null;
  const finalUrl = safeUrl(response.url || fetchUrl);
  if (!finalUrl) return null;
  const html = await response.text();
  for (const candidate of extractMetaMedia(html, finalUrl)) {
    const imageResponse = await fetchExternal(candidate);
    if (!imageResponse || !imageResponse.ok) continue;
    const media = await responseToMedia(imageResponse);
    if (media) return media;
  }
  return null;
}

export async function resolveLinkedGifAttachments(text: string): Promise<PromptMediaAttachment[]> {
  const urls = text.match(/https?:\/\/[^\s<>]+/gi) ?? [];
  const result: PromptMediaAttachment[] = [];
  const seen = new Set<string>();
  for (const rawUrl of urls.slice(0, 10)) {
    const url = rawUrl.replace(/[),.!?]+$/g, '');
    if (seen.has(url)) continue;
    const resolved = await resolveLinkedMedia(url);
    if (!resolved) continue;
    seen.add(url);
    const extension = resolved.mime === 'image/gif' ? 'gif' : resolved.mime === 'image/webp' ? 'webp' : resolved.mime === 'image/png' ? 'png' : 'jpg';
    result.push({ url: resolved.url, name: `linked.${extension}`, mime: resolved.mime });
  }
  return result;
}

function decodeDataUrl(value: string): { bytes: Buffer; mime: string } | null {
  const match = value.match(/^data:([^;,]+);base64,(.+)$/s);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!isSupportedImageMime(mime)) return null;
  try {
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.byteLength > MAX_MEDIA_BYTES) return null;
    return { bytes, mime };
  } catch { return null; }
}

async function mediaParts(attachments: PromptMediaAttachment[]): Promise<Array<{ uri: string; name: string; source: { type: "inline" } }>> {
  const files: Array<{ uri: string; name: string; source: { type: "inline" } }> = [];
  for (const attachment of attachments.slice(0, 10)) {
    try {
      const decoded = decodeDataUrl(attachment.url);
      if (decoded) { files.push({ uri: attachment.url, name: attachment.name, source: { type: "inline" } }); continue; }
      const response = await fetch(attachment.url);
      if (!response.ok) continue;
      const contentLength = Number(response.headers.get("content-length") ?? 0);
      if (contentLength > MAX_MEDIA_BYTES) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_MEDIA_BYTES) continue;
      const mime = attachment.mime || response.headers.get("content-type")?.split(";")[0] || "application/octet-stream";
      if (!isSupportedImageMime(mime)) continue;
      files.push({ uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`, name: attachment.name, source: { type: "inline" } });
    } catch (error) {
      console.error(`[Media] Failed to prepare attachment ${attachment.name}:`, error instanceof Error ? error.message : error);
    }
  }
  return files;
}

export async function sendPrompt(port: number, sessionId: string, prompt: string, model?: string, media: PromptMediaAttachment[] = [], agent?: string): Promise<void> {
  const sessionUrl = `http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}`;

  if (model) {
    await refreshModelCatalog();
    const resolved = resolveCatalogModel(model);
    if (!resolved) throw new Error(`Selected model "${model}" is not available in the live OpenCode v2 model catalog.`);
    const switched = await fetch(`${sessionUrl}/model`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ model: resolved }),
    });
    if (!switched.ok) {
      assertNotAuthError(switched.status, "Failed to select OpenCode model");
      const details = await switched.text().catch(() => "");
      throw new Error(`Failed to select OpenCode model: ${switched.status} ${switched.statusText}${details ? ` — ${details}` : ""}`);
    }
  }

  if (agent) {
    const switched = await fetch(`${sessionUrl}/agent`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ agent }),
    });
    if (!switched.ok) {
      assertNotAuthError(switched.status, "Failed to select OpenCode agent");
      const details = await switched.text().catch(() => "");
      throw new Error(`Failed to select OpenCode agent: ${switched.status} ${switched.statusText}${details ? ` — ${details}` : ""}`);
    }
  }

  const response = await fetch(`${sessionUrl}/prompt`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ text: prompt, files: await mediaParts(media) }),
  });
  if (!response.ok) {
    assertNotAuthError(response.status, "Failed to send prompt");
    const details = await response.text().catch(() => "");
    throw new Error(`Failed to send prompt: ${response.status} ${response.statusText}${details ? ` — ${details}` : ""}`);
  }
}

export async function validateSession(port: number, sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}`, { method: "GET", headers: jsonHeaders() });
    if (!response.ok) assertNotAuthError(response.status, "Failed to validate session");
    return response.ok;
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) throw error;
    return false;
  }
}

export async function getSessionInfo(port: number, sessionId: string): Promise<SessionInfo | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}`, { headers: getAuthHeaders() });
    if (!response.ok) {
      assertNotAuthError(response.status, "Failed to get session info");
      return null;
    }
    const payload = await response.json() as { data?: { id?: string; title?: string } };
    if (!payload.data?.id) return null;
    return { id: payload.data.id, title: payload.data.title ?? "" };
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) throw error;
    return null;
  }
}

export interface SessionInfo { id: string; title: string; }

export async function listSessions(port: number): Promise<SessionInfo[]> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/session?limit=50`, { headers: getAuthHeaders() });
    if (!response.ok) {
      assertNotAuthError(response.status, "Failed to list sessions");
      return [];
    }
    const payload = await response.json() as { data?: Array<{ id: string; title?: string }> };
    return Array.isArray(payload.data) ? payload.data.map(session => ({ id: session.id, title: session.title ?? "" })) : [];
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) throw error;
    return [];
  }
}

export async function abortSession(port: number, sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST", headers: jsonHeaders() });
    if (!response.ok) assertNotAuthError(response.status, "Failed to interrupt session");
    return response.ok;
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) throw error;
    return false;
  }
}

export async function deleteSession(port: number, sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}`, { method: "DELETE", headers: getAuthHeaders() });
    if (!response.ok) assertNotAuthError(response.status, "Failed to delete session");
    return response.ok;
  } catch (error) {
    if (error instanceof Error && /rejected credentials|requires authentication|OPENCODE_SERVER_PASSWORD/i.test(error.message)) throw error;
    return false;
  }
}

export async function getLastAssistantText(port: number, sessionId: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/message?limit=20&order=desc&type=assistant`, {
    headers: getAuthHeaders(),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    assertNotAuthError(response.status, "Failed to read OpenCode assistant message");
    throw new Error(`Failed to read OpenCode assistant message: ${response.status} ${response.statusText}`);
  }
  const payload = await response.json() as { data?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> };
  const latest = payload.data?.find(message => message.type === "assistant");
  return latest?.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("") ?? "";
}

export function getSessionForThread(threadId: string): { sessionId: string; projectPath: string; port: number } | undefined {
  const session = dataStore.getThreadSession(threadId);
  if (!session) return undefined;
  return { sessionId: session.sessionId, projectPath: session.projectPath, port: session.port };
}

export function setSessionForThread(threadId: string, sessionId: string, projectPath: string, port: number): void {
  const existing = dataStore.getThreadSession(threadId);
  const now = Date.now();
  dataStore.setThreadSession({ threadId, sessionId, projectPath, port, createdAt: existing?.createdAt ?? now, lastUsedAt: now });
}

export async function ensureSessionForThread(threadId: string, projectPath: string, port: number): Promise<string> {
  const existingSession = getSessionForThread(threadId);
  if (existingSession && existingSession.projectPath === projectPath) {
    // The port can be reused by a replacement OpenCode process after a container
    // restart. Validate the session against the live server even when the port
    // matches, otherwise MongoDB can resurrect a session ID the server no longer
    // knows about.
    const isValid = await validateSession(port, existingSession.sessionId);
    if (isValid) {
      setSessionForThread(threadId, existingSession.sessionId, projectPath, port);
      return existingSession.sessionId;
    }
  }
  const sessionId = await createSession(port, projectPath);
  setSessionForThread(threadId, sessionId, projectPath, port);
  return sessionId;
}

export function updateSessionLastUsed(threadId: string): void { dataStore.updateThreadSessionLastUsed(threadId); }
export function clearSessionForThread(threadId: string): void { dataStore.clearThreadSession(threadId); }
export function setSseClient(threadId: string, client: SSEClient): void { threadSseClients.set(threadId, client); }
export function getSseClient(threadId: string): SSEClient | undefined { return threadSseClients.get(threadId); }
export function clearSseClient(threadId: string): void { threadSseClients.delete(threadId); }
