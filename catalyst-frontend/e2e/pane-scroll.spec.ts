import { expect, test, type Page } from '@playwright/test';

// Run against a demo-mode Vite server (VITE_DEMO_MODE=true), without a backend:
//   VITE_DEMO_MODE=true pnpm exec playwright test e2e/pane-scroll.spec.ts --project=chromium
//
// Issue #399: the page scroller used to be width-capped inside the
// overflow-hidden pane, so a wheel over the blank gutter beside the content
// column scrolled nothing while the same input over the column scrolled. These
// tests drive a real Chromium wheel at a wide viewport, where the gutters are
// actually visible.

/** One wheel notch: enough to reach an admin page's bottom in one gesture. */
const WHEEL = 480;

/** The shell mounts after the demo session resolves; wait for the pane. */
async function openPane(page: Page, path: string) {
  await page.goto(path);
  await page.locator('#main-content').waitFor({ state: 'attached' });
  await page.locator('#main-content [data-page-scroll]').first().waitFor({ state: 'attached' });
  // Routes render a spinner until the access query resolves; wait for the
  // real page so its content overflows before measuring or scrolling.
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('#main-content [data-page-scroll]')).some(
          (element) => element.scrollHeight - element.clientHeight > 1,
        ),
      ),
    )
    .toBe(true);
}

async function wheelAt(page: Page, x: number, y: number, deltaY = WHEEL) {
  await page.mouse.move(Math.round(x), Math.round(y));
  await page.mouse.wheel(0, deltaY);
  // Wheel scrolling settles synchronously, but let the browser paint the move.
  await page.waitForTimeout(250);
}

async function paneGeometry(page: Page) {
  return page.evaluate(() => {
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, w: rect.width, h: rect.height, cx: rect.x + rect.width / 2 };
    };
    const main = document.querySelector<HTMLElement>('#main-content')!;
    const scroller = main.querySelector<HTMLElement>('[data-page-scroll]')!;
    const column = scroller.querySelector<HTMLElement>('.max-w-\\[1600px\\]')!;
    return { main: box(main), scroller: box(scroller), column: box(column) };
  });
}

async function scrollState(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('#main-content')!;
    return Array.from(main.querySelectorAll<HTMLElement>('[data-page-scroll]')).map((element) => ({
      cls: element.className,
      top: element.scrollTop,
      max: element.scrollHeight - element.clientHeight,
    }));
  });
}

async function scrollablePage(page: Page) {
  const state = await scrollState(page);
  const scroller = state.find((entry) => entry.max > 1);
  expect(scroller, 'expected a page scroller with overflow').toBeTruthy();
  return scroller!;
}

test.describe('main pane scrolls from its side gutters', () => {
  test.use({ viewport: { width: 2400, height: 900 } });

  test('an admin page scrolls from the gutter beside the content column', async ({ page }) => {
    await openPane(page, '/admin/theme-settings');
    const geometry = await paneGeometry(page);

    // The mechanism: the scroller spans the pane and the 1600px reading column
    // is centred inside it, so the gutters belong to the scrolling element.
    expect(geometry.scroller.x).toBeLessThanOrEqual(geometry.main.x + 1);
    expect(geometry.scroller.x + geometry.scroller.w).toBeGreaterThanOrEqual(
      geometry.main.x + geometry.main.w - 1,
    );
    expect(Math.round(geometry.column.w)).toBe(1600);
    expect(Math.abs(geometry.column.cx - geometry.main.cx)).toBeLessThanOrEqual(1);

    const midY = geometry.main.y + geometry.main.h / 2;
    await wheelAt(page, geometry.column.x - 40, midY);
    expect((await scrollablePage(page)).top).toBeGreaterThan(0);

    // ...and the column still scrolls the page, as it always did.
    await page.evaluate(() => {
      for (const element of document.querySelectorAll<HTMLElement>('#main-content [data-page-scroll]')) {
        element.scrollTop = 0;
      }
    });
    await wheelAt(page, geometry.column.cx, midY);
    expect((await scrollablePage(page)).top).toBeGreaterThan(0);
  });

  test('the server workspace tab scrolls from the gutter and keeps its header', async ({ page }) => {
    // The demo fixtures are short at 900px; a shorter viewport guarantees the
    // tab body has to scroll, which is the behaviour under test.
    await page.setViewportSize({ width: 2400, height: 560 });
    await openPane(page, '/servers/demo-server-1/admin');
    // The workspace header renders once the server query resolves.
    await page.locator('#main-content h1').first().waitFor({ state: 'visible' });

    // The tab area owns the scrolling here — the shell's scroller fits the
    // viewport, which is exactly why a shell-only fix would not be enough.
    const state = await scrollState(page);
    expect(state.filter((entry) => entry.max > 1)).toHaveLength(1);
    expect((await scrollablePage(page)).cls).toContain('overflow-y-auto');

    const geometry = await paneGeometry(page);
    const headerBefore = await page.evaluate(
      () => document.querySelector('#main-content h1')!.getBoundingClientRect().y,
    );

    const midY = geometry.main.y + geometry.main.h / 2;
    await wheelAt(page, geometry.column.x - 40, midY);

    const scrolled = await scrollablePage(page);
    expect(scrolled.top).toBeGreaterThan(0);
    // The workspace header is outside the tab scroller: it stays put. Allow a
    // sub-pixel rounding difference (fractional device-pixel layout).
    const headerAfter = await page.evaluate(
      () => document.querySelector('#main-content h1')!.getBoundingClientRect().y,
    );
    expect(Math.abs(headerAfter - headerBefore)).toBeLessThanOrEqual(1);
  });

  test('a scroll region under the pointer keeps the wheel', async ({ page }) => {
    await openPane(page, '/admin/theme-settings');
    // A control inside the pane with its own overflow, parked over the gutter:
    // wheel input aimed at it must never leak to the page behind it.
    await page.evaluate(() => {
      const control = document.createElement('div');
      control.id = 'e2e-scroll-control';
      control.style.cssText =
        'position:fixed;left:320px;top:300px;width:200px;height:200px;overflow-y:auto;background:#111;z-index:9999';
      control.innerHTML = '<div style="height:1200px"></div>';
      document.querySelector('#main-content')!.append(control);
    });

    await wheelAt(page, 400, 400);

    const result = await page.evaluate(() => ({
      control: document.getElementById('e2e-scroll-control')!.scrollTop,
      page: Array.from(
        document.querySelectorAll<HTMLElement>('#main-content [data-page-scroll]'),
      ).map((element) => element.scrollTop),
    }));
    expect(result.control).toBeGreaterThan(0);
    expect(Math.max(...result.page)).toBe(0);
  });
});