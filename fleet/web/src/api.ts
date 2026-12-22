import { FleetUiService } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { createHttpClient, type HttpCall } from '@ziyixi/proto/http-client';
import { keeping } from '@ziyixi/offline-shell/quick';
const send = (call: HttpCall): Promise<Response> =>
  fetch(call.url, { method: call.httpMethod, body: call.body, credentials: 'same-origin', redirect: 'error' });
/** The page opens with the answers it showed last. */
export const client = createHttpClient(
  FleetUiService,
  keeping(send, { only: [/\/(?:fleetStatus|nodes|runs)$/, /\/nodes\/[^/]+$/] }),
);
