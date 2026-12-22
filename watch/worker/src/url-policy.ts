/**
 * Which URLs a watch may fetch (../../docs/design.md §4): the shared rule for a stranger's address
 * (@ziyixi/worker-kit/public-url), with this deployment's own names. It is applied when the owner saves a watch and again
 * to every redirect hop; `http:` only when the watch allows it (the UI warns).
 */
import { publicRedirect, publicUrl, type UrlPolicy } from '@ziyixi/worker-kit/public-url';
import { OWN_SUFFIXES } from './deployment.ts';
import { URI_MAX } from './limits.ts';

/** `http:` is allowed too (FetchPolicy.allow_http). */
export type UriPolicy = Pick<UrlPolicy, 'allowHttp'>;

const RULE = { own: OWN_SUFFIXES, max: URI_MAX };

/** The URL a watch may fetch, normalized (fragment dropped), or null when the policy refuses it. */
export const checkUri = (text: string, { allowHttp }: UriPolicy): URL | null => publicUrl(text, { ...RULE, allowHttp });

/** A redirect's Location resolved against the current URL and checked like a saved URI, or null. */
export const checkRedirect = (location: string, from: URL, { allowHttp }: UriPolicy): URL | null =>
  publicRedirect(location, from, { ...RULE, allowHttp });
