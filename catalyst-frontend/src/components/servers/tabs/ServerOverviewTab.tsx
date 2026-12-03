import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen } from 'lucide-react';

import ServerTabCard from './ServerTabCard';
import TabHeader from './TabHeader';
import { renderMarkdown } from '../../../utils/markdown';

interface ServerOverviewTabProps {
  /** The template's Markdown guide (issue #450). */
  overview?: string | null;
  templateName?: string;
}

/**
 * A template's operator guide, shown on the server overview.
 *
 * Templates are already expected to document configuration and troubleshooting
 * (a README beside the egg), and the importer keeps that file as the template's
 * overview. The tab only exists when the guide has content, and the Markdown is
 * rendered through `utils/markdown`, which strips raw HTML and unsafe links.
 */
export default function ServerOverviewTab({ overview, templateName }: ServerOverviewTabProps) {
  const { t } = useTranslation('servers');
  const html = useMemo(() => renderMarkdown(overview ?? ''), [overview]);
  if (!html) return null;
  return (
    <ServerTabCard>
      <TabHeader
        icon={BookOpen}
        title={t('overview.title')}
        description={templateName ? t('overview.description', { template: templateName }) : undefined}
      />
      <div
        className="template-overview mt-2 max-w-3xl space-y-3 text-mini leading-relaxed text-foreground/90 [&_a]:text-primary [&_a]:underline [&_a:hover]:text-primary/80 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_code]:rounded-sm [&_code]:bg-muted/60 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.95em] [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-foreground [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-foreground [&_h3]:text-mini [&_h3]:font-semibold [&_h3]:text-foreground [&_hr]:border-border [&_img]:max-w-full [&_li]:ml-4 [&_li]:list-disc [&_ol_li]:list-decimal [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-muted/60 [&_pre]:p-2.5 [&_table]:w-full [&_td]:border [&_td]:border-border/60 [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border/60 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left"
        // Rendered from untrusted template text: `renderMarkdown` escapes raw
        // HTML, drops dangerous elements and restricts link targets.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </ServerTabCard>
  );
}
