import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { BracketLabel } from '../../components/deck/primitives';
import { RotateCcw } from 'lucide-react';

// ─── Color Picker ───

export function ColorPicker({
 label,
 description,
 value,
 onChange,
 icon: Icon,
 compact = false,
}: {
 label: string;
 description?: string;
 value: string;
 onChange: (v: string) => void;
 icon?: React.ComponentType<{ className?: string }>;
 compact?: boolean;
}) {
 const id = useId();
 const isValid = /^#[0-9A-Fa-f]{6}$/.test(value);

 if (compact) {
 return (
 <div className="flex items-center gap-2">
 <div className="relative flex-shrink-0">
 <div
 className="h-8 w-8 cursor-pointer rounded-sm ring-1 ring-border"
 style={{ backgroundColor: isValid ? value : 'hsl(var(--muted-foreground))' }}
 />
 <input
 type="color"
 aria-label={label}
 value={isValid ? value : '#000000'}
 onChange={(e) => onChange(e.target.value)}
 className="absolute inset-0 h-full w-full cursor-pointer rounded-sm opacity-0"
 />
 </div>
 <div className="min-w-0 flex-1">
 {Icon && <Icon className="mb-0.5 h-3 w-3 text-muted-foreground" />}
 <p className="truncate text-micro font-medium text-foreground">{label}</p>
 </div>
 <input
 id={id}
 aria-label={label}
 type="text"
 value={value}
 onChange={(e) => onChange(e.target.value)}
 placeholder="#000"
 className={`h-8 w-[76px] rounded-sm border px-2 font-mono text-micro transition-colors focus:outline-none focus:ring-1 ${
 isValid
 ? 'border-border/40 text-foreground focus:border-primary focus:ring-primary/20'
 : 'border-danger/40 text-danger focus:border-danger focus:ring-danger/20'
 }`}
 />
 </div>
 );
 }

 return (
 <div className="space-y-2">
 <div className="flex items-center gap-1.5">
 {Icon && <Icon className="h-3.5 w-3.5 text-muted-foreground" />}
 <label htmlFor={id} className="type-overline">{label}</label>
 </div>
 {description && (
 <p className="text-micro leading-relaxed text-muted-foreground">{description}</p>
 )}
 <div className="flex items-center gap-2">
 <div className="relative flex-shrink-0">
 <div
 className="h-10 w-10 cursor-pointer rounded-sm ring-1 ring-border transition-transform hover:scale-105"
 style={{ backgroundColor: isValid ? value : 'hsl(var(--muted-foreground))' }}
 />
 <input
 type="color"
 aria-label={label}
 value={isValid ? value : '#000000'}
 onChange={(e) => onChange(e.target.value)}
 className="absolute inset-0 h-full w-full cursor-pointer rounded-sm opacity-0"
 />
 </div>
 <input
 id={id}
 aria-label={label}
 type="text"
 value={value}
 onChange={(e) => onChange(e.target.value)}
 placeholder="#000000"
 className={`min-w-0 flex-1 rounded-sm border bg-card px-3 py-2 font-mono text-mini transition-colors focus:outline-none focus:ring-2 ${
 isValid
 ? 'border-border/40 text-foreground focus:border-primary focus:ring-primary/20'
 : 'border-danger/40 text-danger focus:border-danger focus:ring-danger/20'
 }`}
 />
 </div>
 </div>
 );
}

// ─── Swatch (tiny color preview chip) ───

export function Swatch({ color, label, mono }: { color: string; label?: string; mono?: boolean }) {
 return (
 <div className="group/swatch flex flex-col items-center gap-1">
 <div
 className="h-10 w-full rounded-sm ring-1 ring-border transition-transform hover:scale-105"
 style={{ backgroundColor: color }}
 />
 {label && (
 <span
 className={`text-micro font-medium ${mono ? 'font-mono text-micro' : ''} text-muted-foreground`}
 >
 {label}
 </span>
 )}
 </div>
 );
}


// ─── Panel Section header ───

export function PanelSectionHeader({
 title,
 description,
 onReset,
}: {
 title: string;
 description: string;
 onReset?: () => void;
}) {
 const { t } = useTranslation('admin-system');
 return (
 <div className="mb-4 flex items-start justify-between gap-2">
 <div>
 <BracketLabel>{title}</BracketLabel>
 <p className="mt-0.5 text-micro text-muted-foreground">{description}</p>
 </div>
 {onReset && (
 <button
 type="button"
 onClick={onReset}
 className="flex h-7 items-center gap-1 rounded-sm px-2 text-micro text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
 >
 <RotateCcw className="h-3 w-3" />
 {t('common:actions.reset')}
 </button>
 )}
 </div>
 );
}

// ─── Surface Elevation Preview ───

export function ElevationPreview({
 bg,
 s1,
 s2,
 s3,
}: {
 bg: string;
 s1: string;
 s2: string;
 s3: string;
}) {
 const levels = [
 { color: bg, label: 'BG' },
 { color: s1, label: 'S1' },
 { color: s2, label: 'S2' },
 { color: s3, label: 'S3' },
 ];

 return (
 <div className="flex gap-1.5">
 {levels.map(({ color, label }) => (
 <div key={label} className="flex-1 text-center">
 <div
 className="mx-auto h-12 rounded-sm ring-1 ring-border transition-transform hover:scale-105"
 style={{ backgroundColor: color }}
 />
 <span className="mt-1 block text-micro font-medium text-muted-foreground">
 {label}
 </span>
 </div>
 ))}
 </div>
 );
}

// ─── Main Page ───
