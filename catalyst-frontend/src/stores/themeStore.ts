import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { PublicThemeSettings, ThemeColors } from '../services/api/theme';
import type { CpuFormatPreference } from '../utils/cpu';
import { isCpuFormatPreference } from '../utils/cpu';
import { debugLog } from '../lib/debug-log';

type Theme = 'light' | 'dark';

export type ThemePreference = 'panel' | 'light' | 'dark' | 'system';

export interface PersonalColors {
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
}

interface ThemeState {
  theme: Theme;
  themePreference: ThemePreference;
  /**
   * How this user prints CPU readings. 'panel' follows the panel-wide default
   * from ThemeSettings.cpuDisplayFormat, exactly as themePreference 'panel'
   * follows the admin's default theme.
   */
  cpuFormatPreference: CpuFormatPreference;
  personalColors: PersonalColors | null;
  sidebarCollapsed: boolean;
  /** Labelled, full-width navigation instead of the 56px icon rail. */
  navExpanded: boolean;
 serverViewMode: 'card' | 'list';
 themeSettings: PublicThemeSettings | null;
  customCssElement: HTMLStyleElement | null;

  setTheme: (theme: Theme) => void;
  setThemePreference: (pref: ThemePreference) => void;
  setCpuFormatPreference: (pref: CpuFormatPreference) => void;
  setPersonalColors: (colors: PersonalColors | null) => void;
  clearPersonalTheme: () => void;
  setServerViewMode: (mode: 'card' | 'list') => void;
  toggleSidebar: () => void;
  toggleNav: () => void;
  setThemeSettings: (settings: PublicThemeSettings, customCss?: string | null) => void;
  applyTheme: (ignorePersonal?: boolean) => void;
  previewColors: (overrides: {
    primaryColor?: string;
    secondaryColor?: string;
    accentColor?: string;
    themeColors?: ThemeColors;
  }) => void;
  cancelPreview: () => void;
  injectCustomCss: (css: string | null) => void;
}

const defaultThemeSettings: PublicThemeSettings = {
  panelName: 'Catalyst',
  logoUrl: null,
  faviconUrl: null,
  defaultTheme: 'dark',
  cpuDisplayFormat: 'cores',
  enabledThemes: ['light', 'dark'],
  primaryColor: '#ff3d7f',
  secondaryColor: '#252b35',
  accentColor: '#ff3d7f',
};

export const defaultThemeColors: ThemeColors = {
  successColor: '#3fcf8e',
  warningColor: '#ffb020',
  dangerColor: '#ff5a5a',
  infoColor: '#6fa8ff',
  darkBackground: '#0e1116',
  darkForeground: '#e9edf2',
  darkCard: '#161a21',
  darkSurface1: '#1d222b',
  darkSurface2: '#232a35',
  darkSurface3: '#2b3442',
  darkBorder: '#2b323d',
  darkMuted: '#939dac',
  darkMutedBackground: '#1d222b',
  darkPopover: '#161a21',
  darkInput: '#2b323d',
  lightBackground: '#f0f3f7',
  lightForeground: '#161c24',
  lightCard: '#fcfdff',
  lightSurface1: '#fcfdff',
  lightSurface2: '#e9edf3',
  lightSurface3: '#d5dae2',
  lightBorder: '#d5dae2',
  lightMuted: '#5f6a78',
  lightMutedBackground: '#e9edf3',
  lightPopover: '#fcfdff',
  lightInput: '#d5dae2',
  ringColor: '#ff3d7f',
  borderRadius: '0.25rem',
};

export const THEME_CACHE_KEY = 'catalyst-theme-cache-v1';
export const CUSTOM_CSS_ELEMENT_ID = 'catalyst-custom-css';
/** The icon index.html ships with; restored when the custom favicon is cleared. */
export const DEFAULT_FAVICON_HREF = '/favicon.ico';
const MAX_CUSTOM_CSS_CHARS = 100_000;

