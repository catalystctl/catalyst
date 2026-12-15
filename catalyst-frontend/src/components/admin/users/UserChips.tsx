import { useTranslation } from 'react-i18next';
import { Check, Server, Shield } from 'lucide-react';
import { roleLabel } from '../../../utils/constants';

// ── Role Chip ──
export function RoleChip({ role, selected, onToggle }: { role: { id: string; name: string }; selected: boolean; onToggle: () => void }) {
 const { t } = useTranslation('admin-access');
 return (
 <button
 type="button"
 onClick={onToggle}
 className={`inline-flex h-7 items-center gap-1.5 rounded-sm border px-2.5 text-mini font-medium transition-colors ${
 selected
 ? 'border-primary/30 bg-primary/10 text-primary shadow-sm'
 : 'border-border/30 bg-card text-muted-foreground hover:border-primary/20 hover:text-foreground'
 }`}
 >
 <Shield className={`h-3 w-3 ${selected ? 'text-primary' : ''}`} />
 {selected && <Check className="h-2.5 w-2.5" />}
 {roleLabel(t, role.name)}
 </button>
 );
}

// ── Server Chip ──
export function ServerChip({ server, selected, onToggle }: { server: { id: string; name: string }; selected: boolean; onToggle: () => void }) {
 return (
 <button
 type="button"
 onClick={onToggle}
 className={`inline-flex h-7 items-center gap-1.5 rounded-sm border px-2.5 text-mini font-medium transition-colors ${
 selected
 ? 'border-primary/30 bg-primary/10 text-primary shadow-sm'
 : 'border-border/30 bg-card text-muted-foreground hover:border-primary/20 hover:text-foreground'
 }`}
 >
 <Server className={`h-3 w-3 ${selected ? 'text-primary' : ''}`} />
 {selected && <Check className="h-2.5 w-2.5" />}
 {server.name}
 </button>
 );
}

/** First few names plus a "+N more" line, so the aside stays short. */
export function SummaryList({ names, moreLabel, limit = 5 }: {
 names: string[];
 moreLabel?: (count: number) => string;
 limit?: number;
}) {
 if (names.length === 0) {
 return <p className="text-micro italic text-muted-foreground/70">—</p>;
 }
 return (
 <ul className="space-y-1">
 {names.slice(0, limit).map((name, index) => (
 <li key={`${index}-${name}`} className="flex items-start gap-1.5 text-micro leading-snug text-muted-foreground">
 <span aria-hidden className="mt-1 h-1 w-1 shrink-0 rounded-full bg-primary" />
 <span className="min-w-0">{name}</span>
 </li>
 ))}
 {names.length > limit && moreLabel && (
 <li className="pl-2.5 text-micro text-muted-foreground/70">
 {moreLabel(names.length - limit)}
 </li>
 )}
 </ul>
 );
}

