# RFC-009 — Uploaded photo library

| | |
|---|---|
| **Status** | M1 implemented, shipped in 1.10.0 (#268): the `family_photos` table, upload, list and delete routes, signed URLs, `upload` as the fifth photo source for the screensaver, the photo widget and the Photos page, Settings → Photos (several files at once, one after another), and §3.4 for every source. Not built: M2 (§4), the folder drop with a progress list, resume after a failed file, and duplicate detection |
| **Date** | 2026-09-16 |
| **Target release** | unscheduled |
| **Depends on** | the photo source contract (`src/hooks/use-photo-source.ts`), Supabase storage, `sharp` |
| **Source** | Discussion #264, brainstorm 2026-09-16 |

---

## 1. What this is for

From discussion #264:

> Bei den Bildern - wäre es nicht möglich, als weitere Quell-Option einfach
> einen Ordner auf dem Rechner anzugeben, in dem die Bilder lokal liegen?
> Das wäre für mich das einfachste.

The literal request is a directory path. That answers it for people who can
edit a compose file and breaks for everyone else, and a folder inside a
container is not the folder on the asking person's laptop. The decision taken
in the brainstorm was the one already floated in the discussion reply: photos
are **uploaded through the webapp** and become a library Kinboard owns.

So this is a fifth photo source, sitting beside Immich, Unsplash, DLNA and
iCloud, and the first one whose contents Kinboard stores rather than borrows.

## 2. What already exists

- **A source contract.** `usePhotoSource` (screensaver) and `usePhotoLibrary`
  (the Photos page) switch on a `photo_source` setting. Adding a source means
  a branch in each and a settings section — a well-worn path, four times over.
- **An upload path.** `/api/recipes/upload-image` writes to storage with
  `createAdminClient()` after `requireSession` + `familyMatchesSession`.
- **A hard-won storage security rule.** `migration_device_images_bucket.sql`
  records it: the anon key ships to every browser, and with a client-facing
  write policy in place a plain `curl` uploaded an arbitrary object through
  Kong and could have overwritten a household's pictures. Buckets therefore
  carry **no** client-facing INSERT/UPDATE/DELETE policy; the server route is
  the only way in.
- **`sharp`**, already a dependency.

## 3. Decisions

### 3.1 Private bucket, signed URLs

The four existing buckets are `public = true`. This one is not.

Recipe photos and vehicle photos are things; these are pictures of somebody's
children, on an instance that — for `kinboard.app` and the demo — is reachable
from the internet. A public bucket means any URL that escapes is world-readable
for good. So: `family-photos` is private, and an authenticated route mints
short-lived signed URLs for the photos the caller's family owns.

Rejected: proxying every image through Next, like `/api/dlna/image`. That route
exists because a DLNA server speaks http to an https page — a mixed-content
problem, not an authorisation one. Here it would put every photo byte of a
cycling screensaver through the app server for no security gain over a signed
URL that expires.

Writes follow §2's rule exactly: no client-facing storage policy, one server
route holding `createAdminClient()`.

### 3.2 A table, not just a bucket

`family_photos` carries one row per photo: storage path, thumbnail path, mime,
byte size, **width, height**, `taken_at` from EXIF, `uploaded_at`.

Listing a bucket would have been less code and no migration. It also returns
names and sizes and nothing else — no capture date to order by, no dimensions,
and therefore no way to adapt to a photo's shape without downloading it first.
§3.4 is the reason this is not negotiable.

### 3.3 `sharp` runs once, on ingest

On upload: auto-rotate by the EXIF orientation flag so the stored pixels are
upright, record the post-rotation dimensions, and write one thumbnail beside
the original.

Rotating on ingest rather than trusting the browser matters because the
dimensions are being stored: a photo whose EXIF says "rotate 90°" is 4032x3024
on disk and 3024x4032 on screen, and a stored width that disagrees with what
the viewer sees would make every orientation decision in §3.4 wrong for
exactly the photos that need it most — phone portraits.

### 3.4 Orientation and aspect ratio

Every photo surface is `object-cover` today — `screensaver.tsx:569` and `:579`,
`photos-widget.tsx:111` inside a fixed `aspect-[4/3]`. On a 16:9 wall panel a
portrait phone photo is therefore cropped to its middle third: the faces go.

This is not an upload problem, it is a Kinboard problem, and it is fixed for
**all five sources**:

- The screensaver compares the photo's aspect with the viewport's. Close
  enough, and `object-cover` still wins — it fills the screen and crops
  nothing that matters. Far apart, and the photo is drawn `object-contain`
  over the black ground the screensaver already paints, so a portrait keeps
  its whole subject.
- The widget stops forcing `aspect-[4/3]` on whatever it is given.

### Correction: the backdrop is black, not blurred

An earlier draft of this section said a contained photo would sit over "a
blurred, darkened copy of itself" — the treatment a phone gallery uses. That
was written without checking `eslint.config.mjs`, which bans `backdrop-blur`
and `blur-2xl`/`blur-3xl` outright: *"Kiosk surfaces must not ask an ARM GPU
to composite a blur."* The rule exists because the policy had been stated in
four comments in `globals.css` and drifted anyway (audit KB-29), and the
screensaver — full-screen, animated, running for hours on a wall panel — is
the worst possible place to break it.

Plain `object-contain` over the black the screensaver already paints is what
a television does with a portrait video, costs nothing, and needs no
exception. Recorded rather than quietly changed, because "add a blurred
backdrop" is the obvious suggestion and will come up again.

### Where the dimensions come from

The uploaded library stores them (§3.2). The other four sources do not report
a size, so the fit falls back to what the browser measures on load
(`naturalWidth`/`naturalHeight`) and `cover` until then — the behaviour they
have today. That way the fix reaches all five sources rather than only the
one this RFC adds, without inventing dimensions nobody supplied.

Sources that cannot report dimensions fall back to today's behaviour rather
than guessing; the uploaded library always can.

## 4. Phases

**M1 (this RFC's scope).** Migration, upload route for one or a few files at a
time, list and delete routes, signed URLs, the `upload` source wired into both
hooks, a Settings → Photos section, and §3.4 in full.

**M2.** The folder drop: many files at once, a progress list, resume after a
failed file, duplicate detection. M1's route is the thing M2 calls repeatedly,
so M2 is UI and orchestration rather than new plumbing.

### M2 as built

- **Ways in.** "Add a folder" (`<input webkitdirectory>`, offered only where
  the browser has it) and dropping files or a folder on the card
  (`webkitGetAsEntry`, falling back to the dropped files alone). Both need no
  secure context. Files in the folder that aren't photos (`.DS_Store`,
  Takeout's `.json`, videos, macOS `._` forks) are counted, not listed.
- **One queue, one file at a time**, through the unchanged M1 route and its
  limits. Every file ends as added, duplicate, rejected (HEIC, too large, a
  format the library doesn't take, undecodable — no retry, it would give the
  same answer) or failed (network, server — retried one by one or all at
  once). A failure never stops the files after it. The queue lives outside
  the page, so leaving Settings → Photos doesn't end a run.
- **Duplicates by content hash** — SHA-256 of the uploaded bytes, before the
  route rotates and re-encodes them. The route computes it and is the answer
  that counts (`family_photos.content_sha256`, unique per family,
  `migrations/109`); the browser hashes the same bytes first (Web Crypto, or a
  plain implementation on a plain-http address, where Web Crypto is missing)
  and asks `/api/photos/duplicates`, so dropping a folder again — the way to
  carry on after a run that stopped — sends only the new photos. "Resume"
  therefore needs no saved state: the library itself remembers.
- **No backfill.** Photos from before M2 stored only the re-encoded image, so
  the hash of what was uploaded can't be recovered; they keep a NULL hash and
  aren't recognised as duplicates.
- **HEIC** stays rejected, now named per file in the list; conversion is still
  waiting for someone to hit it (§5).

## 5. Risks

**HEIC.** iPhones produce `image/heic`. `sharp`'s prebuilt binaries generally
ship without HEIF decode, so these uploads would fail — and iPhone owners are a
large part of who asked. M1 rejects unsupported types with a message naming the
format rather than a generic failure; deciding between client-side conversion
and a decoder is left to M2, informed by whether anyone actually hits it.

**Objects outlive rows when a family is deleted.** `family_photos.family_id`
cascades, so removing a family takes its rows with it — and nothing takes the
storage objects, because only `/api/photos/[id]` removes those. A deleted
household's photographs would stay on the disk indefinitely. Found while
cleaning up after a manual test, not designed for. Not fixed in M1 because the
fix belongs with whatever else deleting a family has to tidy up rather than
bolted onto this table alone; `storage.protect_delete()` already refuses
direct deletes from `storage.objects`, so the cleanup has to go through the
Storage API either way.

**Disk.** A family library is unbounded and lands on the self-hoster's disk.
M1 enforces a per-file size cap and shows the library's total size; it does not
impose a quota, because it is their disk.

## 6. Testing

Pure logic — the aspect decision, the mime/size gate — is unit-tested. The
storage rules get the same treatment `rls-coverage.spec.ts` gives the others:
assert the bucket is private and that no client-facing write policy exists,
and prove the guard by breaking it.
