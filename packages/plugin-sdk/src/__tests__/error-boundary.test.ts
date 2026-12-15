import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PluginErrorBoundary } from '../frontend/error-boundary.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeBoundary(props: Record<string, unknown> = {}) {
  return new PluginErrorBoundary({
    pluginName: 'demo-plugin',
    children: React.createElement('span', null, 'ok'),
    ...props,
  } as any);
}

describe('PluginErrorBoundary', () => {
  it('posts errors to the real /api/system-errors/report endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response('{"success":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    const boundary = makeBoundary({ onError });
    const error = new Error('boom');

    boundary.componentDidCatch(error);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onError).toHaveBeenCalledWith(error);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/system-errors/report');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ level: 'error', component: 'demo-plugin', message: 'boom' });
  });

  it('surfaces a non-ok report response instead of swallowing it', async () => {
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));
    const boundary = makeBoundary();
    boundary.componentDidCatch(new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors.some((args) => String(args[0]).includes('HTTP 404'))).toBe(true);
  });

  it('can skip or retarget reporting', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    makeBoundary({ reportErrors: false }).componentDidCatch(new Error('skip'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();

    makeBoundary({ reportUrl: '/custom-report' }).componentDidCatch(new Error('custom'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledWith('/custom-report', expect.objectContaining({ method: 'POST' }));
  });

  it('renders overridable fallback copy', () => {
    const boundary = makeBoundary({
      messages: { title: 'Erreur du plugin', genericMessage: 'Une erreur est survenue', retry: 'Réessayer' },
    });
    boundary.state = { hasError: true, error: new Error('kaboom') };
    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain('Erreur du plugin');
    expect(html).toContain('demo-plugin');
    expect(html).toContain('Réessayer');

    const noMessage = makeBoundary();
    noMessage.state = { hasError: true, error: null };
    const defaultHtml = renderToStaticMarkup(noMessage.render() as React.ReactElement);
    expect(defaultHtml).toContain('An unexpected error occurred');
    expect(defaultHtml).toContain('Try Again');
  });

  it('renders children while healthy', () => {
    const html = renderToStaticMarkup(
      React.createElement(PluginErrorBoundary, {
        pluginName: 'p',
        children: React.createElement('span', null, 'healthy'),
      }),
    );
    expect(html).toContain('healthy');
  });
});
