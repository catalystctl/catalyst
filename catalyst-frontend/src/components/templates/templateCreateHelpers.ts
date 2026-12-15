import type { TemplateImageOption, TemplateVariable } from '../../types/template';

export type VariableDraft = {
 id: string;
 name: string;
 description: string;
 defaultValue: string;
 required: boolean;
 input: TemplateVariable['input'];
 rules: string;
};

export type ImageOptionDraft = TemplateImageOption & { id: string };

export const createDraftId = () =>
 crypto.randomUUID?.() ?? `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const createVariableDraft = (): VariableDraft => ({
 id: createDraftId(),
 name: '',
 description: '',
 defaultValue: '',
 required: false,
 input: 'text',
 rules: '',
});

export const createImageOptionDraft = (option?: Partial<TemplateImageOption>): ImageOptionDraft => ({
 id: createDraftId(),
 name: option?.name ?? '',
 label: option?.label ?? '',
 image: option?.image ?? '',
});

/**
 * Ports declared by an egg's Catalyst `ports` extension.
 *
 * `normalizeTemplateImport` collapses that list to the primary port; a
 * multi-port egg (game + query, RCON) should arrive with its full set seeded in
 * the Ports field instead of only the first entry.
 */
export function eggDeclaredPorts(raw: unknown): number[] {
 const ports = (raw as { ports?: unknown } | null | undefined)?.ports;
 if (!Array.isArray(ports)) return [];
 const parsed = ports
 .map((entry) =>
 entry && typeof entry === 'object'
 ? Number(
 (entry as Record<string, unknown>).port ??
 (entry as Record<string, unknown>).default,
 )
 : Number(entry),
 )
 .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
 return Array.from(new Set(parsed));
}

