/**
 * Sends a large file to an app's own Worker in parts, `PUT {path}/{part}`, each with its SHA-256 in `x-part-sha256`
 * (packages/worker-kit/src/file-parts.ts takes them). A part that failed in passing is sent again; the parts the
 * server has already are not, so a broken upload goes on where it stopped.
 */
import { ApiError, CSRF_HEADER, NETWORK_MESSAGE } from './index.ts';

// Allow the Worker's five-minute part write plus time for the request and acknowledgement.
const PART_MS = 360_000;
const TRIES = 3;
const PAUSE_MS = 1500;
const MESSAGE = '这一段没有传上去，再传一次会接着传。';

export interface PartsUpload {
  /** The address of the file, to which `/{part}` is added. */
  readonly path: string;
  readonly file: Blob;
  readonly partSize: number;
  /** The parts that are there already. */
  readonly there: Iterable<number>;
  /** Called with the share that has arrived, before the first part and after each. */
  readonly onShare?: (share: number) => void;
  /** The pause before the first repeat; each later one is longer. */
  readonly pauseMs?: number;
}

export async function sha256Hex(bytes: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sendPart(address: string, bytes: Blob): Promise<void> {
  const headers = { 'x-part-sha256': await sha256Hex(bytes), [CSRF_HEADER]: '1' };
  let response: Response;
  try {
    response = await fetch(address, {
      method: 'PUT',
      headers,
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(PART_MS),
      body: bytes,
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', NETWORK_MESSAGE);
  }
  if (!response.ok) throw new ApiError(response.status, 'UPLOAD', MESSAGE);
}

export async function sendParts(upload: PartsUpload): Promise<void> {
  const { path, file, partSize, there, onShare, pauseMs = PAUSE_MS } = upload;
  const parts = Math.ceil(file.size / partSize);
  const arrived = new Set(there);
  onShare?.(arrived.size / parts);
  for (let part = 0; part < parts; part++) {
    if (arrived.has(part)) continue;
    const bytes = file.slice(part * partSize, (part + 1) * partSize);
    for (let tries = 1; ; tries++) {
      try {
        await sendPart(`${path}/${String(part)}`, bytes);
        break;
      } catch (error) {
        if (tries === TRIES || !(error instanceof ApiError) || !error.transient) throw error;
        await new Promise((resolve) => setTimeout(resolve, pauseMs * tries));
      }
    }
    arrived.add(part);
    onShare?.(arrived.size / parts);
  }
}
