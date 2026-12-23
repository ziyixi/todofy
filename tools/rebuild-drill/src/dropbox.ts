/** The owner's Dropbox as Storage sees it, by the fake Storage's own tests use: the one place the second copies are in
 * when the account is gone. */
import { FakeDropbox } from '../../../storage/worker/test/runtime/fake-dropbox.ts';
import type { Service } from './outside.ts';

export const DROPBOX_ORIGINS = ['https://api.dropboxapi.com', 'https://content.dropboxapi.com'];

export class Dropbox {
  readonly #fake = new FakeDropbox();

  constructor() {
    this.#fake.childrenOnly = true;
  }

  /** Every request to Dropbox's origins that is for no other Dropbox app than Storage's. */
  readonly service: Service = (request) => this.#fake.fetch(request);

  /** The files of a namespace, by their path in it. */
  files(namespace: string): ReadonlyMap<string, Uint8Array> {
    const root = `/namespaces/${namespace}/`;
    return new Map(
      [...this.#fake.files]
        .filter(([path]) => path.startsWith(root))
        .map(([path, { bytes }]) => [path.slice(root.length), bytes]),
    );
  }

  get namespaces(): string[] {
    return [...new Set([...this.#fake.files.keys()].map((path) => path.split('/')[2] ?? ''))].sort();
  }
}
