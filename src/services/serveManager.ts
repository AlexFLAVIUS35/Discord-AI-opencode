import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Server } from "node:net";
import { delimiter, join } from "node:path";
import type { ServeInstance } from "../types/index.js";
import { getPortConfig } from "./configStore.js";
import { ensureServerPassword, getAuthHeaders, isAuthEnabled } from "./serverAuth.js";

const DEFAULT_PORT_MIN = 14097;
const DEFAULT_PORT_MAX = 14200;
const WINDOWS_OPENCODE_COMMANDS = ["opencode.cmd", "opencode.exe", "opencode"];
const POSIX_OPENCODE_COMMANDS = ["opencode"];
const READY_POLL_INTERVAL_MS = 50;
const googleApiKey = process.env["GOOGLE_GENERATIVE_AI_API_KEY"]?.trim();
const apiKey302 = process.env["302AI_API_KEY"]?.trim();

const instances = new Map<string, ServeInstance>();

function getOpencodeCommandCandidates(): string[] {
  return process.platform === "win32" ? WINDOWS_OPENCODE_COMMANDS : POSIX_OPENCODE_COMMANDS;
}

function resolveCommandFromPath(command: string, pathValue?: string): string | undefined {
  if (!pathValue) return undefined;
  for (const pathEntry of pathValue.split(delimiter)) {
    if (!pathEntry) continue;
    const resolved = join(pathEntry, command);
    if (existsSync(resolved)) return resolved;
  }
  return undefined;
}

function resolveOpencodeCommand(env: NodeJS.ProcessEnv): string {
  const pathValue = env.PATH ?? env.Path;
  for (const command of getOpencodeCommandCandidates()) {
    const resolved = resolveCommandFromPath(command, pathValue);
    if (resolved) return resolved;
  }
  return getOpencodeCommandCandidates()[0];
}

