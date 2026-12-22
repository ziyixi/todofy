/** A piece's files on their way: to the server in parts, and back as one, each file right after the one before. */
import { sendParts } from '@ziyixi/owner-client/parts';
import { ApiError } from '../api.ts';

export async function sendFiles(
  id: string,
  files: readonly ArrayBuffer[],
  partSize: number,
  there: readonly number[],
  onShare: (share: number) => void,
): Promise<void> {
  await sendParts({ path: `/upload/${id}`, file: new Blob([...files]), partSize, there, onShare });
}

export async function fetchFiles(id: string, sizes: readonly number[]): Promise<ArrayBuffer[]> {
  let bytes: ArrayBuffer;
  try {
    const response = await fetch(`/files/${id}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new ApiError(response.status, 'DOWNLOAD', '这份谱没有取下来，稍后会再试。');
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, 'NETWORK_ERROR', '这份谱没有取下来，稍后会再试。');
  }
  const whole = sizes.reduce((sum, size) => sum + size, 0);
  if (bytes.byteLength !== whole) throw new ApiError(0, 'NETWORK_ERROR', '这份谱没有取完整，稍后会再试。');
  let at = 0;
  return sizes.map((size) => {
    const file = bytes.slice(at, at + size);
    at += size;
    return file;
  });
}
