import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { PhotoUploadQueue, countQueue, type QueueDeps, type UploadOutcome } from "../src/lib/photo-upload-queue";

/**
 * RFC-009 §4, M2: the folder drop's queue. One file at a time, every file
 * ends somewhere, a failure doesn't stop the files after it, a failed file can
 * be retried, and a photo the library already has is skipped.
 */

interface FakeFile {
  name: string;
  size: number;
  bytes: string;
}
const f = (name: string, bytes = name, size = 1000): FakeFile => ({ name, size, bytes });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function harness(opts: { library?: string[]; fail?: Set<string>; existsThrows?: boolean; hashThrows?: boolean } = {}) {
  const library = new Set((opts.library ?? []).map(sha));
  const fail = opts.fail ?? new Set<string>();
  const uploads: string[] = [];
  const existsCalls: string[] = [];
  const deps: QueueDeps<FakeFile> = {
    hash: async (file) => {
      if (opts.hashThrows) throw new Error("no hash");
      return sha(file.bytes);
    },
    exists: async (hash) => {
      existsCalls.push(hash);
      if (opts.existsThrows) throw new Error("offline");
      return library.has(hash);
    },
    upload: async (file): Promise<UploadOutcome> => {
      uploads.push(file.name);
      if (fail.has(file.name)) throw new Error("storage_failed");
      // The route's own check, which is what answers when the pre-check couldn't.
      if (library.has(sha(file.bytes))) return { kind: "duplicate" };
      library.add(sha(file.bytes));
      return { kind: "done" };
    },
  };
  const queue = new PhotoUploadQueue<FakeFile>(deps);
  const add = (files: FakeFile[], ignored = 0) =>
    queue.add(files.map((file) => ({ file, path: `Folder/${file.name}`, type: "image/jpeg" })), ignored);
  const status = () => Object.fromEntries(queue.getSnapshot().items.map((i) => [i.file.name, i.status]));
  return { queue, add, status, uploads, existsCalls, fail, library };
}

test("a failed file doesn't stop the ones after it", async () => {
  const h = harness({ fail: new Set(["2.jpg"]) });
  await h.add([f("1.jpg"), f("2.jpg"), f("3.jpg")]);
  expect(h.status()).toEqual({ "1.jpg": "done", "2.jpg": "failed", "3.jpg": "done" });
  expect(h.uploads).toEqual(["1.jpg", "2.jpg", "3.jpg"]);
  const failed = h.queue.getSnapshot().items.find((i) => i.status === "failed")!;
  expect(failed.reason).toBe("storage_failed");
  expect(h.queue.getSnapshot().running).toBe(false);
});

test("retrying a failed file uploads only that file", async () => {
  const h = harness({ fail: new Set(["2.jpg"]) });
  await h.add([f("1.jpg"), f("2.jpg"), f("3.jpg")]);
  h.fail.clear();
  const failed = h.queue.getSnapshot().items.find((i) => i.status === "failed")!;
  await h.queue.retry(failed.id);
  expect(h.status()).toEqual({ "1.jpg": "done", "2.jpg": "done", "3.jpg": "done" });
  expect(h.uploads).toEqual(["1.jpg", "2.jpg", "3.jpg", "2.jpg"]);
});

test("retryFailed retries every failed file and nothing else", async () => {
  const h = harness({ fail: new Set(["1.jpg", "3.jpg"]) });
  await h.add([f("1.jpg"), f("2.jpg"), f("3.jpg"), f("big.jpg", "big", 99 * 1024 * 1024)]);
  expect(countQueue(h.queue.getSnapshot().items)).toMatchObject({ done: 1, failed: 2, rejected: 1 });
  h.fail.delete("1.jpg");
  await h.queue.retryFailed();
  expect(h.status()).toEqual({ "1.jpg": "done", "2.jpg": "done", "3.jpg": "failed", "big.jpg": "rejected" });
  expect(h.uploads.slice(3)).toEqual(["1.jpg", "3.jpg"]);
});

test("retry does nothing to a file that didn't fail", async () => {
  const h = harness();
  await h.add([f("1.jpg")]);
  const [item] = h.queue.getSnapshot().items;
  await h.queue.retry(item.id);
  expect(h.uploads).toEqual(["1.jpg"]);
});

