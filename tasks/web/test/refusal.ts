import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';

/** A refusal as Tasks answers it: the HTTP status, the RPC status with its message, and the reason. */
export function refusal(code: number, status: string, message: string, reason = status): RpcStatusError {
  const parsed = parseStatus(code, {
    error: {
      code,
      status,
      message,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'tasks.example.test' }],
    },
  });
  if (!parsed) throw new Error('Synthetic refusal is invalid');
  return new RpcStatusError(parsed);
}
/** The refusal of a write over a read that another device's write made old. */
export const outdatedWrite = () => refusal(409, 'ABORTED', 'Task changed elsewhere', 'ETAG_MISMATCH');
