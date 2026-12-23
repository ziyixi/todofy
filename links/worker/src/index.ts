/**
 * Worker "links" (../../docs/design.md): the owner's short links on s.ziyixi.science and the owner API and launcher
 * under /_/. A redirect is one D1 read by primary key. The LinksBackup object's Alarm runs the daily backup
 * and restores an empty database a bounded step at a time (backup-object.ts). Home uses Ops (ops-v1) and programs use
 * LinksApi (tools/programs). There is no cron trigger or queue.
 */
import '@ziyixi/tracing/worker';
import { backupObject, type Env } from './env.ts';
import { handleRequest } from './http.ts';
import { destination } from './targets.ts';

// The runtime's URL class is JavaScript since workerd 1.20261216, compiled at its first use in an isolate: about 0.5 ms
// that every redirect's first request paid, for its destination and for D1's own client (searchParams). Used once here,
// it is compiled while the isolate starts, outside any request's CPU.
destination('https://example.com/a?b#c', 'append', 'd');
new URL('https://example.com/').searchParams.set('a', 'b');

/** Whether this isolate armed the backup's Alarm: once is enough, since every Alarm sets the next. */
let armed = false;

export default {
  fetch(request, env, ctx): Promise<Response> {
    // The owner's half (Access in front of it) arms the backup's Alarm, so the first backup needs no other app. A
    // short link never does: a redirect stays one D1 read and nothing else.
    if (!armed && new URL(request.url).pathname.startsWith('/_/')) {
      armed = true;
      ctx.waitUntil(
        Promise.resolve(backupObject(env)?.arm()).catch(() => {
          armed = false;
        }),
      );
    }
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;

export { LinksBackup } from './backup-object.ts';
export { LinksApi } from './links-api.ts';
export { Ops } from './ops.ts';
