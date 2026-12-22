import { web } from '../../tools/config/eslint.mjs';

// Merchant and account names are untrusted text: the web preset bans raw HTML.
export default web(import.meta.dirname);
