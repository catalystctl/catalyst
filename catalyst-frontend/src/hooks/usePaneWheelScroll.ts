import { useEffect, type RefObject } from 'react';
import { resolveWheelScroll, wheelDeltaPixels } from '../lib/pageScroll';

/**
 * Keeps the main pane feeling like one surface: wheel or trackpad input that
 * lands on a blank part of the pane (the gutters beside the width-capped page
 * column, the pane's own padding) scrolls the active page instead of doing
 * nothing (issue #399).
 *
 * The shell's page scroller spans the whole pane, so ordinary pages scroll
 * natively. Pages whose scroll region is nested inside the capped column — the
 * server workspace's tab area — mark it with `data-page-scroll` and this hook
 * relays the event to them. Input over anything that scrolls (a console, a
 * file list, the page column itself) is never intercepted.
 *
 * The listener is non-passive on purpose: when it takes a gesture over it has
 * to preventDefault, otherwise the document's own (small) scrollable overflow
 * would also move and the shell would scroll twice. Events it leaves alone
 * return before any work, so native scrolling is unaffected.
 */
export function usePaneWheelScroll(paneRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;

    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented) return;
      // Ctrl+wheel is pinch-zoom, and a mostly horizontal gesture belongs to
      // whatever scrolls sideways (a code block, a wide table).
      if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;

      const delta = wheelDeltaPixels(event, pane.clientHeight);
      if (Math.abs(delta) < 1) return;

      const plan = resolveWheelScroll(
        event.target instanceof Element ? event.target : null,
        pane,
        delta,
      );
      if (plan.action !== 'scroll') return;
      event.preventDefault();
      plan.element.scrollTop += delta;
    };

    pane.addEventListener('wheel', onWheel, { passive: false });
    return () => pane.removeEventListener('wheel', onWheel);
  }, [paneRef]);
}