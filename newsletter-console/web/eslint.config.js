import { web } from '../../tools/config/eslint.mjs';

// Model, feed and mail text is untrusted: the web preset bans raw HTML, and the mail HTML shows only in its sandboxed
// frame.
export default web(import.meta.dirname);
