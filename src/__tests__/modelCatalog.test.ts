import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getModelCatalog: vi.fn(() => []),
  setModelCatalog: vi.fn(),
  getAllInstances: vi.fn(() => [{ key: "/workspace:chat", port: 14097, directory: "/workspace" }]),
  assertNotAuthError: vi.fn(),
}));

vi.mock("../services/dataStore.js", () => ({
  getModelCatalog: mocks.getModelCatalog,
  setModelCatalog: mocks.setModelCatalog,
}));

vi.mock("../services/serveManager.js", () => ({
  getAllInstances: mocks.getAllInstances,
}));

vi.mock("../services/serverAuth.js", () => ({
  getAuthHeaders: () => ({}),
  assertNotAuthError: mocks.assertNotAuthError,
}));

import { refreshModelCatalog, resolveCatalogModel, resolveModelForInstance } from "../commands/model.js";

describe("OpenCode v2 model catalog", () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", mockFetch);
    mockFetch.mockReset();
    mocks.getModelCatalog.mockReturnValue([]);
    mocks.setModelCatalog.mockClear();
    mocks.getAllInstances.mockReturnValue([
      { key: "/workspace:chat", port: 14097, directory: "/workspace" },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("only exposes preserved Google IDs that OpenCode actually reports as enabled", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        location: { directory: "/workspace" },
        data: [
          { providerID: "google", modelID: "gemini-3.1-flash-lite", enabled: true, capabilities: { input: ["text"] } },
          { providerID: "google", modelID: "gemini-2.5-pro", enabled: false, capabilities: { input: ["text"] } },
          { providerID: "anthropic", modelID: "claude-sonnet-test", enabled: true, capabilities: { input: ["text", "image"] } },
        ],
      }),
    });

    const models = await refreshModelCatalog();

    expect(models.map(model => model.id)).toEqual([
      "anthropic/claude-sonnet-test",
      "google/gemini-3.1-flash-lite",
    ]);
    expect(resolveCatalogModel("google/gemini-3.1-flash-lite")).toEqual({
      providerID: "google",
      id: "gemini-3.1-flash-lite",
    });
    expect(resolveCatalogModel("google/gemini-2.5-pro")).toBeNull();
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/model?location%5Bdirectory%5D=%2Fworkspace"),
      expect.objectContaining({ headers: {} }),
    );
  });

  it("validates against the exact OpenCode server and directory", async () => {
    mocks.getAllInstances.mockReturnValue([
      { key: "/other-workspace:chat", port: 14097, directory: "/other-workspace" },
      { key: "/workspace-b:chat", port: 14123, directory: "/workspace-b" },
    ]);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          { providerID: "opencode", modelID: "mimo-v2.6-flash-free", enabled: true, capabilities: { input: ["text"] } },
        ],
      }),
    });

    await expect(
      resolveModelForInstance(14123, "/workspace-b", "opencode/mimo-v2.6-flash-free"),
    ).resolves.toEqual({ providerID: "opencode", id: "mimo-v2.6-flash-free" });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("http://127.0.0.1:14123/api/model?location%5Bdirectory%5D=%2Fworkspace-b"),
      expect.objectContaining({ headers: {} }),
    );
  });

  it("selects low reasoning only when the exact model exposes that variant", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          {
            providerID: "openai",
            modelID: "gpt-test",
            enabled: true,
            capabilities: { input: ["text"] },
            variants: [{ id: "low" }, { id: "high" }],
          },
        ],
      }),
    });

    await expect(
      resolveModelForInstance(14123, "/workspace-b", "openai/gpt-test", "low"),
    ).resolves.toEqual({ providerID: "openai", id: "gpt-test", variant: "low" });
  });

  it("does not force a reasoning variant that the selected model does not expose", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          {
            providerID: "google",
            modelID: "gemini-test",
            enabled: true,
            capabilities: { input: ["text"] },
            variants: [{ id: "default" }, { id: "thinking" }],
          },
        ],
      }),
    });

    await expect(
      resolveModelForInstance(14123, "/workspace-b", "google/gemini-test", "low"),
    ).resolves.toEqual({ providerID: "google", id: "gemini-test" });
  });

  it("retries an empty provider catalog until the selected model appears", async () => {
    vi.useFakeTimers();
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { providerID: "opencode", modelID: "mimo-v2.6-flash-free", enabled: true, capabilities: { input: ["text"] } },
          ],
        }),
      });

    const pending = resolveModelForInstance(14123, "/workspace-b", "opencode/mimo-v2.6-flash-free");
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({ providerID: "opencode", id: "mimo-v2.6-flash-free" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("stops after bounded retries when the exact server never reports the model", async () => {
    vi.useFakeTimers();
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [] }),
    });

    const pending = resolveModelForInstance(14123, "/workspace-b", "opencode/mimo-v2.6-flash-free");
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("http://127.0.0.1:14123/api/model?location%5Bdirectory%5D=%2Fworkspace-b"),
      expect.objectContaining({ headers: {} }),
    );
  });

  it("removes a previously supported ID when it disappears from the live catalog", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { providerID: "google", modelID: "gemini-2.5-flash", enabled: true, capabilities: { input: ["text"] } },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { providerID: "anthropic", modelID: "claude-sonnet-test", enabled: true, capabilities: { input: ["text"] } },
          ],
        }),
      });

    await refreshModelCatalog();
    expect(resolveCatalogModel("google/gemini-2.5-flash")).not.toBeNull();

    const models = await refreshModelCatalog();
    expect(models.map(model => model.id)).toEqual(["anthropic/claude-sonnet-test"]);
    expect(resolveCatalogModel("google/gemini-2.5-flash")).toBeNull();
  });
});
