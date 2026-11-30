import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("serverAuth", () => {
  const originalPassword = process.env.OPENCODE_SERVER_PASSWORD;
  const originalOpenCodePassword = process.env.OPENCODE_PASSWORD;
  const originalUsername = process.env.OPENCODE_SERVER_USERNAME;

  beforeEach(() => {
    delete process.env.OPENCODE_SERVER_PASSWORD;
    delete process.env.OPENCODE_PASSWORD;
    delete process.env.OPENCODE_SERVER_USERNAME;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalPassword === undefined)
      delete process.env.OPENCODE_SERVER_PASSWORD;
    else process.env.OPENCODE_SERVER_PASSWORD = originalPassword;
    if (originalOpenCodePassword === undefined)
      delete process.env.OPENCODE_PASSWORD;
    else process.env.OPENCODE_PASSWORD = originalOpenCodePassword;
    if (originalUsername === undefined)
      delete process.env.OPENCODE_SERVER_USERNAME;
    else process.env.OPENCODE_SERVER_USERNAME = originalUsername;
  });

  describe("when no OpenCode server password is set", () => {
    it("reports auth disabled", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(mod.isAuthEnabled()).toBe(false);
      expect(mod.getAuthToken()).toBeUndefined();
      expect(mod.getAuthHeaders()).toEqual({});
    });

    it("assertNotAuthError is a no-op for non-auth statuses", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(() => mod.assertNotAuthError(200, "ctx")).not.toThrow();
      expect(() => mod.assertNotAuthError(404, "ctx")).not.toThrow();
      expect(() => mod.assertNotAuthError(500, "ctx")).not.toThrow();
    });

    it("assertNotAuthError throws a helpful error when server demands auth but env is not set", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(() =>
        mod.assertNotAuthError(401, "Failed to create session"),
      ).toThrow(/no password is configured/i);
    });

    it("treats an empty OPENCODE_SERVER_PASSWORD as disabled", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "";
      const mod = await import("../services/serverAuth.js");
      expect(mod.isAuthEnabled()).toBe(false);
    });
  });

  describe("when OPENCODE_PASSWORD is set (OpenCode 2.x)", () => {
    beforeEach(() => {
      process.env.OPENCODE_PASSWORD = "v2-secret";
    });

    it("uses the OpenCode 2.x password for Basic auth", async () => {
      const mod = await import("../services/serverAuth.js");
      const expected = Buffer.from("opencode:v2-secret").toString("base64");
      expect(mod.isAuthEnabled()).toBe(true);
      expect(mod.getAuthToken()).toBe(expected);
      expect(mod.getAuthHeaders()).toEqual({ Authorization: `Basic ${expected}` });
    });

    it("prefers OPENCODE_PASSWORD over the legacy variable", async () => {
      process.env.OPENCODE_SERVER_PASSWORD = "legacy-secret";
      const mod = await import("../services/serverAuth.js");
      const expected = Buffer.from("opencode:v2-secret").toString("base64");
      expect(mod.getAuthToken()).toBe(expected);
    });
  });

  describe("ensureServerPassword", () => {
    it("generates one password and makes it available to auth headers", async () => {
      const mod = await import("../services/serverAuth.js");
      const password = mod.ensureServerPassword();
      expect(password).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      expect(process.env.OPENCODE_PASSWORD).toBe(password);
      const expected = Buffer.from(`opencode:${password}`).toString("base64");
      expect(mod.getAuthHeaders()).toEqual({ Authorization: `Basic ${expected}` });
      expect(mod.ensureServerPassword()).toBe(password);
    });
  });

  describe("when OPENCODE_SERVER_PASSWORD is set", () => {
    beforeEach(() => {
      process.env.OPENCODE_SERVER_PASSWORD = "s3cret";
    });

    it("reports auth enabled and builds a Basic token with the default username", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(mod.isAuthEnabled()).toBe(true);

      const expected = Buffer.from("opencode:s3cret").toString("base64");
      expect(mod.getAuthToken()).toBe(expected);
      expect(mod.getAuthHeaders()).toEqual({
        Authorization: `Basic ${expected}`,
      });
    });

    it("uses OpenCode V2's fixed Basic-auth username", async () => {
      process.env.OPENCODE_SERVER_USERNAME = "legacy-custom-user";
      const mod = await import("../services/serverAuth.js");

      const expected = Buffer.from("opencode:s3cret").toString("base64");
      expect(mod.getAuthToken()).toBe(expected);
      expect(mod.getAuthHeaders()).toEqual({
        Authorization: `Basic ${expected}`,
      });
    });

    it("falls back to the default username when OPENCODE_SERVER_USERNAME is empty", async () => {
      process.env.OPENCODE_SERVER_USERNAME = "";
      const mod = await import("../services/serverAuth.js");

      const expected = Buffer.from("opencode:s3cret").toString("base64");
      expect(mod.getAuthToken()).toBe(expected);
    });

    it("assertNotAuthError surfaces a credential-mismatch error on 401", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(() =>
        mod.assertNotAuthError(401, "Failed to create session"),
      ).toThrow(/rejected credentials/i);
    });

    it("assertNotAuthError also surfaces 403 as a credential error", async () => {
      const mod = await import("../services/serverAuth.js");
      expect(() =>
        mod.assertNotAuthError(403, "Failed to send prompt"),
      ).toThrow(/rejected credentials/i);
    });
  });
});
