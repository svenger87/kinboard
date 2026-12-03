/**
 * Turning "a folder" into a list of photo files. RFC-009 §4, M2.
 *
 * Two ways in, and neither is in every browser:
 *
 *  - the folder picker, `<input type="file" webkitdirectory>`: Chromium,
 *    Firefox and desktop Safari. Where it is missing the attribute is simply
 *    ignored and the input picks files, so the worst case is the M1 picker.
 *  - dropping a folder: `DataTransferItem.webkitGetAsEntry()` walks it, in
 *    Chromium, Firefox and Safari alike. Without it, a dropped folder arrives
 *    as nothing usable, and the dropped *files* (`dataTransfer.files`) are
 *    still taken.
 *
 * Neither needs a secure context, so both work on a plain-http LAN address.
 *
 * A real folder holds more than photos — `.DS_Store`, a video, Google
 * Takeout's `.json` sidecars, macOS's `._IMG_0001.jpg` resource forks. Those
 * are left out here, before anything is read, and counted, so the progress
 * list is about photos and a Takeout folder doesn't produce 500 red rows.
 * Anything that looks like a photo but isn't one we take (HEIC, an oversize
 * JPEG) does go through, so it can be named rather than silently dropped.
 */

/** A file, and where it was in the folder the person picked. */
export interface PickedFile {
  file: File;
  /** `Holiday/Day 2/IMG_0042.jpg`, or just the name for a loose file. */
  path: string;
}

/** Extensions a photo arrives with, mapped to the type the library uses. */
const PHOTO_EXTENSIONS: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  gif: "image/gif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
};

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * Whether a file from a folder is a photo at all (as opposed to whether the
 * library accepts it, which is lib/photo-upload-rules.ts's question).
 * Hidden files never are: on macOS `._name.jpg` is metadata, not a picture.
 */
export function looksLikePhoto(file: { name: string; type: string }): boolean {
  if (file.name.startsWith(".")) return false;
  if (file.type.startsWith("image/")) return true;
  return extension(file.name) in PHOTO_EXTENSIONS;
}

/**
 * The type to upload a file as. Browsers leave `File.type` empty for formats
 * the operating system doesn't register (`.avif` and `.heic` on older
 * Windows, for one), and the route refuses an empty type. The extension then
 * speaks for it; the server still checks the type and decodes the bytes, so
 * a file merely named `.jpg` gets no further than it would have.
 */
export function photoType(file: { name: string; type: string }): string {
  return file.type || PHOTO_EXTENSIONS[extension(file.name)] || "";
}

/** Photos first, in folder order; everything else only counted. */
export function splitPicked(picked: PickedFile[]): { photos: PickedFile[]; ignored: number } {
  const photos = picked.filter((p) => looksLikePhoto(p.file));
  photos.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  return { photos, ignored: picked.length - photos.length };
}

/** From an `<input type="file">`, folder picker or not. */
export function pickedFromInput(files: FileList | File[] | null): PickedFile[] {
  return Array.from(files ?? []).map((file) => ({
    file,
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}

/** Whether this browser's file input can pick a folder. */
export function supportsFolderPicker(): boolean {
  if (typeof document === "undefined") return false;
  return "webkitdirectory" in document.createElement("input");
}

// The slice of the File and Directory Entries API that is used. Spelled out
// so the walk can be tested with plain objects.
export interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (ok: (file: File) => void, fail?: (err: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: EntryLike[]) => void, fail?: (err: unknown) => void) => void };
}

/** How deep a dropped folder is followed. Guards a symlink loop, nothing else. */
const MAX_DEPTH = 32;

/**
 * Every file under some entries. `readEntries` returns a folder in batches
 * (100 at a time in Chromium) and an empty batch at the end, so it is called
 * until it says nothing more. A file or folder that can't be read is skipped
 * rather than ending the walk: one unreadable item in a holiday folder must
 * not lose the other 300.
 */
export async function walkEntries(entries: EntryLike[], depth = 0): Promise<PickedFile[]> {
  const out: PickedFile[] = [];
  for (const entry of entries) {
    if (entry.isFile && entry.file) {
      const file = await new Promise<File | null>((resolve) => entry.file!(resolve, () => resolve(null)));
      if (file) out.push({ file, path: entry.fullPath.replace(/^\/+/, "") || file.name });
    } else if (entry.isDirectory && entry.createReader && depth < MAX_DEPTH) {
      const reader = entry.createReader();
      const children: EntryLike[] = [];
      for (;;) {
        const batch = await new Promise<EntryLike[]>((resolve) => reader.readEntries(resolve, () => resolve([])));
        if (batch.length === 0) break;
        children.push(...batch);
      }
      out.push(...(await walkEntries(children, depth + 1)));
    }
  }
  return out;
}

/**
 * The files in a drop, walking any folders in it.
 *
 * Must be called synchronously inside the `drop` handler: the browser
 * empties `dataTransfer` once the handler returns, so everything is taken
 * from it first and only the folders are walked afterwards. A dropped file is
 * taken as the File the drop carries (`getAsFile`), not through its entry:
 * that is the one path every browser agrees on, and WebKit hands out a file
 * entry it then cannot read for files that didn't come from its own disk.
 */
export function pickedFromDrop(dataTransfer: DataTransfer): Promise<PickedFile[]> {
  const loose: PickedFile[] = [];
  const folders: EntryLike[] = [];
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== "file") continue;
    const getEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry;
    const entry = typeof getEntry === "function" ? getEntry.call(item) : null;
    if (entry?.isDirectory) {
      folders.push(entry);
      continue;
    }
    const file = item.getAsFile();
    if (file) loose.push({ file, path: file.name });
  }
  // No items at all (an old browser): the dropped files, without any folder's contents.
  if (loose.length === 0 && folders.length === 0) return Promise.resolve(pickedFromInput(dataTransfer.files));
  return walkEntries(folders).then((inside) => [...loose, ...inside]);
}