test("a photo already in the library is skipped before it is uploaded", async () => {
  const h = harness({ library: ["old"] });
  await h.add([f("new.jpg", "new"), f("again.jpg", "old")]);
  expect(h.status()).toEqual({ "new.jpg": "done", "again.jpg": "duplicate" });
  expect(h.uploads).toEqual(["new.jpg"]);
});

test("the same bytes twice in one drop: the second is a duplicate, unasked", async () => {
  const h = harness();
  await h.add([f("a.jpg", "same"), f("copy of a.jpg", "same")]);
  expect(h.status()).toEqual({ "a.jpg": "done", "copy of a.jpg": "duplicate" });
  expect(h.uploads).toEqual(["a.jpg"]);
  expect(h.existsCalls).toHaveLength(1);
});

test("dropping the same folder again uploads nothing", async () => {
  const h = harness();
  const folder = [f("1.jpg"), f("2.jpg"), f("3.jpg")];
  await h.add(folder);
  await h.add(folder);
  expect(countQueue(h.queue.getSnapshot().items)).toMatchObject({ total: 6, done: 3, duplicate: 3 });
  expect(h.uploads).toHaveLength(3);
});

test("no pre-check (no hash, or the check is unreachable): the route still says duplicate", async () => {
  for (const opts of [{ hashThrows: true }, { existsThrows: true }]) {
    const h = harness({ library: ["old"], ...opts });
    await h.add([f("again.jpg", "old"), f("new.jpg", "new")]);
    expect(h.status(), JSON.stringify(opts)).toEqual({ "again.jpg": "duplicate", "new.jpg": "done" });
    expect(h.uploads).toEqual(["again.jpg", "new.jpg"]);
  }
});

test("rejected files are named, not uploaded, and not offered a retry", async () => {
  const h = harness();
  const queue = h.queue;
  await queue.add([
    { file: f("IMG.HEIC"), path: "IMG.HEIC", type: "image/heic" },
    { file: f("huge.jpg", "huge", 26 * 1024 * 1024), path: "huge.jpg", type: "image/jpeg" },
    { file: f("scan.gif"), path: "scan.gif", type: "image/gif" },
    { file: f("ok.jpg"), path: "ok.jpg", type: "image/jpeg" },
  ]);
  const items = queue.getSnapshot().items;
  expect(items.map((i) => [i.status, i.reason])).toEqual([
    ["rejected", "heic"],
    ["rejected", "size"],
    ["rejected", "type"],
    ["done", undefined],
  ]);
  expect(h.uploads).toEqual(["ok.jpg"]);
  await queue.retry(items[0].id);
  expect(queue.getSnapshot().items[0].status).toBe("rejected");
});

test("the route's own refusal (an undecodable file) ends as rejected", async () => {
  const queue = new PhotoUploadQueue<FakeFile>({
    hash: async (file) => sha(file.bytes),
    exists: async () => false,
    upload: async () => ({ kind: "rejected", reason: "undecodable" }),
  });
  await queue.add([{ file: f("x.jpg"), path: "x.jpg", type: "image/jpeg" }]);
  expect(queue.getSnapshot().items[0]).toMatchObject({ status: "rejected", reason: "undecodable" });
});

test("files added while a run is going join it; one file uploads at a time", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order: string[] = [];
  const queue = new PhotoUploadQueue<FakeFile>({
    hash: async (file) => sha(file.bytes),
    exists: async () => false,
    upload: async (file) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      order.push(file.name);
      inFlight--;
      return { kind: "done" };
    },
  });
  const first = queue.add([{ file: f("1.jpg"), path: "1.jpg", type: "image/jpeg" }]);
  const second = queue.add([{ file: f("2.jpg"), path: "2.jpg", type: "image/jpeg" }]);
  await Promise.all([first, second]);
  expect(order).toEqual(["1.jpg", "2.jpg"]);
  expect(maxInFlight).toBe(1);
});

test("the snapshot tells subscribers about every step, and counts the ignored files", async () => {
  const h = harness();
  const seen: string[] = [];
  h.queue.subscribe(() => {
    const s = h.queue.getSnapshot();
    seen.push(`${s.running ? "R" : "-"}:${s.items.map((i) => i.status).join(",")}`);
  });
  await h.add([f("1.jpg")], 4);
  expect(seen).toContain("R:uploading");
  expect(seen.at(-1)).toBe("-:done");
  expect(h.queue.getSnapshot().ignored).toBe(4);
  h.queue.clearFinished();
  expect(h.queue.getSnapshot()).toMatchObject({ items: [], ignored: 0 });
});