function formatSpawnError(error: Error, command: string, projectPath: string): string {
  const spawnError = error as NodeJS.ErrnoException;
  if (!existsSync(projectPath)) return `Project path does not exist or is not accessible: ${projectPath}`;
  if (spawnError.code === "ENOENT") return `OpenCode executable not found: ${command}. Ensure OpenCode is installed and available in PATH for this service.`;
  if (spawnError.code === "EACCES") return `OpenCode executable is not accessible: ${command}. Check file permissions and service user access.`;
  return spawnError.message || "Failed to spawn opencode process";
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = new Server();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function isOrphanedServerRunning(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/info`, {
      headers: getAuthHeaders(),
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

async function findAvailablePort(): Promise<number> {
  const config = getPortConfig();
  const min = config?.min ?? DEFAULT_PORT_MIN;
  const max = config?.max ?? DEFAULT_PORT_MAX;

  for (let port = min; port <= max; port++) {
    const usedPorts = new Set(
      Array.from(instances.values())
        .filter((instance) => !instance.exited)
        .map((instance) => instance.port),
    );
    if (usedPorts.has(port)) continue;
    if (await isOrphanedServerRunning(port)) continue;
    if (await isPortAvailable(port)) return port;
  }

  throw new Error(`No available ports in range ${min}-${max}`);
}

function cleanupInstance(key: string): void {
  instances.delete(key);
}

// A project has one OpenCode server regardless of the selected model.
// The model is a per-prompt setting, so it must never be part of the server
// identity. Most importantly, inherit OPENCODE_CONFIG_CONTENT exactly as
// supplied so every configured provider/model remains available to /model set.
function getInstanceKey(projectPath: string, storageEnabled = false): string {
  return `${projectPath}:${storageEnabled ? "storage" : "chat"}`;
}

export async function spawnServe(projectPath: string, _model?: string, storageEnabled = false): Promise<number> {
  const key = getInstanceKey(projectPath, storageEnabled);
  const existing = instances.get(key);
  if (existing && !existing.exited) return existing.port;
  if (existing?.exited) cleanupInstance(key);

  const port = await findAvailablePort();
  const args = ["serve", "--port", port.toString()];

  // Do not rewrite OPENCODE_CONFIG_CONTENT. OpenCode must receive the user's
  // complete provider configuration unchanged so /api/model can expose the
  // complete catalog (Mimo, 302ai, Google, and every other configured provider).
  const serverPassword = ensureServerPassword();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCODE_PASSWORD: serverPassword,
    OPENCODE_ENABLE_EXA: "1",
  };
  const command = resolveOpencodeCommand(env);

  console.log(`[opencode] Spawning: ${command} ${args.join(" ")}`);
  console.log(`[opencode] Working directory: ${projectPath}`);
  console.log(`[opencode] Storage access: ${storageEnabled ? "ENABLED" : "DISABLED"}`);
  console.log(`[opencode] Agent: PLAN`);
  console.log(`[opencode] Web search: ENABLED (OpenCode websearch + webfetch)`);
  console.log(`[opencode] Provider config: inherited unchanged from normal OpenCode environment`);
  if (googleApiKey) console.log(`[opencode] Google Gemini runtime provider: AVAILABLE`);
  if (apiKey302) console.log(`[opencode] 302.AI runtime provider: AVAILABLE`);

  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: projectPath,
      env,
      stdio: ["inherit", "pipe", "pipe"],
    });
  } catch (error) {
    throw error;
  }

  const instance: ServeInstance = {
    port,
    process: child,
    startTime: Date.now(),
    exited: false,
  };
  instances.set(key, instance);

  let stderrBuffer = "";
  let stdoutBuffer = "";
  let stdoutPending = "";
  let stderrPending = "";

  const redactSensitiveOutput = (value: string): string => {
    let safe = value.replace(/(server password)\\s+\\S+/gi, "$1 [REDACTED]");
    for (const secret of [serverPassword, process.env.OPENCODE_PASSWORD, process.env.OPENCODE_SERVER_PASSWORD]) {
      if (secret) safe = safe.split(secret).join("[REDACTED]");
    }
    return safe;
  };

  const logOutputLine = (stream: "stdout" | "stderr", line: string): void => {
    const safe = redactSensitiveOutput(line);
    if (stream === "stdout") {
      stdoutBuffer = (stdoutBuffer + safe + "\\n").slice(-2000);
      if (safe.trim()) console.log(`[opencode stdout] ${safe.trim()}`);
    } else {
      stderrBuffer = (stderrBuffer + safe + "\\n").slice(-2000);
      if (safe.trim()) console.error(`[opencode stderr] ${safe.trim()}`);
    }
  };

  // Buffer by line so a secret split across multiple stdout/stderr chunks
  // cannot bypass redaction.
  const consumeOutput = (stream: "stdout" | "stderr", chunk: string, flush = false): void => {
    const pending = stream === "stdout" ? stdoutPending : stderrPending;
    const lines = (pending + chunk).split(/\\r?\\n/);
    const remainder = lines.pop() ?? "";
    for (const line of lines) logOutputLine(stream, line);
    if (flush) {
      if (remainder) logOutputLine(stream, remainder);
      if (stream === "stdout") stdoutPending = "";
      else stderrPending = "";
    } else if (stream === "stdout") {
      stdoutPending = remainder;
    } else {
      stderrPending = remainder;
    }
  };

  child.stdout?.on("data", (data) => consumeOutput("stdout", data.toString()));
  child.stderr?.on("data", (data) => consumeOutput("stderr", data.toString()));

  child.on("exit", (code, signal) => {
    consumeOutput("stdout", "", true);
    consumeOutput("stderr", "", true);
    const inst = instances.get(key);
    if (!inst) return;
    inst.exited = true;
    inst.exitCode = code;
    inst.exitSignal = signal;

    const identity = `pid=${child.pid ?? "unknown"} port=${port} project=${projectPath}`;
    const status = `exitCode=${code ?? "null"} signal=${signal ?? "none"}`;
    const output = stderrBuffer.trim() || stdoutBuffer.trim();

    if (code !== 0 || signal !== null) {
      inst.exitError = output || `OpenCode process exited unexpectedly (${status})`;
      console.error(`[opencode] Process exited unexpectedly (${identity}; ${status})${output ? `\n${output}` : ""}`);
    } else {
      console.log(`[opencode] Process exited normally (${identity}; ${status})`);
    }
  });

  child.on("error", (error) => {
    const inst = instances.get(key);
    if (!inst) return;
    inst.exited = true;
    inst.exitError = formatSpawnError(error, command, projectPath);
  });

  return port;
}

export function getPort(projectPath: string, _model?: string, storageEnabled = false): number | undefined {
  return instances.get(getInstanceKey(projectPath, storageEnabled))?.port;
}

export function stopServe(projectPath: string, _model?: string, storageEnabled = false): boolean {
  const key = getInstanceKey(projectPath, storageEnabled);
  const instance = instances.get(key);
  if (!instance) return false;
  instance.process.kill();
  cleanupInstance(key);
  return true;
}

export async function waitForReady(
  port: number,
  timeout = 30000,
  projectPath?: string,
  _model?: string,
  storageEnabled = false,
): Promise<void> {
  const start = Date.now();
  const url = `http://127.0.0.1:${port}/api/info`;
  const key = projectPath ? getInstanceKey(projectPath, storageEnabled) : null;
  let lastStatus: number | null = null;
  let lastError = "";

  while (Date.now() - start < timeout) {
    if (key) {
      const instance = instances.get(key);
      if (instance?.exited) {
        const errorMsg = instance.exitError || `opencode serve exited with code ${instance.exitCode}`;
        cleanupInstance(key);
        throw new Error(`opencode serve failed to start: ${errorMsg}`);
      }
    }

    try {
      const response = await fetch(url, {
        headers: getAuthHeaders(),
        signal: AbortSignal.timeout(1000),
      });
      lastStatus = response.status;
      if (response.ok) return;
      if (response.status === 401 || response.status === 403) {
        const hint = isAuthEnabled()
          ? "credentials were rejected by the opencode server. Verify the configured server credentials."
          : "opencode server requires authentication but credentials are not configured.";
        throw new Error(`opencode serve is running on port ${port} but ${hint}`);
      }
      lastError = `HTTP ${response.status} ${response.statusText}`;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("opencode serve is running on port")) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }

    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }

  throw new Error(
    `Service at port ${port} failed health check within ${timeout}ms (last response: ${lastStatus ?? "none"}; ${lastError || "no response"}).`,
  );
}

export function stopAll(): void {
  for (const [key, instance] of instances) {
    instance.process.kill();
    cleanupInstance(key);
  }
}

export function getAllInstances(): Array<{ key: string; port: number; directory: string }> {
  return Array.from(instances.entries()).map(([key, instance]) => ({ key, port: instance.port, directory: key.slice(0, key.lastIndexOf(":")) }));
}

export function getInstanceState(
  projectPath: string,
  _model?: string,
  storageEnabled = false,
): { exited: boolean; exitCode?: number | null; exitSignal?: NodeJS.Signals | null; exitError?: string } | undefined {
  const instance = instances.get(getInstanceKey(projectPath, storageEnabled));
  if (!instance) return undefined;
  return {
    exited: instance.exited ?? false,
    exitCode: instance.exitCode,
    exitSignal: instance.exitSignal,
    exitError: instance.exitError,
  };
}
