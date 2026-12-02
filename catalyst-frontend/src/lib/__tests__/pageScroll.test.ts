/**
 * Issue #399: the main pane's page scroller used to be width-capped inside an
 * overflow-hidden pane, so a wheel over the blank gutter beside the content
 * column scrolled nothing. These tests pin the decision that decides who owns
 * a wheel event: anything scrollable under the pointer keeps it, and only a
 * blank part of the pane relays to the page's own scroll region.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  canScrollBy,
  findPageScroller,
  isVerticalScroller,
  resolveWheelScroll,
  wheelDeltaPixels,
} from '../pageScroll';

interface Metrics {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
}

/** jsdom has no layout, so scroll metrics are installed by hand. */
function metrics(element: HTMLElement, { scrollTop = 0, scrollHeight = 0, clientHeight = 0 }: Metrics) {
  let top = scrollTop;
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, scrollHeight - clientHeight));
    },
  });
  return element;
}

function scroller({ scrollTop = 0, scrollHeight = 2000, clientHeight = 500, overflow = 'auto' } = {}) {
  const element = document.createElement('div');
  element.style.overflowY = overflow;
  return attach(metrics(element, { scrollTop, scrollHeight, clientHeight }));
}

/** jsdom only computes styles for nodes inside the document. */
function attach<T extends HTMLElement>(root: T): T {
  document.body.append(root);
  return root;
}

function plain() {
  return document.createElement('div');
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('isVerticalScroller / canScrollBy', () => {
  it('recognises a scroll container with content to scroll', () => {
    expect(isVerticalScroller(scroller())).toBe(true);
  });

  it('ignores elements that cannot scroll vertically', () => {
    expect(isVerticalScroller(scroller({ overflow: 'hidden' }))).toBe(false);
    expect(isVerticalScroller(scroller({ overflow: 'visible' }))).toBe(false);
    expect(isVerticalScroller(scroller({ scrollHeight: 500, clientHeight: 500 }))).toBe(false);
  });

  it('knows which direction has room left', () => {
    expect(canScrollBy(scroller({ scrollTop: 0 }), 120)).toBe(true);
    expect(canScrollBy(scroller({ scrollTop: 0 }), -120)).toBe(false);
    expect(canScrollBy(scroller({ scrollTop: 1500 }), -120)).toBe(true);
    expect(canScrollBy(scroller({ scrollTop: 1500 }), 120)).toBe(false);
    // Trackpads and HiDPI screens leave sub-pixel offsets at the limit.
    expect(canScrollBy(scroller({ scrollTop: 0.5 }), -120)).toBe(false);
  });
});

describe('findPageScroller', () => {
  it('prefers the innermost marked scroll region that can move', () => {
    const pane = attach(plain());
    const shell = scroller();
    const tab = scroller();
    shell.setAttribute('data-page-scroll', '');
    tab.setAttribute('data-page-scroll', '');
    shell.append(tab);
    pane.append(shell);

    expect(findPageScroller(pane, 120)).toBe(tab);
  });

  it('falls back to the outer mark when the inner one is at its limit', () => {
    const pane = attach(plain());
    const shell = scroller();
    const tab = scroller({ scrollTop: 1500 });
    shell.setAttribute('data-page-scroll', '');
    tab.setAttribute('data-page-scroll', '');
    shell.append(tab);
    pane.append(shell);

    expect(findPageScroller(pane, 120)).toBe(shell);
  });

  it('returns nothing when no marked region can move', () => {
    const pane = attach(plain());
    const shell = scroller({ scrollTop: 1500 });
    shell.setAttribute('data-page-scroll', '');
    pane.append(shell);

    expect(findPageScroller(pane, 120)).toBeNull();
  });
});

describe('resolveWheelScroll', () => {
  it('leaves the event to a scroll container under the pointer', () => {
    const pane = attach(plain());
    const page = scroller();
    const consoleScroller = scroller();
    consoleScroller.style.overscrollBehaviorY = 'auto';
    page.append(consoleScroller);
    page.setAttribute('data-page-scroll', '');
    pane.append(page);

    const target = plain();
    consoleScroller.append(target);

    expect(resolveWheelScroll(target, pane, 120)).toEqual({ action: 'native' });
  });

  it('relays a wheel on the gutter to the page scroller', () => {
    const pane = attach(plain());
    const gutter = plain();
    const page = scroller();
    page.setAttribute('data-page-scroll', '');
    pane.append(gutter, page);

    expect(resolveWheelScroll(gutter, pane, 120)).toEqual({ action: 'scroll', element: page });
  });

  it('relays to a nested page scroller the page owns (server workspace tab)', () => {
    const pane = attach(plain());
    const gutter = plain();
    const shell = scroller({ scrollHeight: 500, clientHeight: 500 }); // fits the viewport
    const tab = scroller();
    shell.setAttribute('data-page-scroll', '');
    tab.setAttribute('data-page-scroll', '');
    shell.append(tab);
    pane.append(gutter, shell);

    expect(resolveWheelScroll(gutter, pane, 120)).toEqual({ action: 'scroll', element: tab });
  });

  it('respects overscroll containment: a console at its end keeps the input', () => {
    const pane = attach(plain());
    const gutter = plain();
    const page = scroller();
    const consoleScroller = scroller({ scrollTop: 1500 });
    consoleScroller.style.overscrollBehaviorY = 'contain';
    page.setAttribute('data-page-scroll', '');
    page.append(consoleScroller);
    pane.append(gutter, page);

    const target = plain();
    consoleScroller.append(target);

    expect(resolveWheelScroll(target, pane, 120)).toEqual({ action: 'ignore' });
  });

  it('does nothing when the page has nothing left to scroll', () => {
    const pane = attach(plain());
    const gutter = plain();
    const page = scroller({ scrollTop: 1500 });
    page.setAttribute('data-page-scroll', '');
    pane.append(gutter, page);

    expect(resolveWheelScroll(gutter, pane, 120)).toEqual({ action: 'ignore' });
  });
});

describe('wheelDeltaPixels', () => {
  const event = (init: WheelEventInit) => new WheelEvent('wheel', init);

  it('passes pixel deltas through', () => {
    expect(wheelDeltaPixels(event({ deltaY: 240 }), 800)).toBe(240);
  });

  it('scales line- and page-mode deltas', () => {
    expect(wheelDeltaPixels(event({ deltaY: 3, deltaMode: 1 }), 800)).toBe(48);
    expect(wheelDeltaPixels(event({ deltaY: -1, deltaMode: 2 }), 800)).toBe(-800);
  });
});