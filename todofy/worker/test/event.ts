/** A synthetic message for parsing and processing tests. */
export function validEventBytes(overrides: Record<string, unknown> = {}): Uint8Array {
  const base = {
    type: 'mail.received.v1',
    event_id: '11111111-1111-4111-8111-111111111111',
    received_at: '2026-10-01T12:00:00Z',
    message: {
      id: '22222222-2222-4222-8222-222222222222',
      from: [{ address: 'sender@example.org', name: 'Sender' }],
      to: [{ address: 'owner@example.org', name: '' }],
      subject: 'Test Subject',
      sent_at: null,
      rfc_message_id: null,
      text: 'Body content',
      attachments: [],
      ...overrides,
    },
  };
  return new TextEncoder().encode(JSON.stringify(base));
}
