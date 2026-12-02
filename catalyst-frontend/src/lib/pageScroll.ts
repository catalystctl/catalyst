/**
 * Wheel input belongs to whatever scrolls under the pointer. When the pointer
 * is over a blank part of the main pane — the gutters beside the centred,
 * width-capped page column — nothing scrollable is under it at all, so the
 * browser scrolls neither the page nor anything else and the page appears
 * frozen (issue #399).
 *
 * The shell makes its own page scroller span the whole pane, which covers the
 * gutters natively. Pages that own their scroll region instead (the server
 * workspace's tab area, which is nested inside the capped column) are marked
 * with `data-page-scroll`, and this module decides when to relay a wheel event
 * to them. A scroll region under the pointer always keeps the input, so
 * consoles, file lists and other independent scrollers are untouched.
 */

/** `overflow-y` values that create a vertical scroll container. */
const SCROLL_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);

/** A wheel event in line mode carries no pixel size; CSS default text is 16px. */
const LINE_HEIGHT_PX = 16;

export type WheelScrollPlan =
  /** Something under the pointer will scroll it; leave the event alone. */
  | { action: 'native' }
  /** Overscroll is contained here, or the page has nothing left to scroll. */
  | { action: 'ignore' }
  /** Scroll the page's own scroller. */
  | { action: 'scroll'; element: HTMLElement };

function computedOverflowY(element: Element): string {
  return getComputedStyle(element).overflowY;
}

/**
 * True when `element` is a vertical scroll container with content to scroll.
 * `scrollHeight` is checked first: elements with nothing to scroll are the
 * common case on the way up to the pane, and that check needs no style read.
 */
export function isVerticalScroller(element: Element): boolean {
  if (element.scrollHeight <= element.clientHeight + 1) return false;
  return SCROLL_OVERFLOW.has(computedOverflowY(element));
}

/** True when `element` is a vertical scroller that can move by `delta`. */
export function canScrollBy(element: Element, delta: number): boolean {
  if (!isVerticalScroller(element)) return false;
  const max = element.scrollHeight - element.clientHeight;
  // Sub-pixel scroll offsets are normal on HiDPI screens and trackpads.
  return delta > 0 ? element.scrollTop < max - 1 : element.scrollTop > 1;
}

/**
 * `overscroll-behavior: contain | none` is an explicit "this region keeps its
 * own overscroll" — the console sets it. Relaying past it would fight that.
 */
function containsOverscroll(element: Element): boolean {
  const behavior = getComputedStyle(element).overscrollBehaviorY;
  return behavior === 'contain' || behavior === 'none';
}

/** Wheel deltas arrive in pixels, lines or pages depending on the device. */
export function wheelDeltaPixels(event: WheelEvent, pageHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * LINE_HEIGHT_PX;
  if (event.deltaMode === 2) return event.deltaY * Math.max(pageHeight, 1);
  return event.deltaY;
}

function depthWithin(element: Element, boundary: Element): number {
  let depth = 0;
  for (let node = element.parentElement; node && node !== boundary; node = node.parentElement) depth += 1;
  return depth;
}

/**
 * The page scroll region marked inside `boundary` that should receive the
 * delta: the innermost marked scroller that can still move. A page that owns
 * its scrolling marks it (the server workspace marks its tab scroller); when
 * none can move, there is nothing to scroll.
 */
export function findPageScroller(boundary: Element, delta: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestDepth = -1;
  for (const element of boundary.querySelectorAll<HTMLElement>('[data-page-scroll]')) {
    if (!canScrollBy(element, delta)) continue;
    const depth = depthWithin(element, boundary);
    if (depth >= bestDepth) {
      best = element;
      bestDepth = depth;
    }
  }
  return best;
}

/**
 * Decide who owns a wheel event inside `boundary` (the main pane).
 *
 * Walks from the event target up to the pane: a scroll container that can move
 * in the wheel's direction scrolls natively, and an overscroll containment
 * boundary stops the walk. Only when no scroll container is under the pointer —
 * the gutters, the pane padding, the fixed marquee — is the delta relayed to
 * the page's own scroller.
 */
export function resolveWheelScroll(
  target: Element | null,
  boundary: HTMLElement,
  delta: number,
): WheelScrollPlan {
  for (let node = target; node && node !== boundary; node = node.parentElement) {
    if (canScrollBy(node, delta)) return { action: 'native' };
    if (containsOverscroll(node)) return { action: 'ignore' };
  }
  const element = findPageScroller(boundary, delta);
  return element ? { action: 'scroll', element } : { action: 'ignore' };
}