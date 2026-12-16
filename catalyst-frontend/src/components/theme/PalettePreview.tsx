import { useTranslation } from 'react-i18next';
import { Wand2 } from 'lucide-react';
import { Swatch } from './ThemeSettingsParts.js';
import type { generatePalette } from '../../utils/generatePalette';

type Palette = NonNullable<ReturnType<typeof generatePalette>>;

const SURFACES = ['Background', 'Card', 'Surface1', 'Surface2', 'Surface3', 'Border', 'Foreground', 'Muted'] as const;
const SURFACE_LABELS = ['BG', 'Card', 'S1', 'S2', 'S3', 'Bdr', 'FG', 'Mt'];

/** Preview of a generated palette with a single apply action. */
export default function PalettePreview({ palette, onApply }: { palette: Palette; onApply: () => void }) {
  const { t } = useTranslation('admin-system');
  const surfaceRow = (prefix: 'dark' | 'light') => (
    <div className="flex gap-1">
      {SURFACES.map((name, i) => {
        const key = `${prefix}${name}` as keyof Palette['themeColors'];
        return (
          <div key={key} className="flex-1">
            <Swatch color={palette.themeColors[key] as string} label={SURFACE_LABELS[i]} />
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-4 rounded-sm border border-border/30 bg-surface-1/50 p-3">
      <div>
        <p className="mb-2 type-overline">{t('theme.brand')}</p>
        <div className="grid grid-cols-3 gap-3">
          {[
            { label: t('theme.primary'), color: palette.primaryColor },
            { label: t('theme.secondary'), color: palette.secondaryColor },
            { label: t('theme.accent'), color: palette.accentColor },
          ].map(({ label, color }) => (
            <div key={label}>
              <Swatch color={color} />
              <p className="mt-1.5 text-center text-micro font-medium text-muted-foreground">{label}</p>
              <p className="text-center font-mono text-micro text-muted-foreground/70">{color}</p>
            </div>
          ))}
        </div>
      </div>

      <div>
        <p className="mb-2 type-overline">{t('theme.semantic')}</p>
        <div className="flex flex-wrap gap-2">
          {(
            [
              { label: t('theme.success'), key: 'successColor' },
              { label: t('theme.warning'), key: 'warningColor' },
              { label: t('theme.danger'), key: 'dangerColor' },
              { label: t('theme.info'), key: 'infoColor' },
            ] as const
          ).map(({ label, key }) => (
            <span
              key={label}
              className="inline-flex items-center gap-1.5 rounded-sm px-2 py-0.5 text-mini font-medium text-foreground"
              style={{ backgroundColor: `${palette.themeColors[key]}18` }}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: palette.themeColors[key] }} />
              {label}
            </span>
          ))}
        </div>
      </div>

      <div>
        <p className="mb-2 type-overline">{t('theme.darkSurfaces')}</p>
        <div className="rounded-sm border border-border/30 bg-surface-0 p-3">{surfaceRow('dark')}</div>
      </div>

      <div>
        <p className="mb-2 type-overline">{t('theme.lightSurfaces')}</p>
        <div className="rounded-sm border border-border/30 p-3">{surfaceRow('light')}</div>
      </div>

      <button
        type="button"
        onClick={onApply}
        className="flex h-8 w-full items-center justify-center gap-2 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
      >
        <Wand2 className="h-4 w-4" />
        {t('theme.applyPalette')}
      </button>
    </div>
  );
}
