"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const currentYear = () => new Date().getUTCFullYear();

/**
 * The site is built ahead of time, and only when its code or content changes, so a year the build writes stays there
 * after New Year. The page arrives with the build's year, and the browser then shows the year it is.
 */
export function CurrentYear({ built }: { built: number }) {
  return useSyncExternalStore(subscribe, currentYear, () => built);
}
