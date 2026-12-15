import { prisma } from '../db.js'
import { describeError } from '../utils/describe-error.js'
import { capMetadata, redactSecrets } from '../lib/secret-redaction.js'
import { createLogger } from '../lib/logging.js'

let wsGatewayRef: any = null

export function setErrorLoggerGateway(gateway: any) {
  wsGatewayRef = gateway
}

export interface CaptureOpts {
  level?: 'error' | 'warn' | 'critical'
  component: string
  message: string
  stack?: string
  metadata?: any
  requestId?: string
  userId?: string
  nodeId?: string
}

const logger = createLogger({ base: { component: 'SystemErrorLogger' } })

export interface CaptureDeps {
  /** Override the diagnostic logger (tests capture its output). */
  logger?: { error: (obj: unknown, msg?: string) => void }
}

export async function captureSystemError(opts: CaptureOpts, deps: CaptureDeps = {}) {
  const level = opts.level || 'error'
  // Central redaction + caps: secrets (tokens, API keys, DB URLs,
  // Authorization/Cookie headers) never reach the DB or admin fan-out.
  const message = redactSecrets(opts.message ?? '') as string
  const stack = opts.stack ? (redactSecrets(opts.stack) as string) : undefined
  const metadata = capMetadata(opts.metadata) as never
  try {
    const record = await prisma.systemError.create({
      data: {
        level,
        component: opts.component,
        message,
        stack: stack || null,
        metadata: metadata || null,
        requestId: opts.requestId || null,
        userId: opts.userId || null,
        nodeId: opts.nodeId || null,
      },
    })

    if (wsGatewayRef?.pushToAdminSubscribers) {
      wsGatewayRef.pushToAdminSubscribers('system_error', {
        type: 'system_error',
        error: record,
        timestamp: new Date().toISOString(),
      })
    }

    return record
  } catch (err) {
    // Intentionally not calling captureSystemError here to avoid infinite loop.
    // Log the already-redacted/capped values, never the raw opts: the failure
    // path used to write tokens/API keys from opts.metadata to stdout.
    (deps.logger ?? logger).error(
      {
        err,
        opts: {
          level,
          component: opts.component,
          message,
          stack,
          metadata,
          requestId: opts.requestId,
          userId: opts.userId,
          nodeId: opts.nodeId,
        },
      },
      'Failed to capture system error',
    )
  }
}

export async function wrapAsync<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch (error: any) {
    await captureSystemError({
      level: 'error',
      component: name,
      message: describeError(error),
      stack: error?.stack,
    })
    return undefined
  }
}
