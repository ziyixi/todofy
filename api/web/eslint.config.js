import { web } from '../../tools/config/eslint.mjs';

// What programs are called is the owner's own text: the web preset bans raw HTML.
export default web(import.meta.dirname);
