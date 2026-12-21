import { useTranslation } from 'react-i18next';
import { Switch } from '@/components/ui/switch';

export type ConfigValueEntry = {
  key: string;
  value: string;
  type: 'string' | 'number' | 'boolean' | 'null' | 'object';
};

/**
 * Editor for one configuration entry in the dynamic Configuration tab.
 *
 * Booleans use the panel's shared `Switch` (issue #416): the bespoke checkbox
 * used here styled its checked track and thumb, but the result was too close
 * to the unchecked state to read, and unlike every other toggle in the panel.
 * The shared control colours the track with the primary colour when checked
 * and exposes `role="switch"` + `aria-checked` for assistive tech.
 */
export function ConfigValueInput({
  entry,
  onValueChange,
  className = 'w-full',
  disabled = false,
}: {
  entry: ConfigValueEntry;
  onValueChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation('server-tabs');

  if (entry.type === 'boolean') {
    const checked = entry.value === 'true';
    return (
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onValueChange(next ? 'true' : 'false')}
        // The key names the setting (a technical identifier, left untranslated);
        // an unnamed key still needs an accessible name.
        aria-label={entry.key || t('tabs.configuration.valuePlaceholder')}
      />
    );
  }

  return (
    <input
      type={entry.type === 'number' ? 'number' : 'text'}
      className={`${className} h-7 rounded-sm border border-border/60 bg-background/40 px-2 font-mono text-mini text-foreground transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40 focus:outline-none`}
      value={entry.value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
      placeholder={entry.key || t('tabs.configuration.valuePlaceholder')}
    />
  );
}

export default ConfigValueInput;
