export {
  sanitizeMetric,
  sanitizeIntMetric,
  parseSplitDiskIo,
  toStatBlockIo,
  sanitizeIntMetricOrNull,
  toByteCounterBig,
  toStatByteCounter,
  sanitizeBatchTimestamp,
  evaluateGlobalSseDelivery,
  type GlobalSseDeliveryDecision,
} from "./gateway-utils.js";



import { GatewayMessageHandlers } from './gateway-message-handlers.js';

export class WebSocketGateway extends GatewayMessageHandlers {}


// ── Module-level singleton getter for services that don't have access to the Fastify app ──
let _wsGatewayInstance: WebSocketGateway | null = null;

/** Return the gateway singleton. Returns null before the app calls `setWsGateway()`. */
export function getWsGateway(): WebSocketGateway | null {
  return _wsGatewayInstance;
}

/** Called once from index.ts after the gateway is constructed. */
export function setWsGateway(gw: WebSocketGateway): void {
  _wsGatewayInstance = gw;
}
