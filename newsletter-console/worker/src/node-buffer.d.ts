// The one Node API the Worker uses: workerd provides node:buffer under the nodejs_compat flag (wrangler.toml), and the
// Workers types of this package carry no Node types.
declare module 'node:buffer' {
  /** Whether the bytes are well-formed UTF-8, checked natively without decoding them. */
  export function isUtf8(input: ArrayBuffer | ArrayBufferView): boolean;
}
