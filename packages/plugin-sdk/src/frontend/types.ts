/**
 * Frontend-specific types for Catalyst plugins.
 * Pure types with zero Node.js dependencies — browser-compatible.
 */

export interface FrontendPluginManifest {
  name: string;
  version: string;
  displayName: string;
  description: string;
  author: string;
}

export interface FrontendTabConfig {
  id: string;
  label: string;
  icon?: string;
  component: React.ComponentType<any>;
  location: 'admin' | 'server';
  order?: number;
  requiredPermissions?: string[];
  /**
   * Restrict a server tab to matching game servers. When omitted the tab
   * shows for every server (subject to permissions). A tab with a filter is
   * hidden while the server is still loading (fail closed).
   */
  templateFilter?: {
    /** Regex matched case-insensitively against the template name. */
    namePattern?: string;
    /** Server environment values that must all match (exact, case-insensitive). */
    env?: Record<string, string>;
  };
}

export interface FrontendRouteConfig {
  path: string;
  component: React.ComponentType<any>;
  requiredPermissions?: string[];
}

export interface FrontendComponentSlot {
  slot: string;
  component: React.ComponentType<any>;
  order?: number;
  /**
   * Permissions that gate this component: the host renders it only when the
   * viewer holds one of them — as a global grant, or as a server-scoped grant
   * when the slot is on a server surface. Omit to show it to everyone who can
   * reach the surface at all. Tokens are built-in panel permissions or ids the
   * plugin declares in its manifest's `userPermissions`.
   */
  requiredPermissions?: string[];
}

/** What a frontend plugin module exports. */
export interface FrontendPluginDefinition {
  manifest: FrontendPluginManifest;
  tabs?: FrontendTabConfig[];
  routes?: FrontendRouteConfig[];
  components?: FrontendComponentSlot[];
  /** Called when the plugin is first mounted in the UI. */
  onMount?: () => void | Promise<void>;
  /** Called when the plugin is unmounted from the UI. */
  onUnmount?: () => void | Promise<void>;
}

/** Standard API response envelope from plugin backend routes. */
export interface PluginApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

/** Props passed to a custom error fallback component. */
export interface PluginErrorFallbackProps {
  pluginName: string;
  error: Error;
  resetError: () => void;
}

/** Copy rendered by the built-in error fallback (override via `messages`). */
export interface PluginErrorMessages {
  title?: string;
  genericMessage?: string;
  retry?: string;
}
