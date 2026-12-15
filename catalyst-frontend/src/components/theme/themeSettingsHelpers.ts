import type { TFunction } from 'i18next';
import { defaultThemeColors } from '../../stores/themeStore';
import type { ThemeColors } from '../../services/api/theme';

// A fixed sample for the format preview, so the admin sees how each option
// prints the same load regardless of which servers exist.
export const CPU_PREVIEW_PERCENT = 260;
export const CPU_PREVIEW_CORES = 4;

import { Layers, Layout, Code2, Wand2, Globe, Palette, Copy, Sparkles } from 'lucide-react';

// ─── Defaults ───

export const DEFAULTS = {
 primaryColor: '#c48d5a',
 secondaryColor: '#5ac4c2',
 accentColor: '#5a5cc4',
 themeColors: { ...defaultThemeColors } satisfies ThemeColors,
} as const;

export type TabId = 'presets' | 'brand' | 'palette' | 'colors' | 'surfaces' | 'layout' | 'manage' | 'advanced';

/**
 * Stable section anchors for deep links (`/admin/theme-settings#<id>`).
 *
 * These ids are a cross-page contract — `SearchPalette` links to them and the
 * docs reference them — so they must not be renamed or reordered casually.
 */
export const THEME_SECTION_IDS = {
  branding: 'branding',
  paletteGenerator: 'palette-generator',
  brandColors: 'brand-colors',
  semanticColors: 'semantic-colors',
  darkSurfaces: 'dark-surfaces',
  lightSurfaces: 'light-surfaces',
  themeMode: 'theme-mode',
  layoutRadius: 'layout-radius',
  customCss: 'custom-css',
  sso: 'sso',
} as const;

export type ThemeSectionId = (typeof THEME_SECTION_IDS)[keyof typeof THEME_SECTION_IDS];

/** Which tab owns each anchored section — a hash has to open its tab first. */
export const SECTION_TAB: Record<ThemeSectionId, TabId> = {
  [THEME_SECTION_IDS.branding]: 'brand',
  [THEME_SECTION_IDS.themeMode]: 'brand',
  [THEME_SECTION_IDS.paletteGenerator]: 'palette',
  [THEME_SECTION_IDS.brandColors]: 'colors',
  [THEME_SECTION_IDS.semanticColors]: 'colors',
  [THEME_SECTION_IDS.darkSurfaces]: 'surfaces',
  [THEME_SECTION_IDS.lightSurfaces]: 'surfaces',
  [THEME_SECTION_IDS.layoutRadius]: 'layout',
  [THEME_SECTION_IDS.customCss]: 'advanced',
  [THEME_SECTION_IDS.sso]: 'advanced',
};

const isSectionId = (value: string): value is ThemeSectionId =>
  Object.prototype.hasOwnProperty.call(SECTION_TAB, value);

/** The section named by `location.hash`, without the `#`. */
export const hashSection = (): ThemeSectionId | null => {
  if (typeof window === 'undefined') return null;
  const id = window.location.hash.replace(/^#/, '');
  return id && isSectionId(id) ? id : null;
};

interface Tab {
 id: TabId;
 icon: React.ComponentType<{ className?: string }>;
}

export const TABS: Tab[] = [
 { id: 'presets', icon: Sparkles },
 { id: 'brand', icon: Globe },
 { id: 'palette', icon: Wand2 },
 { id: 'colors', icon: Palette },
 { id: 'surfaces', icon: Layers },
 { id: 'layout', icon: Layout },
 { id: 'manage', icon: Copy },
 { id: 'advanced', icon: Code2 },
];

/** Tab label for a settings section. */
export function tabLabel(t: TFunction<'admin-system'>, id: TabId): string {
 switch (id) {
 case 'presets': return t('theme.presets');
 case 'brand': return t('theme.brand');
 case 'palette': return t('theme.palette');
 case 'colors': return t('theme.colors');
 case 'surfaces': return t('theme.surfaces');
 case 'layout': return t('theme.layout');
 case 'manage': return t('theme.manage');
 case 'advanced': return t('theme.advanced');
 }
}

/** Preset display name, keyed by preset id. */
export function presetName(t: TFunction<'admin-system'>, id: string): string {
 switch (id) {
 case 'catalyst-teal': return t('theme.presetName.catalystTeal');
 case 'ocean': return t('theme.presetName.ocean');
 case 'sunset': return t('theme.presetName.sunset');
 case 'forest': return t('theme.presetName.forest');
 case 'royal': return t('theme.presetName.royal');
 case 'crimson': return t('theme.presetName.crimson');
 case 'slate-mono': return t('theme.presetName.slateMono');
 case 'neon-nights': return t('theme.presetName.neonNights');
 case 'brutalist': return t('theme.presetName.brutalist');
 default: return id;
 }
}

/** Preset description, keyed by preset id. */
export function presetDescription(t: TFunction<'admin-system'>, id: string): string {
 switch (id) {
 case 'catalyst-teal': return t('theme.presetDescription.catalystTeal');
 case 'ocean': return t('theme.presetDescription.ocean');
 case 'sunset': return t('theme.presetDescription.sunset');
 case 'forest': return t('theme.presetDescription.forest');
 case 'royal': return t('theme.presetDescription.royal');
 case 'crimson': return t('theme.presetDescription.crimson');
 case 'slate-mono': return t('theme.presetDescription.slateMono');
 case 'neon-nights': return t('theme.presetDescription.neonNights');
 case 'brutalist': return t('theme.presetDescription.brutalist');
 default: return id;
 }
}

