import { describe, expect, it } from "vitest";
import { isAllowedPanelUrl, resolveConfig } from "../config.js";

describe("resolveConfig", () => {
  it("appends /api when the URL has no suffix", () => {
    const config = resolveConfig({
      CATALYST_URL: "https://panel.example.com/",
      CATALYST_API_KEY: "catalyst_test",
    } as NodeJS.ProcessEnv);
    expect(config.panelBase).toBe("https://panel.example.com");
    expect(config.apiBase).toBe("https://panel.example.com/api");
  });

  it("keeps a trailing /api suffix", () => {
    const config = resolveConfig({
      CATALYST_URL: "https://panel.example.com/api",
      CATALYST_API_KEY: "catalyst_test",
    } as NodeJS.ProcessEnv);
    expect(config.apiBase).toBe("https://panel.example.com/api");
  });

  it("accepts alias env vars", () => {
    const config = resolveConfig({
      CATALYST_PANEL_URL: "https://panel.example.com",
      CATALYST_TOKEN: "catalyst_test",
    } as NodeJS.ProcessEnv);
    expect(config.apiBase).toBe("https://panel.example.com/api");
  });

  it("throws when configuration is missing", () => {
    expect(() => resolveConfig({} as NodeJS.ProcessEnv)).toThrow(/panel URL/i);
    expect(() =>
      resolveConfig({ CATALYST_URL: "https://panel.example.com" } as NodeJS.ProcessEnv),
    ).toThrow(/API key/i);
  });

  it("rejects plaintext HTTP to non-loopback hosts", () => {
    expect(() =>
      resolveConfig({
        CATALYST_URL: "http://panel.example.com",
        CATALYST_API_KEY: "catalyst_test",
      } as NodeJS.ProcessEnv),
    ).toThrow(/https/i);
  });

  it("allows HTTP only on loopback or with CATALYST_ALLOW_INSECURE=1", () => {
    for (const url of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
      expect(
        resolveConfig({ CATALYST_URL: url, CATALYST_API_KEY: "catalyst_test" } as NodeJS.ProcessEnv).panelBase,
      ).toContain("http://");
    }
    expect(
      resolveConfig({
        CATALYST_URL: "http://panel.example.com",
        CATALYST_API_KEY: "catalyst_test",
        CATALYST_ALLOW_INSECURE: "1",
      } as NodeJS.ProcessEnv).apiBase,
    ).toBe("http://panel.example.com/api");
    expect(isAllowedPanelUrl(new URL("http://panel.example.com"))).toBe(false);
  });

  it("rejects embedded credentials and non-http schemes", () => {
    expect(() =>
      resolveConfig({
        CATALYST_URL: "https://user:pass@panel.example.com",
        CATALYST_API_KEY: "catalyst_test",
      } as NodeJS.ProcessEnv),
    ).toThrow(/credentials/i);
    expect(() =>
      resolveConfig({
        CATALYST_URL: "ftp://panel.example.com",
        CATALYST_API_KEY: "catalyst_test",
      } as NodeJS.ProcessEnv),
    ).toThrow(/https/i);
    expect(() =>
      resolveConfig({
        CATALYST_URL: "not a url",
        CATALYST_API_KEY: "catalyst_test",
      } as NodeJS.ProcessEnv),
    ).toThrow(/Invalid panel URL/i);
  });
});
