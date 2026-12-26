import test from 'node:test';
import assert from 'node:assert/strict';
import { detailOf, idOf, query, quote, reasonOf, sendMessage } from './owner-api.mjs';
import { downloadMessage } from '../src/api-messages.ts';
import { endpoint, environment, message, session } from './native-env.mjs';

test('the overview counts stopped letters once, only until another delivery takes over', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-28T12:00:00Z') });
  const env = environment();
  const api = await session(env);
  const target = await endpoint(api);
  const id = await message(env);
  const stopped = async () => {
    const answer = await api('GET', '/overview');
    assert.equal(answer.status, 200);
    return answer.data.failed_delivery_count ?? 0;
  };
  const first = await sendMessage(api, id, target.id);
  const event = idOf(first.data.delivery.name);
  const fail = async (key) =>
    env.DB.prepare("UPDATE deliveries SET state='failed',last_error='http_401' WHERE event_id=?").bind(key).run();
  await fail(event);
  const counts = [await stopped()];
  const resend = async (key) => {
    const result = await api('POST', '/deliveries/' + key + ':resend', {
      request_id: crypto.randomUUID(),
      endpoint: 'endpoints/' + target.id,
      message_etag: (await api('GET', '/messages/' + id)).data.etag,
    });
    assert.equal(result.status, 200);
    return idOf(result.data.delivery.name);
  };
  const second = await resend(event);
  counts.push(await stopped());
  await fail(second);
  counts.push(await stopped());
  const third = await resend(second);
  await env.DB.prepare("UPDATE deliveries SET state='delivered',delivered_at=? WHERE event_id=?")
    .bind(new Date().toISOString(), third)
    .run();
  counts.push(await stopped());
  assert.deepEqual(counts, [1, 0, 1, 0]);
  const counters = await env.DB.prepare(
    'SELECT deliveries_failed,deliveries_delivered FROM app_counters WHERE id=1',
  ).first();
  assert.equal(counters.deliveries_failed, 2);
  assert.equal(counters.deliveries_delivered, 1);
});

test('retention shortening requires an owner/etag/policy-bound preview and never deletes content in the settings request', async () => {
  const env = environment(),
    api = await session(env);
  const id = await message(env, { received_at: new Date(Date.now() - 60 * 86400000).toISOString() });
  await env.DB.prepare('UPDATE messages SET retention_policy_version=NULL WHERE id=?').bind(id).run();
  const policy = 'raw_retention_days=3&content_retention_days=20&ledger_retention_days=180&resolved_retention_days=60';
  const update = (body, extra = '') =>
    api('PATCH', `/settings?update_mask=raw_retention_days,content_retention_days${extra}`, {
      etag: '1',
      raw_retention_days: 3,
      content_retention_days: 20,
      ...body,
    });
  const unconfirmed = await update({});
  assert.deepEqual([unconfirmed.status, reasonOf(unconfirmed.data)], [400, 'RETENTION_CONFIRMATION_REQUIRED']);
  const preview = await api('GET', `/settings:previewRetentionPolicy?${policy}&apply_existing=true`);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(
    [
      preview.data.etag,
      preview.data.historical_message_count,
      preview.data.candidate_count,
      preview.data.apply_existing,
    ],
    ['1', 1, 1, true],
  );
  const token = encodeURIComponent(preview.data.confirmation_token);
  // The token binds the exact policy: another period, or a save without the history it previewed, is refused.
  assert.equal(
    reasonOf(
      (await update({ content_retention_days: 25 }, `&retention_confirmation=${token}&apply_existing=true`)).data,
    ),
    'RETENTION_CONFIRMATION_REQUIRED',
  );
  assert.equal(
    reasonOf((await update({}, `&retention_confirmation=${token}`)).data),
    'RETENTION_CONFIRMATION_REQUIRED',
  );
  const saved = await update({}, `&retention_confirmation=${token}&apply_existing=true`);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(
    [
      saved.data.raw_retention_days,
      saved.data.content_retention_days,
      saved.data.etag,
      saved.data.lifecycle_policy_version,
    ],
    [3, 20, '2', 2],
  );
  assert.equal(
    (await env.DB.prepare('SELECT content_deleted_at FROM messages WHERE id=?').bind(id).first()).content_deleted_at,
    null,
  );
  const staleSettings = await api('PATCH', '/settings?update_mask=send_paused', { etag: '1', send_paused: true });
  assert.deepEqual([staleSettings.status, reasonOf(staleSettings.data)], [409, 'ETAG_MISMATCH']);
  assert.deepEqual(detailOf(staleSettings.data, 'mailhero.ui.v2.Settings'), saved.data);
  // Lengthening and switching a period off need no preview; a mask naming a field without a value clears it.
  const forever = await api(
    'PATCH',
    '/settings?update_mask=raw_retention_days,content_retention_days,resolved_retention_days',
    { etag: '2' },
  );
  assert.equal(forever.status, 200, JSON.stringify(forever.data));
  assert.deepEqual(
    [forever.data.raw_retention_days, forever.data.content_retention_days, forever.data.resolved_retention_days],
    [undefined, undefined, undefined],
  );
  const rule = await api('PATCH', '/settings?update_mask=raw_retention_days,content_retention_days', {
    etag: '3',
    raw_retention_days: 40,
    content_retention_days: 30,
  });
  assert.deepEqual(
    [rule.status, reasonOf(rule.data), rule.data.error.details[0].metadata],
    [400, 'INVALID_RETENTION_POLICY', { rule: 'raw_after_content' }],
  );
  for (const mask of ['', '*'])
    assert.equal(
      (await api('PATCH', `/settings?update_mask=${mask}`, { etag: '3', send_paused: true })).status,
      400,
      mask,
    );
  // The ledger period is never cleared (Settings.ledger_retention_days): no value, or 0, breaks its days rule.
  for (const body of [{ etag: '3' }, { etag: '3', ledger_retention_days: 0 }]) {
    const ledger = await api('PATCH', '/settings?update_mask=ledger_retention_days', body);
    assert.deepEqual(
      [ledger.status, reasonOf(ledger.data), ledger.data.error.details[0].metadata],
      [400, 'INVALID_RETENTION_POLICY', { rule: 'days_range' }],
    );
  }
  assert.equal((await api('GET', '/settings')).data.ledger_retention_days, 180);
  assert.equal((await api('GET', '/settings:previewRetentionPolicy?ledger_retention_days=30')).status, 400);
});

