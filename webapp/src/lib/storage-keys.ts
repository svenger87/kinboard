/**
 * Browser storage keys under the Tiedenwerk name, and the move from the old one.
 *
 * Every key this app keeps in localStorage or sessionStorage starts with
 * `tiedenwerk` and a separator (`tiedenwerk.palette`, `tiedenwerk_motion`,
 * `tiedenwerk:getting_started_collapsed`, `tiedenwerk-stale-bundle-retries`,
 * `tiedenwerk_layout_draft:<grid>:<id>`, …). Until the rename they started
 * with `kinboard` instead, separator and rest unchanged. A wall screen that
 * updates must keep its palette, text size, layout drafts and the rest, so the
 * old keys are moved over:
 *
 *  - STORAGE_MIGRATION_INIT_SCRIPT, inline in the root layout before every
 *    other script, renames every old key in both storages on page load. It
 *    runs before the palette/motion/festival init scripts and before any
 *    bundle, so nothing reads a key before it has moved. Prefix keys (drafts,
 *    per-plugin dismissals) move with it: the rule is the prefix, not a list.
 *  - readStoredItem() is the same fallback for one key, for a reader that
 *    could run where the init script didn't (a test page, an old cached HTML
 *    shell served by the service worker).
 *
 * A key that exists under both names keeps the new value; the old one is
 * removed either way, so a key the app later removes can't come back from
 * the old name.
 *
 * Until 2.0: everything that names LEGACY_STORAGE_PREFIX goes then.
 */

export const STORAGE_PREFIX = "tiedenwerk";
/** The pre-rename prefix. Until 2.0. */
export const LEGACY_STORAGE_PREFIX = "kinboard";

/** `kinboard` followed by one of the separators the app used. Until 2.0. */
const LEGACY_KEY = /^kinboard([._:-])/;

/** The new name for an old key, or null when the key isn't one of ours. Until 2.0. */
export function renamedStorageKey(key: string): string | null {
  const m = LEGACY_KEY.exec(key);
  return m ? STORAGE_PREFIX + key.slice(LEGACY_STORAGE_PREFIX.length) : null;
}

/** The old name of a new key, or null. Until 2.0. */
export function legacyStorageKey(key: string): string | null {
  return key.startsWith(STORAGE_PREFIX) && /^[._:-]/.test(key.slice(STORAGE_PREFIX.length))
    ? LEGACY_STORAGE_PREFIX + key.slice(STORAGE_PREFIX.length)
    : null;
}

type KeyedStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/**
 * Renames every old key in one storage. Returns how many it moved. Until 2.0.
 * Never throws: private mode and a full quota are both possible here.
 */
export function migrateLegacyStorage(storage: KeyedStorage | null | undefined): number {
  if (!storage) return 0;
  let moved = 0;
  try {
    const old: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && renamedStorageKey(k)) old.push(k);
    }
    for (const k of old) {
      const next = renamedStorageKey(k)!;
      const value = storage.getItem(k);
      try {
        if (value !== null && storage.getItem(next) === null) {
          storage.setItem(next, value);
          moved++;
        }
        storage.removeItem(k);
      } catch {
        /* quota: leave the old key where it is, readStoredItem still finds it */
      }
    }
  } catch {
    /* storage unavailable */
  }
  return moved;
}

/**
 * getItem with the old name as a fallback: an old value is moved to the new
 * key on first read. SSR-safe through the caller passing no storage. Until 2.0
 * for the fallback; the read itself stays.
 */
export function readStoredItem(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(key);
    if (value !== null) return value;
    const legacy = legacyStorageKey(key);
    if (!legacy) return null;
    const old = storage.getItem(legacy);
    if (old === null) return null;
    try {
      storage.setItem(key, old);
      storage.removeItem(legacy);
    } catch {
      /* quota: still answer with the old value */
    }
    return old;
  } catch {
    return null;
  }
}

/**
 * The same as migrateLegacyStorage() for both storages, as a classic inline
 * script for the root layout (it must run before any other script, so it
 * can't be a module). e2e/storage-keys.spec.ts runs this string against the
 * same cases as the function. Until 2.0.
 */
export const STORAGE_MIGRATION_INIT_SCRIPT = `(function(){function m(s){try{var o=[],i,k;for(i=0;i<s.length;i++){k=s.key(i);if(k&&/${LEGACY_KEY.source}/.test(k))o.push(k)}for(i=0;i<o.length;i++){k=o[i];var n=${JSON.stringify(
  STORAGE_PREFIX,
)}+k.slice(${LEGACY_STORAGE_PREFIX.length}),v=s.getItem(k);try{if(v!==null&&s.getItem(n)===null)s.setItem(n,v);s.removeItem(k)}catch(e){}}}catch(e){}}try{m(localStorage)}catch(e){}try{m(sessionStorage)}catch(e){}})();`;
