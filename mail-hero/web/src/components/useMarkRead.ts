import { useEffect, useEffectEvent, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Message } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { api, idOf } from '../api/client';

/** A letter that has been open and in sight for so long counts as read. */
const READ_MS = 2000;

/**
 * Marks the open letter read once it has been in sight for a moment. Each opening marks at most once, so one the owner
 * marks as unread again stays so while it is open.
 */
export function useMarkRead(message: Message | undefined): void {
  const queryClient = useQueryClient();
  /** The open letter once it has been read, in whichever way. */
  const settled = useRef('');
  const name = message?.name;
  const read = message?.read;
  const mark = useEffectEvent(async () => {
    if (message === undefined || settled.current === message.name) return;
    settled.current = message.name;
    try {
      await api.updateMessage({
        message: { name: message.name, read: true, etag: message.etag },
        updateMask: { paths: ['read', 'etag'] },
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['message', idOf(message.name)] }),
        queryClient.invalidateQueries({ queryKey: ['messages'] }),
      ]);
    } catch {
      // It stays unread; the letter's page has the button for it.
    }
  });
  useEffect(() => {
    if (name === undefined || settled.current === name) return;
    if (read) {
      settled.current = name;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(() => void mark(), READ_MS);
    };
    watch();
    document.addEventListener('visibilitychange', watch);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', watch);
    };
  }, [name, read]);
}
