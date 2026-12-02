/**
 * Issue #399: the shell relays wheel input that lands on a blank part of the
 * main pane to the page's own scroll region, and must not touch input that a
 * console, file list or the page column itself will scroll.
 */
import { useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { usePaneWheelScroll } from '../usePaneWheelScroll';

function Pane() {
  const ref = useRef<HTMLDivElement>(null);
  usePaneWheelScroll(ref);
  return (
    <div ref={ref} data-testid="pane">
      <div data-testid="gutter" />
      <div data-testid="page" data-page-scroll="" style={{ overflowY: 'auto' }}>
        <div data-testid="control" style={{ overflowY: 'auto' }} />
      </div>
    </div>
  );
}

interface Metrics {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
}

/** jsdom has no layout, so scroll metrics are installed by hand. */
function metrics(
  element: HTMLElement,
  { scrollTop = 0, scrollHeight = 2000, clientHeight = 500 }: Metrics = {},
) {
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

function wheel(target: HTMLElement, init: WheelEventInit = {}) {
  const event = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

afterEach(cleanup);

describe('usePaneWheelScroll', () => {
  it('scrolls the page scroller when the wheel lands on a gutter', () => {
    render(<Pane />);
    const page = metrics(screen.getByTestId('page'));

    const event = wheel(screen.getByTestId('gutter'));

    expect(page.scrollTop).toBe(120);
    // Taking the gesture over must also stop the document from scrolling too.
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves input over a scroll region to the browser', () => {
    render(<Pane />);
    const page = metrics(screen.getByTestId('page'));
    const control = metrics(screen.getByTestId('control'));

    const event = wheel(control);

    expect(event.defaultPrevented).toBe(false);
    expect(page.scrollTop).toBe(0);
    expect(control.scrollTop).toBe(0);
  });

  it('does nothing when the page has no room left', () => {
    render(<Pane />);
    const page = metrics(screen.getByTestId('page'), { scrollTop: 1500 });

    const event = wheel(screen.getByTestId('gutter'));

    expect(page.scrollTop).toBe(1500);
    expect(event.defaultPrevented).toBe(false);
  });

  it('ignores horizontal gestures and pinch-zoom', () => {
    render(<Pane />);
    const page = metrics(screen.getByTestId('page'));

    expect(wheel(screen.getByTestId('gutter'), { deltaY: 40, deltaX: 200 }).defaultPrevented).toBe(false);
    expect(wheel(screen.getByTestId('gutter'), { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(page.scrollTop).toBe(0);
  });

  it('relays line-mode deltas as pixels', () => {
    render(<Pane />);
    const page = metrics(screen.getByTestId('page'));

    wheel(screen.getByTestId('gutter'), { deltaY: 3, deltaMode: 1 });

    expect(page.scrollTop).toBe(48);
  });
});