// The skill's text (assistant-tools.ts), bundled by Wrangler, esbuild in the runtime tests and the unit tests' transform.
declare module '*.md' {
  const text: string;
  export default text;
}
