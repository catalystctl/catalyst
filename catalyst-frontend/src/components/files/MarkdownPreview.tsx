import { memo } from 'react';
import { parseMarkdown, type MarkdownAlign, type MarkdownBlock, type MarkdownInline } from '../../utils/markdown';

/**
 * Read-only rendering of a Markdown document (issue #449). Every node maps to
 * a React element — there is no HTML string anywhere — so a template's README
 * is shown as written and cannot inject markup into the panel.
 */

const HEADING_TAGS = { 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4', 5: 'h5', 6: 'h6' } as const;

const HEADING_CLASS: Record<number, string> = {
  1: 'mt-0 font-display text-lg font-semibold tracking-tight',
  2: 'mt-4 font-display text-base font-semibold tracking-tight',
  3: 'mt-3 font-display text-data font-semibold',
  4: 'mt-3 text-mini font-semibold uppercase tracking-wide text-muted-foreground',
  5: 'mt-3 text-mini font-semibold',
  6: 'mt-3 text-micro font-semibold text-muted-foreground',
};

const ALIGN_CLASS: Record<Exclude<MarkdownAlign, null>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

function renderInline(nodes: MarkdownInline[], keyPrefix: string): React.ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case 'text':
        return node.text;
      case 'code':
        return (
          <code key={key} className="rounded-xs border border-border/50 bg-surface-2/70 px-1 py-px font-mono text-[0.9em] text-foreground">
            {node.text}
          </code>
        );
      case 'break':
        return <br key={key} />;
      case 'strong':
        return <strong key={key} className="font-semibold text-foreground">{renderInline(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case 'del':
        return <del key={key} className="text-muted-foreground">{renderInline(node.children, key)}</del>;
      case 'link':
        // Unsafe targets keep the label, minus the anchor.
        if (node.href === null) return <span key={key}>{renderInline(node.children, key)}</span>;
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {renderInline(node.children, key)}
          </a>
        );
      case 'image':
        // The panel cannot resolve a README's relative image paths; show the
        // alt text where safe, as a link to the source when it is a URL.
        if (node.src && /^https?:\/\//i.test(node.src)) {
          return (
            <a key={key} href={node.src} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline">
              {node.alt || node.src}
            </a>
          );
        }
        return (
          <span key={key} className="rounded-xs border border-dashed border-border/60 px-1.5 py-px text-micro text-muted-foreground">
            {node.alt || node.src || 'image'}
          </span>
        );
      default:
        return null;
    }
  });
}

function renderBlocks(blocks: MarkdownBlock[], keyPrefix: string): React.ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case 'heading': {
        const Tag = HEADING_TAGS[block.level];
        return <Tag key={key} className={HEADING_CLASS[block.level]}>{renderInline(block.children, key)}</Tag>;
      }
      case 'paragraph':
        return <p key={key} className="mt-2 first:mt-0 leading-relaxed">{renderInline(block.children, key)}</p>;
      case 'code':
        return (
          <pre key={key} className="group relative mt-3 overflow-x-auto rounded-sm border border-border/60 bg-surface-1/60 p-3 font-mono text-micro leading-relaxed">
            {block.lang && (
              <span className="absolute right-2 top-1 font-mono text-micro uppercase tracking-wide text-muted-foreground/70 select-none">
                {block.lang}
              </span>
            )}
            <code className="whitespace-pre">{block.text}</code>
          </pre>
        );
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag
            key={key}
            start={block.ordered ? block.start : undefined}
            className={`mt-2 space-y-1 pl-5 first:mt-0 ${block.ordered ? 'list-decimal' : 'list-disc'} marker:text-muted-foreground`}
          >
            {block.items.map((item, itemIndex) => (
              <li key={`${key}-${itemIndex}`} className="leading-relaxed">
                {renderBlocks(item, `${key}-${itemIndex}`)}
              </li>
            ))}
          </Tag>
        );
      }
      case 'quote':
        return (
          <blockquote key={key} className="mt-3 border-l-2 border-primary/50 pl-3 text-muted-foreground first:mt-0">
            {renderBlocks(block.children, key)}
          </blockquote>
        );
      case 'table':
        return (
          <div key={key} className="mt-3 overflow-x-auto rounded-sm border border-border/60 first:mt-0">
            <table className="w-full border-collapse text-mini">
              <thead>
                <tr className="bg-surface-1/60">
                  {block.header.map((cell, col) => (
                    <th
                      key={col}
                      scope="col"
                      className={`border-b border-border/60 px-2.5 py-1.5 text-left font-semibold text-foreground ${block.align[col] ? ALIGN_CLASS[block.align[col]!] : ''}`}
                    >
                      {renderInline(cell, `${key}-h-${col}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="border-b border-border/40 last:border-b-0">
                    {row.map((cell, col) => (
                      <td key={col} className={`px-2.5 py-1.5 align-top ${block.align[col] ? ALIGN_CLASS[block.align[col]!] : ''}`}>
                        {renderInline(cell, `${key}-r-${rowIndex}-${col}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'hr':
        return <hr key={key} className="mt-4 border-0 border-t border-border/60" />;
      default:
        return null;
    }
  });
}

function MarkdownPreview({ source, className }: { source: string; className?: string }) {
  const blocks = parseMarkdown(source);
  return (
    <div
      data-testid="markdown-preview"
      className={`min-h-0 overflow-y-auto px-4 py-3 text-mini text-foreground/90 ${className ?? ''}`}
    >
      {renderBlocks(blocks, 'md')}
    </div>
  );
}

/** Memoized: the editor re-renders on every keystroke and parsing is pure. */
export default memo(MarkdownPreview);
