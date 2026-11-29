/**
 * JSON-safe encoding for host values that may contain bigint (ExactNumeric /
 * Rational identities). Use wherever a structural key calls JSON.stringify.
 */
import type { Value } from "./values.ts";
import { unwrap } from "./values.ts";
import { isNumeric, isRational, numericKey } from "./rational.ts";

/** Recursively replace bigint with decimal strings; normalize Value shapes. */
export function stableJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (isRational(value))
    return ["rational", value.n.toString(), value.d.toString()];
  if ("kind" in value) {
    const v = unwrap(value as Value);
    switch (v.kind) {
      case "symbol":
        return ["symbol", v.name];
      case "literal":
        return isNumeric(v.value)
          ? ["literal", "rational", ...numericKey(v.value)]
          : ["literal", v.value];
      case "term":
      case "pack":
        return [
          v.kind,
          v.kind === "term" ? stableJsonValue(v.head) : null,
          v.body.map((f) => [f.label, stableJsonValue(f.value)]),
        ];
      case "postfix":
        return [
          "postfix",
          stableJsonValue(v.operator),
          stableJsonValue(v.operand),
        ];
      default:
        break;
    }
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      stableJsonValue(entry),
    ]),
  );
}

/** Stable string key for identities and dispatch signatures that may hold bigint. */
export function stableJsonKey(value: unknown): string {
  return JSON.stringify(stableJsonValue(value));
}
