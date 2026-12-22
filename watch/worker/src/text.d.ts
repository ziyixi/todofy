// Text is bundled by Wrangler and by esbuild in runtime tests.
declare module '*.txt' {
  const text: string;
  export default text;
}
