import { test, expect } from "@playwright/test";
import {
  looksLikePhoto,
  photoType,
  splitPicked,
  walkEntries,
  type EntryLike,
  type PickedFile,
} from "../src/lib/photo-folder";

/** RFC-009 §4, M2: a folder becomes a list of photos. */

const file = (name: string, type = "") => new File([new Uint8Array([1, 2, 3])], name, { type });

test("photos are told from everything else a real folder holds", () => {
  expect(looksLikePhoto(file("IMG_0001.JPG"))).toBe(true);
  expect(looksLikePhoto(file("a.webp", "image/webp"))).toBe(true);
  expect(looksLikePhoto(file("IMG_0002.HEIC"))).toBe(true); // kept, so it can be named
  expect(looksLikePhoto(file("scan.gif", "image/gif"))).toBe(true);
  expect(looksLikePhoto(file(".DS_Store"))).toBe(false);
  expect(looksLikePhoto(file("._IMG_0001.jpg"))).toBe(false); // a macOS resource fork
  expect(looksLikePhoto(file("IMG_0001.jpg.json", "application/json"))).toBe(false); // Takeout
  expect(looksLikePhoto(file("clip.mp4", "video/mp4"))).toBe(false);
  expect(looksLikePhoto(file("Thumbs.db"))).toBe(false);
});

test("an empty File.type is filled from the extension, and a real type wins", () => {
  expect(photoType(file("a.avif"))).toBe("image/avif");
  expect(photoType(file("a.JPEG"))).toBe("image/jpeg");
  expect(photoType(file("a.heic"))).toBe("image/heic");
  expect(photoType(file("a.png", "image/png"))).toBe("image/png");
  expect(photoType(file("notes.txt"))).toBe("");
});

test("splitPicked keeps photos in natural folder order and counts the rest", () => {
  const picked: PickedFile[] = ["b/IMG_10.jpg", "b/IMG_9.jpg", "a/x.jpg", "a/.DS_Store", "a/x.json"].map((path) => ({
    file: file(path.split("/").pop()!),
    path,
  }));
  const { photos, ignored } = splitPicked(picked);
  expect(photos.map((p) => p.path)).toEqual(["a/x.jpg", "b/IMG_9.jpg", "b/IMG_10.jpg"]);
  expect(ignored).toBe(2);
});

/** A directory whose reader hands out its children `batch` at a time, then []. */
function dir(fullPath: string, children: EntryLike[], batch = 2): EntryLike {
  return {
    isFile: false,
    isDirectory: true,
    name: fullPath.split("/").pop()!,
    fullPath,
    createReader: () => {
      let at = 0;
      return {
        readEntries: (ok) => {
          const out = children.slice(at, at + batch);
          at += batch;
          setTimeout(() => ok(out), 0);
        },
      };
    },
  };
}
function fileEntry(fullPath: string, broken = false): EntryLike {
  return {
    isFile: true,
    isDirectory: false,
    name: fullPath.split("/").pop()!,
    fullPath,
    file: (ok, fail) => (broken ? fail?.(new Error("unreadable")) : ok(file(fullPath.split("/").pop()!))),
  };
}

test("walkEntries follows nested folders across batched reads", async () => {
  const tree = dir("/Holiday", [
    fileEntry("/Holiday/1.jpg"),
    fileEntry("/Holiday/2.jpg"),
    fileEntry("/Holiday/3.jpg"),
    dir("/Holiday/Day 2", [fileEntry("/Holiday/Day 2/4.jpg"), fileEntry("/Holiday/Day 2/5.jpg"), fileEntry("/Holiday/Day 2/6.jpg")]),
    fileEntry("/Holiday/7.jpg"),
  ]);
  const found = await walkEntries([tree]);
  expect(found.map((p) => p.path).sort()).toEqual([
    "Holiday/1.jpg",
    "Holiday/2.jpg",
    "Holiday/3.jpg",
    "Holiday/7.jpg",
    "Holiday/Day 2/4.jpg",
    "Holiday/Day 2/5.jpg",
    "Holiday/Day 2/6.jpg",
  ]);
});

test("one unreadable file doesn't lose the rest of the folder", async () => {
  const found = await walkEntries([
    dir("/F", [fileEntry("/F/a.jpg"), fileEntry("/F/broken.jpg", true), fileEntry("/F/c.jpg")]),
  ]);
  expect(found.map((p) => p.path)).toEqual(["F/a.jpg", "F/c.jpg"]);
});
