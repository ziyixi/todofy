/**
 * What programs can be given (proto/api/catalog/v1): every method of every app that has the plugin `programs`, as the
 * build compiled them from the protos (tools/programs/README.md). A method is found here by its name or by the request
 * that calls it, the same way the app's own transcoder finds it (proto/ts/http-path.ts). Its name begins with the app,
 * because several apps answer the same service, such as common.backup.v1.BackupService.
 */
import { CatalogSchema, type App, type Catalog, type Method } from '@ziyixi/proto/api/catalog/v1/catalog_pb';
import {
  compareSpecificity,
  matchTemplate,
  parseTemplate,
  splitPath,
  type PathTemplate,
} from '@ziyixi/proto/http-path';
import { fromWire } from '@ziyixi/proto/wire-json';
import catalogJson from './programs-catalog.json';

export const CATALOG: Catalog = fromWire(CatalogSchema, catalogJson, { strict: true }).message;

/** A method and the app it is of. */
export interface Found {
  readonly app: App;
  readonly method: Method;
}

/** `watch/watch.ui.v1.WatchUiService.GetWatch`: what a grant, the record and an agent call a method. */
export const nameOf = ({ app, method }: Found): string => `${app.app}/${method.method}`;

interface Route extends Found {
  readonly template: PathTemplate;
}

const APPS = new Map<string, { readonly app: App; readonly routes: readonly Route[] }>(
  CATALOG.apps.map((app) => {
    const routes = app.methods.map((method) => ({ app, method, template: parseTemplate(method.path) }));
    return [app.app, { app, routes: routes.sort((a, b) => compareSpecificity(a.template, b.template)) }];
  }),
);
const METHODS = new Map<string, Found>(
  CATALOG.apps.flatMap((app) =>
    app.methods.map((method): [string, Found] => [nameOf({ app, method }), { app, method }]),
  ),
);

export const appNamed = (id: string): App | undefined => APPS.get(id)?.app;
export const methodNamed = (name: string): Found | undefined => METHODS.get(name);

/** The method a request to an app calls; the verbs its path takes when it is none of them; null for an unknown path. */
export function methodAt(app: string, verb: string, path: string): Found | { readonly allow: string } | null {
  const split = splitPath(path);
  if (split === null) return null;
  const routes = (APPS.get(app)?.routes ?? []).filter(({ template }) => matchTemplate(template, split) !== null);
  const route = routes.find(({ method }) => method.verb === verb);
  if (route !== undefined) return route;
  return routes.length === 0 ? null : { allow: [...new Set(routes.map(({ method }) => method.verb))].join(', ') };
}
