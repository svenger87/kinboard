import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PhotoBlobCache,
  PhotoRotation,
  type PhotoLoader,
} from "../src/lib/screensaver-photo-cache";

/**
 * The screensaver's photo bookkeeping (lib/screensaver-photo-cache.ts):
 *
 * - full-size blobs leaked when the screensaver was dismissed mid-load, or
 *   when the mid-interval preload and the rotation tick fetched the same
 *   photo at once (the first object URL was overwritten, never revoked);
 * - the cache and the running order were keyed by position in the list, so
 *   after a refetch the next photo could be the old list's picture, and the
 *   information line (read from the new list at the old position) described
 *   another photo — with Unsplash, crediting the wrong photographer.
 */

interface Photo {
  id: string;
  url: string;
  metadata?: { photographer?: string };
}

/** A loader whose loads finish only when the test says so. */
function controlledLoader() {
  let made = 0;
  const calls: { url: string; signal: AbortSignal; finish: (ok?: boolean) => void }[] = [];
  const revoked: string[] = [];
  const load: PhotoLoader = (url, signal) =>
    new Promise((resolve) => {
      calls.push({
        url,
        signal,
        finish: (ok = true) => resolve(ok ? { blobUrl: `blob:${url}#${++made}`, aspect: 1.5 } : null),
      });
    });
  return { load, calls, revoked, revoke: (u: string) => revoked.push(u) };
}

test.describe("PhotoBlobCache", () => {
  test("a load that finishes after dispose revokes its URL instead of leaking it", async () => {
    const l = controlledLoader();
    const cache = new PhotoBlobCache<Photo>(l.load, l.revoke);
    const pending = cache.ensure({ id: "a", url: "/a.jpg" });
    cache.dispose();
    expect(l.calls[0].signal.aborted).toBe(true);
    l.calls[0].finish();
    expect(await pending).toBeNull();
    expect(l.revoked).toEqual(["blob:/a.jpg#1"]);
    expect(cache.size).toBe(0);
  });

  test("preload and tick asking for one photo share a single load", async () => {
    const l = controlledLoader();
    const cache = new PhotoBlobCache<Photo>(l.load, l.revoke);
    const photo = { id: "a", url: "/a.jpg" };
    const preload = cache.ensure(photo);
    const tick = cache.ensure(photo);
    expect(l.calls).toHaveLength(1);
    l.calls[0].finish();
    const [p, t] = await Promise.all([preload, tick]);
    expect(p).toBe(t);
    expect(p?.blobUrl).toBe("blob:/a.jpg#1");
    expect(l.revoked).toEqual([]);
    // A third ask is served from the cache.
    expect(await cache.ensure(photo)).toBe(p);
    expect(l.calls).toHaveLength(1);
  });

  test("dispose revokes everything held; retain revokes what is not kept", async () => {
    const l = controlledLoader();
    const cache = new PhotoBlobCache<Photo>(l.load, l.revoke);
    for (const id of ["a", "b", "c"]) {
      const p = cache.ensure({ id, url: `/${id}.jpg` });
      l.calls.at(-1)!.finish();
      await p;
    }
    cache.retain(["b", "c"]);
    expect(l.revoked).toEqual(["blob:/a.jpg#1"]);
    cache.dispose();
    expect(l.revoked.sort()).toEqual(["blob:/a.jpg#1", "blob:/b.jpg#2", "blob:/c.jpg#3"]);
    expect(cache.size).toBe(0);
    // And nothing new is loaded afterwards.
    expect(await cache.ensure({ id: "d", url: "/d.jpg" })).toBeNull();
    expect(l.calls).toHaveLength(3);
  });

  test("a failed load is not cached and can be tried again", async () => {
    const l = controlledLoader();
    const cache = new PhotoBlobCache<Photo>(l.load, l.revoke);
    const first = cache.ensure({ id: "a", url: "/a.jpg" });
    l.calls[0].finish(false);
    expect(await first).toBeNull();
    const second = cache.ensure({ id: "a", url: "/a.jpg" });
    expect(l.calls).toHaveLength(2);
    l.calls[1].finish();
    expect((await second)?.blobUrl).toBe("blob:/a.jpg#1");
  });

  test("a loaded photo keeps its own metadata whatever the list does next", async () => {
    const l = controlledLoader();
    const cache = new PhotoBlobCache<Photo>(l.load, l.revoke);
    const listBefore: Photo[] = [
      { id: "u1", url: "/u1.jpg", metadata: { photographer: "Ana" } },
      { id: "u2", url: "/u2.jpg", metadata: { photographer: "Ben" } },
    ];
    const p = cache.ensure(listBefore[1]);
    l.calls[0].finish();
    const shown = await p;
    // The hourly refetch: a new set, and position 1 is someone else's photo.
    const listAfter: Photo[] = [
      { id: "u7", url: "/u7.jpg", metadata: { photographer: "Cleo" } },
      { id: "u8", url: "/u8.jpg", metadata: { photographer: "Dan" } },
    ];
    expect(shown?.photo.metadata?.photographer).toBe("Ben");
    // The new photo at the same position is not served the old picture.
    expect(cache.get(listAfter[1].id)).toBeUndefined();
  });
});

test.describe("PhotoRotation", () => {
  const seeded = () => {
    let x = 42;
    return () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  };

  test("deals every id once before repeating", () => {
    const r = new PhotoRotation(seeded());
    const ids = ["a", "b", "c", "d", "e"];
    let current: string | null = null;
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      current = r.next(ids, current);
      seen.push(current!);
    }
    expect([...seen].sort()).toEqual(ids);
  });

  test("peek names exactly the photo next() will take", () => {
    const r = new PhotoRotation(seeded());
    const ids = ["a", "b", "c", "d"];
    let current: string | null = null;
    for (let i = 0; i < 12; i++) {
      const peeked = r.peek(ids, current);
      current = r.next(ids, current);
      expect(current).toBe(peeked);
    }
  });

  test("after a refetch it only deals ids of the new list", () => {
    const r = new PhotoRotation(seeded());
    const before = ["a", "b", "c", "d"];
    let current = r.next(before, null);
    r.next(before, current);
    const after = ["x", "y", "z"];
    const dealt = new Set<string>();
    for (let i = 0; i < 6; i++) {
      current = r.next(after, current);
      dealt.add(current!);
    }
    expect([...dealt].sort()).toEqual(after);
  });

  test("the same photos in a new order keep the bag going", () => {
    const r = new PhotoRotation(seeded());
    const ids = ["a", "b", "c", "d"];
    const first = r.next(ids, null)!;
    const reordered = [...ids].reverse();
    const rest = [r.next(reordered, first)!, r.next(reordered, first)!, r.next(reordered, first)!];
    expect([first, ...rest].sort()).toEqual(ids);
  });

  test("an empty list deals nothing", () => {
    expect(new PhotoRotation().next([], null)).toBeNull();
  });
});

test("iCloud and uploaded photo lists are refetched on a timer, inside the hour their links live", () => {
  // staleTime alone refetches nothing on a screen nobody touches.
  for (const file of ["use-icloud.ts", "use-family-photos.ts"]) {
    const src = readFileSync(join(__dirname, "../src/hooks", file), "utf8");
    const interval = /refetchInterval:\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(src);
    expect(interval, file).not.toBeNull();
    expect(Number(interval![1]), file).toBeLessThan(60);
  }
});
