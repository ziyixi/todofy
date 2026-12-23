/** What programs can be given, or what one was, as the page and a program read it (api.ui.v1.Directory). */
import { DirectorySchema, type Directory } from '@ziyixi/proto/api/ui/v1/program_pb';
import { create } from '@ziyixi/proto/protobuf';
import { CATALOG, nameOf } from './catalog.ts';
import { refusalOf, type StoredGrant } from './grants.ts';
import { CHANGES_PER_MINUTE, READS_PER_MINUTE } from './limits.ts';

const SUMMARY_MAX = 200;

/** A comment's first sentence, without the references the proto's reader follows; a long one is cut. */
export function summaryOf(description: string): string {
  const [first = ''] = description.split(/(?<=[^.]\.)\s|\n\n/, 1);
  const sentence = first.replace(/\s*\(AIP-\d+(?:, AIP-\d+)*\)/g, '').replace(/\s+/g, ' ');
  return sentence.length <= SUMMARY_MAX ? sentence : `${sentence.slice(0, SUMMARY_MAX).replace(/\W*\w*$/, '')}…`;
}

/** Every method, those only the page has included; with a grant, what it opens. */
export function directory(grant?: StoredGrant): Directory {
  const apps = CATALOG.apps.map((app) => ({
    app: app.app,
    title: app.title,
    personal: app.personal,
    methods: app.methods
      .filter((method) => grant === undefined || refusalOf(grant, { app, method }) === null)
      .map((method) => ({
        method: nameOf({ app, method }),
        summary: summaryOf(method.description),
        effect: method.effect,
        verb: method.verb,
        path: `/call/${app.app}${method.path}`,
        explanation: method.explanation,
      })),
  }));
  return create(DirectorySchema, {
    name: 'directory',
    apps: apps.filter(({ methods }) => methods.length > 0),
    readsPerMinute: READS_PER_MINUTE,
    changesPerMinute: CHANGES_PER_MINUTE,
  });
}
