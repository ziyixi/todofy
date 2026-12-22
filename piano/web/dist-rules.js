// What the built page holds and names beyond the page and its files under assets/ (tools/bundle-size/finish-dist.mjs).

/** What makes it an app that starts offline (@ziyixi/offline-shell), and the files pdf.js reads by itself. */
export const also = [
  /^sw\.js$/,
  /^manifest\.webmanifest$/,
  /^icons\/[\w-]+\.(?:svg|png)$/,
  /^pdf-[\d.]+\/(?:wasm|cmaps|fonts)\/[\w-]+(?:\.(?:wasm|bcmap|pfb|ttf))?$/,
];

/** Names inside pdf.js: the namespaces of PDF forms, the licence of core-js, and what it tries a URL parser on. */
export const inert = [
  /^http:\/\/(?:ns\.adobe\.com|www\.xfa\.org\/schema)\//,
  /^http:\/\/www\.w3\.org\/(?:1999\/XSL\/Transform|2000\/09\/xmldsig#)$/,
  /^http:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0$/,
  /^https:\/\/github\.com\/zloirock\/core-js(?:\/blob\/v[\d.]+\/LICENSE)?$/,
  /^(?:http:\/\/example\.com|https:\/\/foo\.bar)$/,
];
