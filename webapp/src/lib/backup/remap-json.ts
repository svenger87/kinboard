/**
 * Row ids inside JSON columns, for /api/import.
 *
 * A restore gives every row a fresh id, and the column remap only reaches
 * columns that are references. Some references sit inside JSON instead: a
 * Home layout's per-child widget (`options.personId`, and an item id like
 * `schedule:<person id>`), the default layouts per orientation in
 * `layout_defaults`, a room named in the Home Assistant settings. Left alone
 * they point at rows of the family the backup came from.
 *
 * Only ids of rows in the same backup are rewritten: `resolve` answers for
 * those and nothing else, so a UUID that is not a row of the backup — a
 * camera's own id, a Home Assistant dashboard's — is left exactly as it was.
 * Every row gets a fresh id, so an old id of the backup's own is stale by
 * definition wherever it appears. Keys are rewritten as well as values, for
 * maps keyed by a person.
 */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function remapIdsInJson(value: unknown, resolve: (oldId: string) => string | undefined): unknown {
  if (typeof value === "string") {
    return value.replace(UUID, (id) => resolve(id) ?? resolve(id.toLowerCase()) ?? id);
  }
  if (Array.isArray(value)) return value.map((v) => remapIdsInJson(v, resolve));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[remapIdsInJson(key, resolve) as string] = remapIdsInJson(v, resolve);
    }
    return out;
  }
  return value;
}
