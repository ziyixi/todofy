/**
 * ops-v1: the rules of the contract the IDL cannot express (README.md "Versioning and bounds"). Everything else (the
 * methods, every message, enum and code list, every value rule: formats, allowed values, sizes, bounds) is in
 * proto/ops/v1/ops.proto, whose generated code each app uses (`@ziyixi/proto/ops/v1/ops_pb`, the wire JSON types of
 * `ops_wire.ts`, the bounds through `fieldRules`); ops-v1.schema.json is generated from it.
 *
 * What is left here is about the time between calls, so no codec can check it: the caller keeps it. Dependency-free and
 * erasable-only TypeScript, imported by relative path (Home bundles it).
 */
export const OPS_LIMITS = {
  /** Callers poll status() no more often than this (each call runs a few bounded D1 queries). */
  statusMinIntervalSeconds: 600,
} as const;
