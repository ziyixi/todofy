import type { HomeView as HomeViewData } from '../../../worker/src/api-types.ts';
import { toApiError } from '../api/client';
import type { useOpsInbox } from '../api/queries';
import { AppGrid } from '../components/AppCard';
import {
  ActivityTimeline,
  ChangesLine,
  NeedsOwner,
  OpsStatusLine,
  PasskeyActivityLine,
  SwitchesCard,
} from '../components/OpsCards';
import { Button, Column, Columns, Notice, Section } from '../components/ui';
import { appGroups, type Reg } from '../lib/registry';
import { routeHash } from '../router';

/**
 * 首页 `#/` (docs/design.md "Home's pages"; DESIGN 4.10): a line on the agent's health, the changes in effect and what
 * the owner's passkeys did lately (each only while there are any); then, two columns on a wide screen, the cards that need the owner and the two switches on the
 * left, and on the right what the agent did lately above the apps, one card each with one status mark and one number,
 * each opening the app's page. A phone shows the same order in one column. The inbox is read on its own (GetOpsInbox,
 * by the app shell); the apps come from the home view, whose cards keep their links while it loads or fails.
 */
export function HomeView({
  registry,
  home,
  failed = false,
  inbox,
  now,
}: {
  registry: Reg;
  home: HomeViewData | undefined;
  failed?: boolean;
  /** The inbox's query (the app shell's, which also counts the 事项 tab's badge). */
  inbox: ReturnType<typeof useOpsInbox>;
  now: Date;
}) {
  // Every app, site and background service in one grid; Home itself and the platform's own entries are on 应用.
  const entries = appGroups(registry)
    .filter(({ group }) => group.id !== 'hidden')
    .flatMap(({ entries: list }) => list);
  return (
    <div className="view">
      <h1 className="visually-hidden">首页</h1>
      {inbox.data ? (
        <div className="stack">
          <OpsStatusLine inbox={inbox.data} now={now} />
          <ChangesLine reg={registry} changes={inbox.data.changes} switches={inbox.data.switches} now={now} />
          <PasskeyActivityLine reg={registry} activity={inbox.data.passkey_activity ?? []} now={now} />
        </div>
      ) : null}
      <Columns>
        <Column>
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
        </Column>
        <Column>
          {inbox.data ? <ActivityTimeline reg={registry} activity={inbox.data.activity} now={now} /> : null}
          <Section id="home-apps" title="应用" aside={<a href={routeHash({ view: 'apps' })}>全部应用 →</a>}>
            <AppGrid entries={entries} states={failed ? [] : home?.entries} now={now} label="应用" />
          </Section>
        </Column>
      </Columns>
    </div>
  );
}
