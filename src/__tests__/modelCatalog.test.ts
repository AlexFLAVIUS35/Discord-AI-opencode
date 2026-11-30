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

import { refreshModelCatalog, resolveCatalogModel } from "../commands/model.js";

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
