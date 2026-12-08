// The shared stylesheets the owner console inlines: Wrangler bundles them as text (wrangler.toml [[rules]]), as do
// esbuild in the runtime tests and the unit tests' transform (vitest.config.ts).
declare module '*.css' {
  const text: string;
  export default text;
}
