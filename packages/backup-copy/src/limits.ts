/**
 * How long a step waits for what it calls: neither a binding nor a bucket takes an AbortSignal, and one that never
 * answers would hold the app's Alarm, and with it everything else that object does. A call given up on fails its step,
 * which is tried again; what it did meanwhile is found by what that step reads first.
 */
import { limited } from '@ziyixi/worker-kit/dependency';

/** One call of Storage, the largest object's upload or download included (each app's app.toml declares it). */
export const CALL_MS = 120_000;
/** One call of the app's own backup bucket. */
export const BUCKET_MS = 30_000;

export const limitedCopies = <T extends object>(copies: T): T => limited('Storage', copies, CALL_MS);
export const limitedBucket = (bucket: R2Bucket): R2Bucket => limited('R2', bucket, BUCKET_MS);
