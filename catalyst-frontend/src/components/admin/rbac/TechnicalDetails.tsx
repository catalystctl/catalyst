import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

function detailText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Raw migration payload, collapsed behind a toggle so reviews stay readable. */
export function TechnicalDetails({
  detail,
  testId,
}: {
  detail: unknown;
  testId?: string;
}) {
  const { t } = useTranslation('admin-access');
  const regionId = useId();
  const [open, setOpen] = useState(false);
  const text = detailText(detail);
  if (!text) return null;

  return (
    <div className="mt-2" data-testid={testId}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 gap-1 px-2 text-micro"
        aria-expanded={open}
        aria-controls={regionId}
        data-testid={testId ? `${testId}-toggle` : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDown
          className={cn('h-3 w-3 transition-transform', open && 'rotate-180')}
          aria-hidden="true"
        />
        {t('rbac.migrationReview.technicalDetails')}
      </Button>
      {open && (
        <pre
          id={regionId}
          className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-surface-1/60 p-2 text-micro text-muted-foreground"
        >
          {text}
        </pre>
      )}
    </div>
  );
}

export default TechnicalDetails;
