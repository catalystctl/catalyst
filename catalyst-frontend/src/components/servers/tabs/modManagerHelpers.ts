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
 * Provider logos are proxied through the node and 404 often; without a failure
 * state the browser paints a torn-page glyph. Fall back to the game tile.
 */

export const RESULTS_PER_PAGE = 12;

/**
 * Stable-first version pick — the single auto-pick rule.
 *
 * The detail picker pre-selects a version for the expanded project, and the
 * one-click Install on a result card must land on that same version without
 * the user opening the picker first (audit D5: installing a mod was 6 clicks).
 * Both paths call this, so "the version the picker would have chosen" and "the
 * version the quick install takes" cannot drift apart.
 *
 * Prefer a stable release, otherwise the first entry of the already
 * game-version-filtered, newest-first list.
 */

export function pickPreferredVersionId(
  versionOptions: any[],
  fallbackOptions: any[] = [],
): string {
  const list = versionOptions.length ? versionOptions : fallbackOptions;
  if (!list.length) return '';
  const preferred =
    list.find((entry: any) => isStableRelease(entry)) ?? list[0];
  return normalizeVersionId(preferred) || '';
}

// ── Types ──

export type ModManagerTarget = 'mods' | 'datapacks' | 'modpacks';
/** Empty string = provider default (relevance when searching, downloads when browsing). */

export type ModManagerSort = '' | 'relevance' | 'downloads' | 'follows' | 'newest' | 'updated';

export type ModManagerProviderOption = {
 key: string;
 providerId: string;
 game?: string;
 label: string;
 targets: ModManagerTarget[];
};

export const defaultModManagerTargets: ModManagerTarget[] = [
 'mods',
 'datapacks',
 'modpacks',
];

export const normalizeModManagerTarget = (
 value: unknown,
): ModManagerTarget | null => {
 if (typeof value !== 'string') return null;
 const normalized = value.trim().toLowerCase();
 if (
 normalized === 'mods' ||
 normalized === 'datapacks' ||
 normalized === 'modpacks'
 ) {
 return normalized;
 }
 return null;
};

export const normalizeModManagerTargets = (value: unknown): ModManagerTarget[] => {
 if (!Array.isArray(value)) return [];
 const targets = value
 .map((entry) => normalizeModManagerTarget(entry))
 .filter((entry): entry is ModManagerTarget => Boolean(entry));
 return Array.from(new Set(targets));
};

export interface Props {
 serverId: string | undefined;
 serverGameVersion?: string;
 modManagerConfig: any;
}

// ── Skeleton Loaders ──
