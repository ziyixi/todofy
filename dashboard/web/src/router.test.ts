import { LEGACY_ANCHORS, parseHash, routeHash } from './router'

describe('hash routes', () => {
  it('parses the views, 事项 and their details', () => {
    expect(parseHash('')).toEqual({ view: 'home' })
    expect(parseHash('#/')).toEqual({ view: 'home' })
    expect(parseHash('#/flows')).toEqual({ view: 'flows' })
    expect(parseHash('#/flows/mail-to-task')).toEqual({ view: 'flows', flow: 'mail-to-task' })
    expect(parseHash('#/flows/mail-to-task/ingest')).toEqual({ view: 'flows', flow: 'mail-to-task', stage: 'ingest' })
    expect(parseHash('#/cloudflare')).toEqual({ view: 'cloudflare' })
    expect(parseHash('#/cloudflare/worker/todofy-core')).toEqual({ view: 'cloudflare', script: 'todofy-core' })
    expect(parseHash('#/ops')).toEqual({ view: 'ops' })
    expect(parseHash('#/items')).toEqual({ view: 'items' })
    expect(parseHash('#/items/M-17')).toEqual({ view: 'items', item: 'M-17' })
    expect(parseHash('#/items/state/needs_owner')).toEqual({ view: 'items', state: 'needs_owner' })
  })

  it('falls back safely on anything else', () => {
    expect(parseHash('#/nothing')).toEqual({ view: 'home' })
    expect(parseHash('#/flows/Bad Id')).toEqual({ view: 'flows' })
    expect(parseHash('#/cloudflare/worker/<x>')).toEqual({ view: 'cloudflare' })
    expect(parseHash('#/flows/a/b/c')).toEqual({ view: 'flows' })
    // The retired per-app path of the Codex detail opens 操作与记录.
    expect(parseHash('#/ops/codex-gateway')).toEqual({ view: 'ops' })
    // A bad stage keeps the flow.
    expect(parseHash('#/flows/mail-to-task/Bad Stage')).toEqual({ view: 'flows', flow: 'mail-to-task' })
    // An item that is not M-<n>, or a state that is not one, opens the list.
    expect(parseHash('#/items/17')).toEqual({ view: 'items' })
    expect(parseHash('#/items/M-0')).toEqual({ view: 'items' })
    expect(parseHash('#/items/state/pending')).toEqual({ view: 'items' })
  })

  it('maps the v1 section anchors', () => {
    expect(parseHash('#apps')).toEqual({ view: 'home' })
    expect(parseHash('#quota')).toEqual({ view: 'cloudflare' })
    expect(parseHash('#canary')).toEqual({ view: 'flows', flow: 'mail-to-task' })
    expect(parseHash('#actions')).toEqual({ view: 'ops' })
    expect(parseHash('#digest')).toEqual({ view: 'ops' })
    for (const target of Object.values(LEGACY_ANCHORS)) expect(routeHash(parseHash(target))).toBe(target)
  })

  it('round-trips canonical hashes', () => {
    for (const hash of ['#/', '#/flows', '#/flows/daily-newsletter', '#/flows/daily-newsletter/fetch', '#/cloudflare', '#/cloudflare/worker/home', '#/ops',
      '#/items', '#/items/M-17', '#/items/state/shelved']) {
      expect(routeHash(parseHash(hash))).toBe(hash)
    }
  })
})
