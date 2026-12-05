import type { Json } from "@/types/database";

/**
 * A value on its way into a json/jsonb column. An interface (or a
 * `Record<string, unknown>`) has no `Json` index signature, so TypeScript
 * will not accept it for a `Json` column even when every field it holds is
 * plain JSON. This states that at the one place the value crosses into the
 * column, instead of casting the whole database client to `any` — which
 * also switched off the checks on every column name and filter around it.
 * Nothing is converted: the client serialises the value exactly as before.
 */
export function asJson(value: object | string | number | boolean | null): Json {
  return value as Json;
}

/** A json column read back as an object, or null when it holds anything else. */
export function jsonObject(value: Json | null | undefined): { [key: string]: Json | undefined } | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
