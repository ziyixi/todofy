/** Dropbox's two hosts, in front of the fake Storage's own tests use: what is left of the backups when the account is gone. */
import { FakeDropbox } from '../../../storage/worker/test/runtime/fake-dropbox.ts';
import { Outside } from './outside.ts';

export class Dropbox extends Outside {
  readonly #fake: FakeDropbox;

  constructor() {
    const fake = new FakeDropbox();
    fake.childrenOnly = true;
    const answer = (request: Request) => fake.fetch(request);
    super({ 'https://api.dropboxapi.com': answer, 'https://content.dropboxapi.com': answer });
    this.#fake = fake;
  }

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
