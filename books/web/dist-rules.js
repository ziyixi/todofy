// What dist/ holds besides the page and its assets (tools/bundle-size/finish-dist.mjs): what makes it an app that starts
// without a network (@ziyixi/offline-shell).
export const also = [/^sw\.js$/, /^manifest\.webmanifest$/, /^icons\/[\w-]+\.(?:svg|png)$/];
