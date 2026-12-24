/**
 * The fields of a wire answer that have a value. A field an answer always has is written as null when there is nothing to
 * say; one that came later is left out instead (proto/README.md, rule 4: a page or a program built before it still reads
 * the answer).
 */
export function given<T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)) as {
    [K in keyof T]?: Exclude<T[K], null>;
  };
}