interface CachedTheme {
  theme: Theme;
  settings: PublicThemeSettings;
  customCss: string | null;
  cssVars: Record<string, string>;
  savedAt: number;
}

function sanitizeCustomCss(css: string | null | undefined): string | null {
  if (!css || !css.trim()) return null;
  let safe = css.trim().slice(0, MAX_CUSTOM_CSS_CHARS);
  safe = safe
    .replace(/expression\s*\(/gi, '/*blocked*/(')
    .replace(/behavior\s*:/gi, '/*blocked*/:')
    .replace(/-moz-binding\s*:/gi, '/*blocked*/:')
    .replace(/javascript\s*:/gi, '/*blocked*/:')
    .replace(/@import\b/gi, '/*blocked-import*/');
  return safe || null;
}

function resolveThemeName(
  explicitChoice: string | null | undefined,
  defaultTheme: string | null | undefined,
): Theme {
  if (explicitChoice === 'light' || explicitChoice === 'dark') return explicitChoice;
  if (defaultTheme === 'light' || defaultTheme === 'dark') return defaultTheme;
  if (defaultTheme === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

function readPersistedThemeChoice(): Theme | null {
  try {
    const raw = localStorage.getItem('catalyst-theme');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { state?: { theme?: unknown } };
    return parsed?.state?.theme === 'light' || parsed?.state?.theme === 'dark'
      ? parsed.state.theme
      : null;
  } catch {
    return null;
  }
}

function readPersistedThemePreference(): ThemePreference | null {
  try {
    const raw = localStorage.getItem('catalyst-theme');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { state?: { themePreference?: unknown } };
    const pref = parsed?.state?.themePreference;
    return pref === 'panel' || pref === 'light' || pref === 'dark' || pref === 'system' ? pref : null;
  } catch {
    return null;
  }
}

function readPersistedPersonalColors(): PersonalColors | null {
  try {
    const raw = localStorage.getItem('catalyst-theme');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { state?: { personalColors?: unknown } };
    const pc = parsed?.state?.personalColors as Record<string, unknown> | null | undefined;
    if (!pc || typeof pc !== 'object') return null;
    const out: PersonalColors = {};
    for (const key of ['primaryColor', 'secondaryColor', 'accentColor'] as const) {
      const v = pc[key];
      if (typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v)) out[key] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

function resolveEffectiveTheme(
  preference: ThemePreference | null | undefined,
  adminDefault: string | null | undefined,
  fallback: Theme,
): Theme {
  if (preference === 'light' || preference === 'dark') return preference;
  if (preference === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  // 'panel' or unset — follow the admin default; fall back to the stored effective theme.
  if (adminDefault === 'light' || adminDefault === 'dark') return adminDefault;
  if (adminDefault === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return fallback;
}

export function readThemeCache(): CachedTheme | null {
  try {
    const raw = localStorage.getItem(THEME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedTheme>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.theme !== 'light' && parsed.theme !== 'dark') return null;
    if (!parsed.settings || typeof parsed.settings !== 'object') return null;
    if (!parsed.cssVars || typeof parsed.cssVars !== 'object') return null;
    return {
      theme: parsed.theme,
      settings: parsed.settings as PublicThemeSettings,
      customCss: typeof parsed.customCss === 'string' ? parsed.customCss : null,
      cssVars: parsed.cssVars as Record<string, string>,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeThemeCache(entry: Omit<CachedTheme, 'savedAt'>): void {
  try {
    const payload: CachedTheme = { ...entry, savedAt: Date.now() };
    localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Storage full or unavailable — theme still applies for this session.
  }
}

// Synchronous pre-paint apply for startup (main.tsx + index.html boot).
// Reads only localStorage + DOM, never the store, so it runs before React.
export function preApplyCachedTheme(): boolean {
  try {
    const cached = readThemeCache();
    if (!cached) return false;
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(cached.theme);
    for (const [name, value] of Object.entries(cached.cssVars)) {
      root.style.setProperty(name, value);
    }
    const existing = document.getElementById(CUSTOM_CSS_ELEMENT_ID);
    if (existing?.parentNode) existing.parentNode.removeChild(existing);
    if (cached.customCss) {
      const style = document.createElement('style');
      style.id = CUSTOM_CSS_ELEMENT_ID;
      style.textContent = cached.customCss;
      document.head.appendChild(style);
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Pure color utilities ───

function hexToHSL(hex: string): string {
  hex = hex.replace('#', '');
  const r = parseInt(hex.substring(0, 2), 16) / 255;
  const g = parseInt(hex.substring(2, 4), 16) / 255;
  const b = parseInt(hex.substring(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }
  }

  h = Math.round(h * 360);
  s = Math.round(s * 100);
  const lPercent = Math.round(l * 100);
  return `${h} ${s}% ${lPercent}%`;
}

function mutedVariant(hsl: string): string {
  return `${hsl} / 0.15`;
}

function generateColorScale(baseHSL: string): Record<string, string> {
  const [h, s, l] = baseHSL.split(' ');
  const hue = parseInt(h);
  const sat = parseInt(s);
  const baseLightness = parseInt(l);
  return {
    '50': `${hue} ${Math.min(sat + 10, 100)}% 95%`,
    '100': `${hue} ${Math.min(sat + 10, 100)}% 90%`,
    '200': `${hue} ${Math.min(sat + 5, 100)}% 80%`,
    '300': `${hue} ${sat}% 70%`,
    '400': `${hue} ${sat}% 60%`,
    '500': baseHSL,
    '600': `${hue} ${sat}% ${Math.max(baseLightness - 10, 20)}%`,
    '700': `${hue} ${Math.min(sat + 5, 100)}% ${Math.max(baseLightness - 20, 15)}%`,
    '800': `${hue} ${Math.min(sat + 10, 100)}% ${Math.max(baseLightness - 30, 10)}%`,
    '900': `${hue} ${Math.min(sat + 15, 100)}% ${Math.max(baseLightness - 40, 5)}%`,
  };
}

export function contrastForeground(hex: string): string {
  const channels = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1].match(/.{2}/g)?.map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  if (!channels) return '0 0% 100%';
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  // Compare actual WCAG contrast against near-black ink and white. HSL
  // lightness gives white text on saturated greens and reds that fails 4.5:1.
  const inkLuminance = 0.0086; // #171717, the 9% ink token below
  return (luminance + 0.05) / (inkLuminance + 0.05) >= 1.05 / (luminance + 0.05)
    ? '0 0% 9%'
    : '0 0% 100%';
}

// ─── Pure DOM application (no store dependency) ───
// Build the variable map first so startup can cache + replay it pre-paint.

function buildThemeCssVars(
  theme: Theme,
  primaryColor: string,
  secondaryColor: string,
  accentColor: string,
  colors: ThemeColors,
): Record<string, string> {
  const vars: Record<string, string> = {};
  const set = (name: string, value: string) => {
    vars[name] = value;
  };

  const primaryHSL = hexToHSL(primaryColor);
  const primaryScale = generateColorScale(primaryHSL);
  set('--primary', primaryHSL);
  // Tinted primary surfaces (`bg-primary-muted`, `--primary-muted`) must follow
  // the same hue as `--primary`; without this they fell back to the shipped
  // magenta while their text used the themed primary.
  set('--primary-muted', mutedVariant(primaryHSL));
  for (const [shade, value] of Object.entries(primaryScale)) {
    set(`--primary-${shade}`, value);
  }
  set('--primary-foreground', contrastForeground(primaryColor));

  const secondaryHSL = hexToHSL(secondaryColor);
  set('--secondary', secondaryHSL);
  set('--secondary-foreground', contrastForeground(secondaryColor));

  const accentHSL = hexToHSL(accentColor);
  set('--accent', accentHSL);
  set('--accent-foreground', contrastForeground(accentColor));
  set('--ring', colors.ringColor ? hexToHSL(colors.ringColor) : primaryHSL);

  const semanticKeys: (keyof ThemeColors)[] = ['successColor', 'warningColor', 'dangerColor', 'infoColor'];
  const cssVarMap: Record<string, string> = {
    successColor: 'success',
    warningColor: 'warning',
    dangerColor: 'danger',
    infoColor: 'info',
  };
  let dangerHex: string | null = null;
  for (const key of semanticKeys) {
    const hex = colors[key];
    if (!hex) continue;
    const hsl = hexToHSL(hex);
    const varName = cssVarMap[key];
    set(`--${varName}`, hsl);
    set(`--${varName}-muted`, mutedVariant(hsl));
    if (key === 'dangerColor') {
      set('--destructive', hsl);
      dangerHex = hex;
    }
    if (key === 'successColor' || key === 'infoColor') {
      set(`--${varName}-foreground`, contrastForeground(hex));
    }
  }
  const isDark = theme === 'dark';
  if (colors.warningColor) set('--warning-foreground', contrastForeground(colors.warningColor));
  const bgKey = isDark ? 'darkBackground' : 'lightBackground';
  const fgKey = isDark ? 'darkForeground' : 'lightForeground';
  const cardKey = isDark ? 'darkCard' : 'lightCard';
  const borderKey = isDark ? 'darkBorder' : 'lightBorder';
  const mutedKey = isDark ? 'darkMuted' : 'lightMuted';
  const mutedBgKey = isDark ? 'darkMutedBackground' : 'lightMutedBackground';
  const popoverKey = isDark ? 'darkPopover' : 'lightPopover';
  const inputKey = isDark ? 'darkInput' : 'lightInput';
  const s1Key = isDark ? 'darkSurface1' : 'lightSurface1';
  const s2Key = isDark ? 'darkSurface2' : 'lightSurface2';
  const s3Key = isDark ? 'darkSurface3' : 'lightSurface3';

  if (colors[bgKey]) {
    set('--background', hexToHSL(colors[bgKey]));
    set('--surface-0', hexToHSL(colors[bgKey]));
  }
  if (colors[fgKey]) set('--foreground', hexToHSL(colors[fgKey]));
  if (colors[cardKey]) {
    set('--card', hexToHSL(colors[cardKey]));
    set('--card-foreground', hexToHSL(colors[fgKey] || (isDark ? '#fafafa' : '#09090b')));
  }
  if (colors[borderKey]) {
    set('--border', hexToHSL(colors[borderKey]));
  }
  if (colors[inputKey]) {
    set('--input', hexToHSL(colors[inputKey]));
  } else if (colors[borderKey]) {
    set('--input', hexToHSL(colors[borderKey]));
  }
  if (colors[s1Key]) set('--surface-1', hexToHSL(colors[s1Key]));
  if (colors[s2Key]) {
    set('--surface-2', hexToHSL(colors[s2Key]));
  }
  // Muted background is its own token now; fall back to surface-2 for older saved themes.
  if (colors[mutedBgKey]) {
    set('--muted', hexToHSL(colors[mutedBgKey]));
  } else if (colors[s2Key]) {
    set('--muted', hexToHSL(colors[s2Key]));
  }
  if (colors[s3Key]) set('--surface-3', hexToHSL(colors[s3Key]));
  if (colors[mutedKey]) {
    set('--muted-foreground', hexToHSL(colors[mutedKey]));
  }

  const fallbackBg = isDark ? '#09090b' : '#ffffff';
  const fallbackFg = isDark ? '#fafafa' : '#09090b';
  set('--popover', hexToHSL(colors[popoverKey] || colors[cardKey] || colors[bgKey] || fallbackBg));
  set('--popover-foreground', hexToHSL(colors[fgKey] || fallbackFg));
  const dangerFg = dangerHex ? contrastForeground(dangerHex) : contrastForeground(isDark ? '#ffadad' : '#d62727');
  set('--destructive-foreground', dangerFg);
  set('--danger-foreground', dangerFg);

  if (colors.borderRadius) {
    set('--radius', colors.borderRadius);
  }

  set('--signal-bright', accentHSL);
  set('--signal-muted', mutedVariant(primaryHSL));
  // Back-compat aliases (deprecated): nothing in the panel reads these anymore,
  // but custom CSS / plugins may. Remove in v2.
  set('--accent-teal', primaryHSL);
  set('--accent-teal-light', accentHSL);
  set('--accent-teal-muted', mutedVariant(primaryHSL));

  const sonnerBg = colors[cardKey] || colors[s1Key] || fallbackBg;
  set('--sonner-background', `hsl(${hexToHSL(sonnerBg)})`);
  return vars;
}

function applyThemeToDOM(
  theme: Theme,
  primaryColor: string,
  secondaryColor: string,
  accentColor: string,
  colors: ThemeColors,
): Record<string, string> {
  const vars = buildThemeCssVars(theme, primaryColor, secondaryColor, accentColor, colors);
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
  return vars;
}

// ─── RAF-batched preview ───
// When the user drags a colour picker, onChange fires ~60 times/sec.
// Without batching each call runs ~35 style.setProperty() writes
// synchronously, which forces layout thrashing and jank.
// Instead we stash the latest values and flush once per animation frame.

let previewRafId: number | null = null;
let pendingPreview: Partial<{
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  themeColors: ThemeColors;
}> | null = null;

function schedulePreview(getState: () => ThemeState) {
  const { themeSettings } = getState();
  const base = themeSettings || defaultThemeSettings;

  pendingPreview = {
    primaryColor: pendingPreview?.primaryColor ?? base.primaryColor,
    secondaryColor: pendingPreview?.secondaryColor ?? base.secondaryColor,
    accentColor: pendingPreview?.accentColor ?? base.accentColor,
    themeColors: pendingPreview?.themeColors ?? (base.themeColors || defaultThemeColors),
  };

  if (previewRafId !== null) return; // already scheduled

  previewRafId = requestAnimationFrame(() => {
    previewRafId = null;
    const data = pendingPreview;
    pendingPreview = null;
    if (!data) return;
    const currentTheme = getState().theme;
    const {
      primaryColor = base.primaryColor,
      secondaryColor = base.secondaryColor,
      accentColor = base.accentColor,
      themeColors = base.themeColors || defaultThemeColors,
    } = data;
    applyThemeToDOM(currentTheme, primaryColor, secondaryColor, accentColor, themeColors);
  });
}

/** Call when the user is *done* editing (save / reset) to flush immediately. */
function flushPreview() {
  if (previewRafId !== null) {
    cancelAnimationFrame(previewRafId);
    previewRafId = null;
  }
  pendingPreview = null;
}

function initialThemePreference(): ThemePreference {
  if (typeof window === 'undefined') return 'panel';
  const pref = readPersistedThemePreference();
  if (pref) return pref;
  // Migrate legacy installs: an explicit stored light/dark choice becomes an explicit preference.
  const legacy = readPersistedThemeChoice();
  if (legacy === 'light' || legacy === 'dark') return legacy;
  return 'panel';
}

function initialPersonalColors(): PersonalColors | null {
  if (typeof window === 'undefined') return null;
  return readPersistedPersonalColors();
}

/**
 * The CPU format preference is persisted next to the theme preference so the
 * first authenticated render (and an unauthenticated one) already uses it.
 * An unrecognised stored value falls back to 'panel'.
 */
function initialCpuFormatPreference(): CpuFormatPreference {
  if (typeof window === 'undefined') return 'panel';
  try {
    const raw = localStorage.getItem('catalyst-theme');
    if (!raw) return 'panel';
    const parsed = JSON.parse(raw) as { state?: { cpuFormatPreference?: unknown } };
    const pref = parsed?.state?.cpuFormatPreference;
    return isCpuFormatPreference(pref) ? pref : 'panel';
  } catch {
    return 'panel';
  }
}

function initialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  const persisted = readPersistedThemeChoice();
  if (persisted) return persisted;
  const cached = readThemeCache();
  if (cached) return resolveThemeName(null, cached.settings.defaultTheme);
  return 'dark';
}

function initialThemeSettings(): PublicThemeSettings | null {
  if (typeof window === 'undefined') return null;
  return readThemeCache()?.settings ?? null;
}

// ─── Store ───

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      theme: initialTheme(),
      themePreference: initialThemePreference(),
      cpuFormatPreference: initialCpuFormatPreference(),
      personalColors: initialPersonalColors(),
      sidebarCollapsed: false,
      navExpanded: true,
      serverViewMode: 'card' as const,
      themeSettings: initialThemeSettings(),
      customCssElement: null,

      setTheme: (theme) => {
        // Sidebar toggle and other direct theme switches are personal —
        // they set an explicit preference without touching the admin default.
        set({ theme, themePreference: theme });
        get().applyTheme();
      },

      setThemePreference: (pref) => {
        const { themeSettings, theme } = get();
        const adminDefault = (themeSettings || defaultThemeSettings).defaultTheme;
        const resolved = resolveEffectiveTheme(pref, adminDefault, theme);
        set({ themePreference: pref, theme: resolved });
        get().applyTheme();
      },

      // Rendering only — no theme re-application needed; every CPU surface
      // subscribes to this slice and re-renders.
      setCpuFormatPreference: (pref) => set({ cpuFormatPreference: pref }),

      setPersonalColors: (colors) => {
        const cleaned: PersonalColors | null = (() => {
          if (!colors) return null;
          const out: PersonalColors = {};
          for (const key of ['primaryColor', 'secondaryColor', 'accentColor'] as const) {
            const v = colors[key];
            if (typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v)) out[key] = v;
          }
          return Object.keys(out).length > 0 ? out : null;
        })();
        set({ personalColors: cleaned });
        get().applyTheme();
      },

      clearPersonalTheme: () => {
        const { themeSettings, theme } = get();
        const adminDefault = (themeSettings || defaultThemeSettings).defaultTheme;
        const resolved = resolveEffectiveTheme('panel', adminDefault, theme);
        set({ personalColors: null, themePreference: 'panel', theme: resolved });
        get().applyTheme();
      },

      setServerViewMode: (mode) => set({ serverViewMode: mode }),

      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      toggleNav: () => set((state) => ({ navExpanded: !state.navExpanded })),

      setThemeSettings: (settings, customCss) => {
        flushPreview();
        debugLog('[themeStore] setThemeSettings called, customCss length:', customCss?.length ?? 0);
        const hadCache = readThemeCache() !== null;
        const hadChoice = readPersistedThemeChoice() !== null;
        const pref = get().themePreference;
        // Only follow the admin default when this browser hasn't chosen its own mode.
        if (!hadCache && !hadChoice && (!pref || pref === 'panel')) {
          const resolved = resolveThemeName(null, settings.defaultTheme);
          if (resolved !== get().theme) set({ theme: resolved });
        } else if (pref && pref !== 'panel') {
          const resolved = resolveEffectiveTheme(pref, settings.defaultTheme, get().theme);
          if (resolved !== get().theme) set({ theme: resolved });
        }
        set({ themeSettings: settings });
        get().applyTheme();
        if (customCss !== undefined) {
          get().injectCustomCss(customCss);
        }
      },

      injectCustomCss: (css) => {
        const { customCssElement } = get();
        debugLog('[themeStore] injectCustomCss called, css length:', css?.length ?? 0);

        if (customCssElement && customCssElement.parentNode) {
          customCssElement.parentNode.removeChild(customCssElement);
        }
        const orphaned = document.getElementById(CUSTOM_CSS_ELEMENT_ID);
        if (orphaned && orphaned.parentNode) {
          orphaned.parentNode.removeChild(orphaned);
        }
        const safeCss = sanitizeCustomCss(css);
        if (safeCss) {
          const style = document.createElement('style');
          style.id = CUSTOM_CSS_ELEMENT_ID;
          style.textContent = safeCss;
          document.head.appendChild(style);
          set({ customCssElement: style });
        } else {
          set({ customCssElement: null });
        }
        const existing = readThemeCache();
        if (existing) {
          writeThemeCache({ ...existing, customCss: safeCss });
        }
      },

      applyTheme: (ignorePersonal) => {
        flushPreview();
        const { themePreference, personalColors, themeSettings } = get();
        const settings = themeSettings || defaultThemeSettings;
        const colors = settings.themeColors || defaultThemeColors;

        // Effective mode: personal preference wins unless the caller previews the panel default.
        const storedTheme = get().theme;
        const effectiveTheme =
          ignorePersonal || !themePreference || themePreference === 'panel'
            ? ignorePersonal
              ? resolveEffectiveTheme('panel', settings.defaultTheme, storedTheme)
              : storedTheme
            : resolveEffectiveTheme(themePreference, settings.defaultTheme, storedTheme);
        if (effectiveTheme !== storedTheme) set({ theme: effectiveTheme });

        // A fresh install has no ThemeSettings row, so the public endpoint
        // returns null colors; fall back to the shipped palette instead of
        // feeding null into hexToHSL (which crashed the whole app).
        const primary = (!ignorePersonal && personalColors?.primaryColor) || settings.primaryColor || defaultThemeSettings.primaryColor;
        const secondary = (!ignorePersonal && personalColors?.secondaryColor) || settings.secondaryColor || defaultThemeSettings.secondaryColor;
        const accent = (!ignorePersonal && personalColors?.accentColor) || settings.accentColor || defaultThemeSettings.accentColor;

        const cssVars = applyThemeToDOM(effectiveTheme, primary, secondary, accent, colors);
        const cached = readThemeCache();
        writeThemeCache({
          theme: effectiveTheme,
          settings,
          customCss: cached?.customCss ?? sanitizeCustomCss(settings.customCss) ?? null,
          cssVars,
        });

        document.title = settings.panelName;
        // The theme form saves a cleared favicon as null. Fall back to the
        // shipped icon instead of leaving the current document's link pointing
        // at the removed favicon (it survived until a reload otherwise).
        const faviconHref = settings.faviconUrl || DEFAULT_FAVICON_HREF;
        let favicon = document.querySelector("link[rel~='icon']") as HTMLLinkElement | null;
        if (!favicon) {
          favicon = document.createElement('link');
          favicon.rel = 'icon';
          document.head.appendChild(favicon);
        }
        favicon.href = faviconHref;
      },

      /**
       * Schedule a live-preview DOM update, batched via requestAnimationFrame.
       * Rapid calls (e.g. dragging a colour picker) coalesce into a single
       * paint-frame write, eliminating jank.
       */
      previewColors: (overrides) => {
        if (overrides.primaryColor !== undefined) {
          if (!pendingPreview) pendingPreview = null as any;
          pendingPreview = { ...pendingPreview, primaryColor: overrides.primaryColor };
        }
        if (overrides.secondaryColor !== undefined) {
          if (!pendingPreview) pendingPreview = null as any;
          pendingPreview = { ...pendingPreview, secondaryColor: overrides.secondaryColor };
        }
        if (overrides.accentColor !== undefined) {
          if (!pendingPreview) pendingPreview = null as any;
          pendingPreview = { ...pendingPreview, accentColor: overrides.accentColor };
        }
        if (overrides.themeColors) {
          if (!pendingPreview) pendingPreview = null as any;
          pendingPreview = { ...pendingPreview, themeColors: overrides.themeColors };
        }
        schedulePreview(get);
      },

      /** Cancel any pending preview frame (used before applyTheme / save). */
      cancelPreview: () => {
        flushPreview();
      },
    }),
    {
      name: 'catalyst-theme',
      partialize: (state) => ({
        theme: state.theme,
        themePreference: state.themePreference,
        cpuFormatPreference: state.cpuFormatPreference,
        personalColors: state.personalColors,
        sidebarCollapsed: state.sidebarCollapsed,
        navExpanded: state.navExpanded,
        serverViewMode: state.serverViewMode,
      }),
    }
  )
);
