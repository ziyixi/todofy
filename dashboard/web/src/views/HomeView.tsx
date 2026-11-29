import type { HomeView as HomeViewData } from '../../../worker/src/api-types.ts'
import { toApiError } from '../api/client'
import type { useOpsInbox } from '../api/queries'
import { ActivityTimeline, ChangesLine, NeedsOwner, OpsStatusLine, SwitchesCard } from '../components/OpsCards'
import { WebsiteSyncPanel } from '../components/WebsiteSyncPanel'
import { Launcher } from '../components/Launcher'
import { Button, Notice } from '../components/ui'
import type { Reg } from '../lib/registry'

/**
 * 首页 `#/` (docs/design.md "Home's pages"; DESIGN 4.10): a line on the agent's health and the changes it has in effect
 * (only while there are any); then, on a wide screen in two columns, the cards that need the owner and the two switches
 * on the left, and on the right what the agent did lately above the apps, one status mark and one number each. A
 * phone shows the same order in one column. The inbox is read on its own (GetOpsInbox, by the app shell); the apps come
 * from the home view, which keeps the tiles' links while it loads or fails.
 */
export function HomeView({ registry, home, failed = false, inbox, now }: {
  registry: Reg
  home: HomeViewData | undefined
  failed?: boolean
  /** The inbox's query (the app shell's, which also counts the 事项 tab's badge). */
  inbox: ReturnType<typeof useOpsInbox>
  now: Date
}) {
  return (
    <div className="view view-home">
      <h1 className="visually-hidden">首页</h1>
      {inbox.data ? <OpsStatusLine inbox={inbox.data} now={now} /> : null}
      {inbox.data ? <ChangesLine reg={registry} changes={inbox.data.changes} switches={inbox.data.switches} now={now} /> : null}
      <div className="home-ops">
        <div className="home-ops-main">
          {inbox.data ? <NeedsOwner reg={registry} inbox={inbox.data} now={now} /> : null}
          {inbox.data ? <SwitchesCard switches={inbox.data.switches} /> : null}
          {inbox.isPending ? <div className="skeleton-block" aria-hidden="true" /> : null}
          {inbox.isError && !inbox.data ? (
            <div className="load-error">
              <Notice tone="danger" alert>
                无法读取事项：{toApiError(inbox.error).message}
              </Notice>
              <Button onClick={() => void inbox.refetch()}>重试</Button>
            </div>
          ) : null}
        </div>
        <div className="home-ops-side">
          {inbox.data ? <ActivityTimeline reg={registry} activity={inbox.data.activity} now={now} /> : null}
          <Launcher reg={registry} entries={failed ? [] : home?.entries} now={now} />
          {home ? <WebsiteSyncPanel status={home.website_sync} now={now} /> : null}
        </div>
      </div>
    </div>
  )
}
