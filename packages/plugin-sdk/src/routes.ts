import type {
  PluginHttpRequest,
  PluginHttpReply,
  PluginRouteHandler,
  PluginRouteOptions,
} from './types.js';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

/** Extra route options a builder method can attach (auth mode, hooks, schema). */
export type RouteExtras = Omit<PluginRouteOptions, 'method' | 'url' | 'handler'>;

export interface RouteDefinition extends RouteExtras {
  method: HttpMethod;
  url: string;
  handler: PluginRouteHandler;
}

export class PluginRouteBuilder {
  private routes: RouteDefinition[] = [];

  private add(method: HttpMethod, url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    this.routes.push({ method, url, handler, ...(extras ?? {}) });
    return this;
  }

  get(url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    return this.add('GET', url, handler, extras);
  }

  post(url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    return this.add('POST', url, handler, extras);
  }

  put(url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    return this.add('PUT', url, handler, extras);
  }

  del(url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    return this.add('DELETE', url, handler, extras);
  }

  patch(url: string, handler: PluginRouteHandler, extras?: RouteExtras): this {
    return this.add('PATCH', url, handler, extras);
  }

  build(): RouteDefinition[] {
    return this.routes;
  }
}

export function defineRoutes(builder: (router: PluginRouteBuilder) => void): RouteDefinition[] {
  const router = new PluginRouteBuilder();
  builder(router);
  return router.build();
}

export type { PluginHttpRequest, PluginHttpReply };
