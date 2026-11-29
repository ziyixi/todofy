/**
 * Hash routes of the views (docs/design-v2.md §1) and of 事项 (docs/design.md "Home's pages"). Hash routing needs no
 * Worker change behind Access, and the old section anchors of v1 keep working through LEGACY_ANCHORS.
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { ViewId } from '../../worker/src/api-types.ts'

export type Route =
  | { readonly view: 'home' }
  | { readonly view: 'flows'; readonly flow?: string; readonly stage?: string }
  | { readonly view: 'cloudflare'; readonly script?: string }
  | { readonly view: 'ops' }
  | { readonly view: 'items'; readonly item?: string; readonly state?: string }

/** A tab: one of the views, or 事项 (which reads the inbox, not a view). */
export type TabId = ViewId | 'items'

const ITEM_ID = /^M-[1-9][0-9]{0,9}$/
const ITEM_STATES = ['new', 'in_progress', 'fixed_pending_verify', 'closed', 'harmless', 'needs_owner', 'approved_pending_fix', 'shelved']
const FLOW_ID = /^[a-z][a-z0-9-]{0,31}$/
const SCRIPT = /^[a-z0-9][a-z0-9_-]{0,62}$/

/** v1 section anchors → the route that now holds that content. */
export const LEGACY_ANCHORS: Readonly<Record<string, string>> = {
  '#apps': '#/',
  '#app-mail-hero': '#/ops',
  '#app-todofy': '#/ops',
  '#quota': '#/cloudflare',
  '#canary': '#/flows/mail-to-task',
  '#actions': '#/ops',
  '#digest': '#/ops',
}

/** A location hash → its route; anything unknown is 首页. */
export function parseHash(hash: string): Route {
  const legacy = Object.hasOwn(LEGACY_ANCHORS, hash) ? (LEGACY_ANCHORS[hash] as string) : hash
  const parts = legacy.replace(/^#\/?/, '').split('/').filter((part) => part !== '')
  const [view, ...rest] = parts
  if (view === 'flows') {
    // #/flows/<flow>[/<stage>]: an attention item opens its flow with that stage selected.
    const flow = (rest.length === 1 || rest.length === 2) && FLOW_ID.test(rest[0] as string) ? rest[0] : undefined
    if (flow === undefined) return { view: 'flows' }
    const stage = rest.length === 2 && FLOW_ID.test(rest[1] as string) ? rest[1] : undefined
    return stage === undefined ? { view: 'flows', flow } : { view: 'flows', flow, stage }
  }
  if (view === 'cloudflare') {
    const script = rest.length === 2 && rest[0] === 'worker' && SCRIPT.test(rest[1] as string) ? rest[1] : undefined
    return script === undefined ? { view: 'cloudflare' } : { view: 'cloudflare', script }
  }
  if (view === 'ops') return { view: 'ops' }
  if (view === 'items') {
    // #/items/M-17: one item; #/items/state/<state>: the list narrowed to one state.
    if (rest.length === 1 && ITEM_ID.test(rest[0] as string)) return { view: 'items', item: rest[0] as string }
    if (rest.length === 2 && rest[0] === 'state' && ITEM_STATES.includes(rest[1] as string)) return { view: 'items', state: rest[1] as string }
    return { view: 'items' }
  }
  return { view: 'home' }
}

/** The canonical hash of a route. */
export function routeHash(route: Route): string {
  switch (route.view) {
    case 'home':
      return '#/'
    case 'flows':
      if (route.flow === undefined) return '#/flows'
      return route.stage === undefined ? `#/flows/${route.flow}` : `#/flows/${route.flow}/${route.stage}`
    case 'cloudflare':
      return route.script === undefined ? '#/cloudflare' : `#/cloudflare/worker/${route.script}`
    case 'ops':
      return '#/ops'
    case 'items':
      if (route.item !== undefined) return `#/items/${route.item}`
      return route.state === undefined ? '#/items' : `#/items/state/${route.state}`
  }
}

/** The tab a route belongs to. */
export function routeView(route: Route): TabId {
  return route.view
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

/** The current route, following hashchange. A v1 anchor is replaced by its canonical hash in place. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash)
  useEffect(() => {
    if (Object.hasOwn(LEGACY_ANCHORS, hash)) window.history.replaceState(null, '', LEGACY_ANCHORS[hash])
  }, [hash])
  return parseHash(hash)
}
