import { EventSource } from "eventsource";
import type { TextPart, SSEEvent, SessionErrorInfo } from "../types/index.js";
import { getAuthHeaders } from "./serverAuth.js";

type PartUpdatedCallback = (part: TextPart) => void;
type SessionIdleCallback = (sessionId: string) => void;
type SessionErrorCallback = (sessionId: string, error: SessionErrorInfo) => void;
type ErrorCallback = (error: Error) => void;
type ConnectedCallback = () => void;

export class SSEClient {
  private eventSource: EventSource | null = null;
  private partUpdatedCallbacks: PartUpdatedCallback[] = [];
  private sessionIdleCallbacks: SessionIdleCallback[] = [];
  private sessionErrorCallbacks: SessionErrorCallback[] = [];
  private errorCallbacks: ErrorCallback[] = [];
  private connectedCallbacks: ConnectedCallback[] = [];

  connect(baseUrl: string): void {
    const url = `${baseUrl}/api/event`;
    const authHeaders = getAuthHeaders();
    const init: ConstructorParameters<typeof EventSource>[1] = Object.keys(authHeaders).length > 0
      ? { fetch: (input, fetchInit) => fetch(input, { ...fetchInit, headers: { ...fetchInit?.headers, ...authHeaders } }) }
      : undefined;
    this.eventSource = new EventSource(url, init);
    this.eventSource.addEventListener("open", () => this.connectedCallbacks.forEach((cb) => cb()));
    this.eventSource.addEventListener("message", (event: MessageEvent) => {
      try { this.handleMessage(JSON.parse(event.data) as SSEEvent); }
      catch (error) { this.handleError(new Error(`Failed to parse SSE event: ${error}`)); }
    });
    this.eventSource.addEventListener("error", (error: Event) => this.handleError(error instanceof Error ? error : new Error("SSE connection error")));
  }

  onConnected(callback: ConnectedCallback): void { if (this.isConnected()) callback(); else this.connectedCallbacks.push(callback); }
  onPartUpdated(callback: PartUpdatedCallback): void { this.partUpdatedCallbacks.push(callback); }
  onSessionIdle(callback: SessionIdleCallback): void { this.sessionIdleCallbacks.push(callback); }
  onSessionError(callback: SessionErrorCallback): void { this.sessionErrorCallbacks.push(callback); }
  onError(callback: ErrorCallback): void { this.errorCallbacks.push(callback); }

  disconnect(): void { if (this.eventSource) { this.eventSource.close(); this.eventSource = null; } }
  isConnected(): boolean { return this.eventSource !== null && this.eventSource.readyState === EventSource.OPEN; }

  private handleMessage(event: SSEEvent): void {
    const data = event.data ?? {};
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;

    if (event.type === "session.text.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "assistant";
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      if (sessionID && delta) {
        this.partUpdatedCallbacks.forEach((cb) => cb({
          id: `${messageID}:${ordinal}`,
          sessionID,
          messageID,
          text: delta,
        }));
      }
      return;
    }

    if (!sessionID) return;

    if (event.type === "session.idle" || event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted") {
      this.sessionIdleCallbacks.forEach((cb) => cb(sessionID));
      return;
    }

    if (event.type === "session.execution.failed") {
      const rawError = data.error && typeof data.error === "object"
        ? data.error as Record<string, unknown>
        : {};
      const knownErrorNames: SessionErrorInfo["name"][] = [
        "ProviderAuthError",
        "UnknownError",
        "MessageOutputLengthError",
        "MessageAbortedError",
      ];
      const errorName = typeof rawError.type === "string" && knownErrorNames.includes(rawError.type as SessionErrorInfo["name"])
        ? rawError.type as SessionErrorInfo["name"]
        : "UnknownError";
      const error: SessionErrorInfo = {
        name: errorName,
        data: {
          message: typeof rawError.message === "string"
            ? rawError.message
            : typeof rawError.type === "string"
              ? rawError.type
              : "OpenCode execution failed",
          providerID: typeof rawError.providerID === "string" ? rawError.providerID : undefined,
        },
      };
      this.sessionErrorCallbacks.forEach((cb) => cb(sessionID, error));
    }
  }
  private handleError(error: Error): void { this.errorCallbacks.forEach((cb) => cb(error)); }
}
