// Backend plugin code receives its context from the host. The SDK is a
// type/helper package and is not published to npm, so the compiled output
// must not import it at runtime — route objects are built inline here.
//
// Capabilities are declared in plugin.json (`permissions` +
// `permissionDescriptions`). Use `definePermissions()` from the SDK in your
// build tooling if you want to generate that manifest block from code.
interface PluginContext {
  logger: { info(...args: unknown[]): void };
  registerRoute(route: {
    method: string;
    url: string;
    handler: (request: any, reply: any) => any;
  }): void;
}

export default {
  async onLoad(context: PluginContext) {
    context.logger.info('{{PluginName}} loaded');

    context.registerRoute({
      method: 'GET',
      url: '/stats',
      handler: async () => ({
        success: true,
        data: { requests: 0 },
      }),
    });
  },

  async onEnable(context: PluginContext) {
    context.logger.info('{{PluginName}} enabled');
  },

  async onDisable(context: PluginContext) {
    context.logger.info('{{PluginName}} disabled');
  },

  async onUnload(context: PluginContext) {
    context.logger.info('{{PluginName}} unloaded');
  },
};
