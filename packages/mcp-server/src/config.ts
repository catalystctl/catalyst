export interface CatalystConfig {
  panelBase: string;
  apiBase: string;
  apiKey: string;
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Plain HTTP is allowed only for loopback (or an explicit insecure override). */
export function isAllowedPanelUrl(url: URL, allowInsecure = false): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  if (allowInsecure) return true;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): CatalystConfig {
  const rawUrl =
    env.CATALYST_URL ?? env.CATALYST_PANEL_URL ?? env.CATALYST_BASE_URL ?? "";
  const apiKey = env.CATALYST_API_KEY ?? env.CATALYST_TOKEN ?? "";
  if (!rawUrl) {
    throw new Error(
      "Missing panel URL. Set CATALYST_URL (e.g. https://panel.example.com).",
    );
  }
  if (!apiKey) {
    throw new Error(
      "Missing API key. Set CATALYST_API_KEY to a catalyst_... key from Profile > API keys.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(
      `Invalid panel URL "${rawUrl}": expected an absolute https:// URL.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Panel URL must not contain embedded credentials; pass the API key via CATALYST_API_KEY.",
    );
  }
  const allowInsecure = env.CATALYST_ALLOW_INSECURE === "1";
  if (!isAllowedPanelUrl(parsed, allowInsecure)) {
    throw new Error(
      `Insecure panel URL "${parsed.origin}": use https:// (http is allowed only for localhost / 127.0.0.1 / ::1, or set CATALYST_ALLOW_INSECURE=1).`,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Panel URL must not include a query string or fragment.");
  }

  const panelBase = trimTrailingSlashes(parsed.toString());
  const apiBase = panelBase.endsWith("/api")
    ? panelBase
    : `${panelBase}/api`;
  return { panelBase, apiBase, apiKey };
}

export function configSummary(config: CatalystConfig): string {
  const redacted = config.apiKey.length > 12
    ? `${config.apiKey.slice(0, 10)}...${config.apiKey.slice(-4)}`
    : "***";
  return `panel=${config.panelBase} key=${redacted}`;
}
