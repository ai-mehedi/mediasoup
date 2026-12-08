import type { Ack, ErrorCode } from './protocol.js';
import { log } from './logger.js';

export class RtcError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function toAckError(err: unknown): Ack<never> {
  if (err instanceof RtcError) return { ok: false, code: err.code, error: err.message };
  if (err && typeof err === 'object' && 'issues' in err) {
    return { ok: false, code: 'BAD_REQUEST', error: 'Invalid payload' };
  }
  log.error('unhandled request error', { err: String(err), stack: (err as Error)?.stack });
  return { ok: false, code: 'INTERNAL', error: 'Internal error' };
}