test('message API searches Chinese body, exposes safe details and optimistic read state', async () => {
  const env = environment(),
    api = await session(env),
    id = await message(env);
  const other = await message(env, { subject: 'Other', text: 'unrelated body' });
  const list = await api('GET', `/messages${query({ filter: quote('独立服务') })}`);
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.deepEqual(
    list.data.messages.map((item) => item.name),
    [`messages/${id}`],
  );
  assert.equal(list.data.messages[0].snippet, '独立服务测试正文');
  assert.equal(list.data.messages[0].delivery_state, 'unarranged');
  const filtered = await api(
    'GET',
    `/messages${query({ filter: `parse_state = READY AND delivery_state = UNARRANGED AND has_attachments = false` })}`,
  );
  assert.deepEqual(filtered.data.messages.map((item) => idOf(item.name)).sort(), [id, other].sort());
  for (const filter of [
    '"a" "b"',
    'parse_state = ready',
    'parse_state = READY parse_state = FAILED',
    'has_attachments = yes',
    'receive_time >= 2026',
    'subject = x',
    'a OR b',
    '-x',
    'receive_time >= "yesterday"',
    'receive_time <= "2026-09-25T00:00:00"',
    'receive_time >= "2026-02-30T00:00:00Z"',
  ]) {
    const refused = await api('GET', `/messages${query({ filter })}`);
    // Outside the filter's grammar, a malformed time included (the IDL): BAD_REQUEST, not INVALID_TIME_RANGE.
    assert.deepEqual([refused.status, reasonOf(refused.data)], [400, 'BAD_REQUEST'], filter);
  }
  const window = await api(
    'GET',
    `/messages${query({ filter: 'receive_time >= "2000-01-01T00:00:00+08:00" receive_time <= "2999-01-01T00:00:00Z"' })}`,
  );
  assert.equal(window.status, 200, JSON.stringify(window.data));
  assert.equal(
    (await api('GET', `/messages${query({ filter: quote('x'.repeat(201)) })}`)).status,
    400,
    'a search over 200 characters',
  );
  const detail = await api('GET', `/messages/${id}`);
  assert.equal(detail.data.subject, '中文合成邮件');
  assert.equal(detail.data.raw_download_uri, `/api/v2/messages/${id}/raw`);
  const content = await api('GET', `/messages/${id}/content`);
  assert.equal(content.data.text, '独立服务测试正文');
  assert.equal(JSON.stringify([detail.data, content.data]).includes('parsed/'), false);
  const read = await api('PATCH', `/messages/${id}?update_mask=read`, { read: true, etag: detail.data.etag });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.data.read, true);
  assert.ok(read.data.read_time);
  const stale = await api('PATCH', `/messages/${id}?update_mask=read`, { read: false, etag: detail.data.etag });
  assert.deepEqual([stale.status, reasonOf(stale.data)], [409, 'ETAG_MISMATCH']);
  assert.deepEqual(detailOf(stale.data, 'mailhero.ui.v2.Message'), read.data);
  // The detail is the owner's resource as GET answers it: no storage key, no mail beyond what GET shows.
  assert.equal(JSON.stringify(stale.data).includes('raw/'), false);
  assert.equal(
    (await api('PATCH', `/messages/${crypto.randomUUID()}?update_mask=read`, { read: false, etag: '1' })).status,
    404,
  );
  const raw = await api('GET', `/messages/${id}/raw`);
  assert.equal(raw.status, 200);
  assert.match(raw.response.headers.get('Content-Disposition'), /^attachment/);
  assert.equal(raw.response.headers.get('Cache-Control'), 'no-store');
  assert.equal(raw.response.headers.get('X-Content-Type-Options'), 'nosniff');
  // Pages: a page token belongs to its filter.
  const first = await api('GET', `/messages?page_size=1`);
  assert.equal(first.data.messages.length, 1);
  assert.ok(first.data.next_page_token);
  const second = await api('GET', `/messages?page_size=1&page_token=${first.data.next_page_token}`);
  assert.equal(second.data.messages.length, 1);
  assert.notEqual(second.data.messages[0].name, first.data.messages[0].name);
  assert.equal(second.data.next_page_token, undefined);
  assert.equal(
    (
      await api(
        'GET',
        `/messages${query({ page_size: 1, page_token: first.data.next_page_token, filter: quote('x') })}`,
      )
    ).status,
    400,
  );
  assert.equal((await api('GET', '/messages?page_size=-1')).status, 400);
});

