// Backend plugin code receives its context from the host. The SDK is a
// type/helper package and is not published to npm, so the compiled output
// must not import it at runtime — route objects are built inline here.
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
      url: '/hello',
      handler: async () => ({
        success: true,
        message: 'Hello from {{PluginName}}!',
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
