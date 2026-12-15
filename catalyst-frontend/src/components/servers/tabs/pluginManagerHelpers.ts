import type { TFunction } from 'i18next';
import { Flame, History, Sparkles, Star, TrendingUp, type LucideIcon } from 'lucide-react';
import { type Variants } from 'motion/react';
import { normalizeVersionId, isStableRelease } from '../../../utils/modManagerUtils';

export const containerVariants = {
 hidden: { opacity: 0 },
 visible: {
 opacity: 1,
 transition: { staggerChildren: 0.04, delayChildren: 0.05 },
 },
};

export const itemVariants: Variants = {
 hidden: { opacity: 0, y: 10 },
 visible: {
 opacity: 1,
 y: 0,
 transition: { type: 'spring', stiffness: 300, damping: 24 },
 },
};

/**
 * Provider icons are proxied through the node and 404 often; without a failure
 * state the browser paints a torn-page glyph. Fall back to the letter tile.
 */

export const RESULTS_PER_PAGE = 12;

/**
 * Stable-first version pick — the single auto-pick rule.
 *
 * Shared by the expanded version picker's pre-selection and the one-click
 * Install on a result card (audit D5), so the quick install always takes the
 * exact version the picker would have chosen: a stable release if the list has
 * one, otherwise the first (newest) entry.
 */

export function pickPreferredVersionId(versionOptions: any[]): string {
  if (!versionOptions.length) return '';
  const preferred =
    versionOptions.find((entry: any) => isStableRelease(entry)) ?? versionOptions[0];
  return normalizeVersionId(preferred) || '';
}

// ── Sort presets (mapped server-side to each provider's native params) ──

export type PluginSortId = 'trending' | 'popular' | 'rating' | 'updated' | 'newest';

export const pluginSortOptions = (
 t: TFunction,
): Array<{ id: PluginSortId; label: string; icon: LucideIcon }> => [
 { id: 'trending', label: t('tabs.plugins.sortOptions.trending', { ns: 'server-tabs' }), icon: Flame },
 { id: 'popular', label: t('tabs.plugins.sortOptions.popular', { ns: 'server-tabs' }), icon: TrendingUp },
 { id: 'rating', label: t('tabs.plugins.sortOptions.rating', { ns: 'server-tabs' }), icon: Star },
 { id: 'updated', label: t('tabs.plugins.sortOptions.updated', { ns: 'server-tabs' }), icon: History },
 { id: 'newest', label: t('tabs.plugins.sortOptions.newest', { ns: 'server-tabs' }), icon: Sparkles },
];

// ── Types ──

export interface Props {
 serverId: string | undefined;
 serverGameVersion?: string;
 pluginManagerConfig: any;
}

// ── Skeleton Loaders ──

export const EMPTY_PLUGIN_PROVIDERS: string[] = [];