test('send/retry/cancel/resend use durable IDs and deleted content cannot be sent or downloaded', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api),
    id = await message(env);
  const action = crypto.randomUUID();
  const first = await sendMessage(api, id, target.id, action);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const duplicate = await sendMessage(api, id, target.id, action);
  assert.equal(duplicate.data.delivery.name, first.data.delivery.name);
  const eventID = idOf(first.data.delivery.name);
  assert.equal(first.data.delivery.message, `messages/${id}`);
  assert.equal(first.data.delivery.endpoint, `endpoints/${target.id}`);
  const frozen = await api('GET', `/deliveries/${eventID}/payload`);
  const payload = JSON.parse(frozen.data.body);
  assert.equal(payload.event_id, eventID);
  assert.equal(payload.type, 'mail.received.v1');
  assert.equal(
    frozen.data.body,
    await (await env.MAIL_STORE.get(`payload/${eventID}.json`)).text(),
    'the exact frozen bytes',
  );
  assert.match(frozen.data.body_sha256, /^[0-9a-f]{64}$/);
  const second = await sendMessage(api, id, target.id);
  assert.deepEqual([second.status, reasonOf(second.data)], [409, 'DELIVERY_EXISTS']);
  const cancel = await api('POST', `/deliveries/${eventID}:cancel`, { request_id: crypto.randomUUID() });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.state, 'cancelled');
  const again = await api('POST', `/deliveries/${eventID}:cancel`, { request_id: crypto.randomUUID() });
  assert.deepEqual([again.status, reasonOf(again.data)], [400, 'NOT_CANCELLABLE']);
  const retry = await api('POST', `/deliveries/${eventID}:retry`, { request_id: crypto.randomUUID() });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.name, `deliveries/${eventID}`);
  assert.deepEqual([retry.data.state, retry.data.retry_mode], ['pending', 'once']);
  assert.equal(JSON.parse((await api('GET', `/deliveries/${eventID}/payload`)).data.body).event_id, eventID);
  const currentMessage = (await api('GET', `/messages/${id}`)).data;
  const stale = await api('POST', `/deliveries/${eventID}:resend`, {
    request_id: crypto.randomUUID(),
    endpoint: `endpoints/${target.id}`,
    message_etag: String(Number(currentMessage.etag) + 1),
  });
  assert.deepEqual([stale.status, reasonOf(stale.data)], [409, 'ETAG_MISMATCH']);
  assert.deepEqual(detailOf(stale.data, 'mailhero.ui.v2.Message'), currentMessage);
  const resend = await api('POST', `/deliveries/${eventID}:resend`, {
    request_id: crypto.randomUUID(),
    endpoint: `endpoints/${target.id}`,
    message_etag: currentMessage.etag,
  });
  assert.equal(resend.status, 200, JSON.stringify(resend.data));
  // The three methods that make a delivery answer it alike: the response's `delivery`.
  assert.deepEqual(Object.keys(resend.data), ['delivery']);
  assert.notEqual(resend.data.delivery.name, `deliveries/${eventID}`);
  assert.equal(resend.data.delivery.generation, 2);
  assert.equal(resend.data.delivery.source_delivery, `deliveries/${eventID}`);
  const latest = (await api('GET', `/messages/${id}`)).data;
  const deletion = await api('POST', `/messages/${id}:clearContent`, {
    request_id: crypto.randomUUID(),
    etag: latest.etag,
  });
  assert.equal(deletion.status, 200, JSON.stringify(deletion.data));
  assert.ok(deletion.data.content_delete_time);
  assert.equal(deletion.data.raw_download_uri, undefined);
  const raw = await api('GET', `/messages/${id}/raw`);
  assert.deepEqual([raw.status, reasonOf(raw.data)], [410, 'CONTENT_DELETED']);
  const deletedSend = await sendMessage(api, id, target.id);
  assert.deepEqual([deletedSend.status, reasonOf(deletedSend.data)], [400, 'CONTENT_DELETED']);
  assert.equal((await api('GET', `/deliveries/${eventID}/payload`)).data.body, undefined);
  assert.deepEqual((await api('GET', `/messages/${id}/content`)).data, { name: `messages/${id}/content` });
});

