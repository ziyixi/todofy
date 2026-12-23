import { Code, RpcError } from '@ziyixi/proto/rpc-status';
export function invalid(message = 'Invalid task input'): never {
  throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', message);
}
export function missing(message = 'This does not exist any more. It may have been deleted on another device.'): never {
  throw new RpcError(Code.NOT_FOUND, 'NOT_FOUND', message);
}
export function conflict(): never {
  throw new RpcError(Code.ABORTED, 'ETAG_MISMATCH', 'This was changed on another device. Refresh and try again.');
}
export function precondition(message: string): never {
  throw new RpcError(Code.FAILED_PRECONDITION, 'PRECONDITION_FAILED', message);
}
export function restoring(): never {
  throw new RpcError(Code.UNAVAILABLE, 'RESTORE_RUNNING', 'Tasks is restoring its backup. Please try again shortly.');
}
export async function storage<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Task storage is temporarily unavailable');
  }
}