test('a lost action acknowledgement still resolves the original event after endpoint changes', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api),
    id = await message(env),
    actionID = crypto.randomUUID();
  const first = await sendMessage(api, id, target.id, actionID);
  assert.equal(first.status, 200);
  // Model the commit/response boundary: the delivery exists, but the API's
  // separate action completion did not become visible to the caller.
  await env.DB.prepare('UPDATE ui_actions SET result_ref=NULL,http_status=NULL WHERE action_request_id=?')
    .bind(actionID)
    .run();
  assert.equal(
    (
      await api('PATCH', `/endpoints/${target.id}?update_mask=uri`, {
        etag: target.etag,
        uri: 'https://consumer.example.org/hooks/v2',
      })
    ).status,
    200,
  );
  const retry = await sendMessage(api, id, target.id, actionID);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.delivery.name, first.data.delivery.name);
  assert.equal((await api('GET', '/deliveries')).data.deliveries.length, 1);
});

test('a cleared message with objects still pending removal serves neither parsed text nor raw bytes', async () => {
  const env = environment(),
    api = await session(env),
    id = await message(env);
  const raw = await downloadMessage(env, id);
  assert.equal(raw.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(raw.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  await raw.body.cancel();
  await env.DB.prepare('UPDATE messages SET content_deleted_at=? WHERE id=?').bind(new Date().toISOString(), id).run();
  assert.deepEqual((await api('GET', `/messages/${id}/content`)).data, { name: `messages/${id}/content` });
  await assert.rejects(downloadMessage(env, id), { code: 'content_deleted' });
});

test('only reparses an eligible, live source whose previous parse has ended', async () => {
  const env = environment(),
    api = await session(env);
  for (const state of ["raw_expired_at='2026-01-01T00:00:00Z'", "parse_state='parsing'", "origin='synthetic_test'"]) {
    const id = await message(env);
    await env.DB.prepare(`UPDATE messages SET ${state} WHERE id=?`).bind(id).run();
    const reply = await api('POST', `/messages/${id}:reparse`, { request_id: crypto.randomUUID() });
    assert.equal(reply.status, state.startsWith('origin') ? 404 : 400);
  }
  assert.equal(env.jobs.length, 0);
});

test('the same reparse action cannot overwrite a result committed before its batch', async (t) => {
  const env = environment(),
    api = await session(env),
    id = await message(env);
  const batch = env.DB.batch.bind(env.DB);
  t.mock.method(env.DB, 'batch', async (statements) => {
    await env.DB.prepare('UPDATE ui_actions SET result_ref=?,http_status=202 WHERE result_ref IS NULL').bind(id).run();
    return batch(statements);
  });
  const reply = await api('POST', `/messages/${id}:reparse`, { request_id: crypto.randomUUID() });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.parse_state, 'ready');
});

test('refuses an archived endpoint before requesting a delivery', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api),
    id = await message(env);
  await env.DB.prepare('UPDATE webhook_endpoints SET archived_at=? WHERE id=?')
    .bind(new Date().toISOString(), target.id)
    .run();
  const result = await sendMessage(api, id, target.id);
  assert.equal(result.status, 404);
  assert.equal(env.DB.sqlite.prepare('SELECT count(*) AS n FROM deliveries').get().n, 0);
});
