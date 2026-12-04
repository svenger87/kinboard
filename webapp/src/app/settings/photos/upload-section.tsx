"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Upload,
  Trash2,
  Loader2,
  Images,
  AlertCircle,
  FolderOpen,
  FolderInput,
  Check,
  CopyCheck,
  Ban,
  RotateCcw,
  Clock,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ConfirmDestructive } from "@/components/confirm-destructive";
import { toast } from "sonner";
import {
  useFamilyPhotos,
  useDeleteFamilyPhoto,
  usePhotoUploadQueue,
} from "@/hooks/use-family-photos";
import { ACCEPTED_PHOTO_TYPES, MAX_PHOTO_BYTES } from "@/lib/photo-upload-rules";
import {
  pickedFromDrop,
  pickedFromInput,
  photoType,
  splitPicked,
  supportsFolderPicker,
  type PickedFile,
} from "@/lib/photo-folder";
import { countQueue, type QueueCounts, type QueueItem, type QueueSnapshot } from "@/lib/photo-upload-queue";
import { formatNumber } from "@/i18n/format-number";
import { useIntlLocale } from "@/hooks/use-intl-locale";

function formatBytes(bytes: number, locale: string): string {
  if (bytes < 1024) return `${formatNumber(bytes, locale)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${formatNumber(value, locale, value < 10 ? 1 : 0)} ${units[unit]}`;
}

/**
 * The uploaded photo library. RFC-009 §4.
 *
 * Photos come in through the file picker, the folder picker (where the
 * browser has one) or by dropping files or a whole folder on this card. All
 * three feed one queue (lib/photo-upload-queue.ts) that uploads a file at a
 * time, lists each one with what became of it, carries on past a failure,
 * skips a photo the library already holds, and offers a retry for the ones
 * that failed on the way.
 */
export function UploadSection() {
  const t = useTranslations("settings.photos.upload");
  const intlLocale = useIntlLocale();
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  // Decided after mount: the server render has no document to ask.
  const [folderPicker, setFolderPicker] = useState(false);
  useEffect(() => setFolderPicker(supportsFolderPicker()), []);

  const { data, isLoading } = useFamilyPhotos();
  const remove = useDeleteFamilyPhoto();
  const { queue, snapshot } = usePhotoUploadQueue();

  const photos = data?.photos ?? [];
  const counts = countQueue(snapshot.items);

  function enqueue(picked: PickedFile[]) {
    const { photos: found, ignored } = splitPicked(picked);
    if (found.length === 0 && ignored === 0) return;
    void queue.add(
      found.map((p) => ({ file: p.file, path: p.path, type: photoType(p.file) })),
      ignored,
    );
  }

  function fromInput(input: HTMLInputElement | null) {
    if (!input) return;
    enqueue(pickedFromInput(input.files));
    input.value = "";
  }

  // The folder-picker input needs the attribute set on the element itself:
  // React drops the unknown `webkitdirectory` prop name's boolean.
  useEffect(() => {
    if (folderPicker && folderRef.current) folderRef.current.setAttribute("webkitdirectory", "");
  }, [folderPicker]);

  const dropHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      dragDepth.current++;
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      // Synchronously: the browser empties the drop's items once this returns.
      void pickedFromDrop(e.dataTransfer).then(enqueue);
    },
  };

  return (
    <Card className="relative p-4" data-testid="photo-upload-card" {...dropHandlers}>
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit] border-2 border-dashed border-primary bg-background">
          <div className="flex flex-col items-center gap-2 text-primary">
            <FolderInput className="size-8" />
            <p className="text-sm font-medium">{t("dropHere")}</p>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-medium">{t("heading")}</p>
          <p className="text-sm text-muted-foreground">{t("description")}</p>
          <p className="mt-1 hidden text-xs text-muted-foreground [@media(pointer:fine)]:block">
            {t("dropHint")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button onClick={() => filesRef.current?.click()}>
            <Upload className="size-4 mr-2" />
            {t("addButton")}
          </Button>
          {folderPicker && (
            <Button variant="outline" onClick={() => folderRef.current?.click()}>
              <FolderOpen className="size-4 mr-2" />
              {t("addFolderButton")}
            </Button>
          )}
        </div>
        <input
          ref={filesRef}
          type="file"
          multiple
          accept={ACCEPTED_PHOTO_TYPES.join(",")}
          className="hidden"
          data-testid="photo-files-input"
          onChange={(event) => fromInput(event.currentTarget)}
        />
        {/* No `accept` here: a folder picker that filters by type hides
            nothing useful and some browsers then refuse the folder. The
            queue sorts photos from everything else instead. */}
        <input
          ref={folderRef}
          type="file"
          multiple
          className="hidden"
          data-testid="photo-folder-input"
          onChange={(event) => fromInput(event.currentTarget)}
        />
      </div>

      {snapshot.items.length + snapshot.ignored > 0 && (
        <UploadProgress
          snapshot={snapshot}
          counts={counts}
          onRetry={(id) => void queue.retry(id)}
          onRetryAll={() => void queue.retryFailed()}
          onClear={() => queue.clearFinished()}
        />
      )}

      {/* RFC-009 §5: no quota — it is the self-hoster's disk — but they are
          told what the library costs them. */}
      {photos.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          {t("summary", { count: photos.length, size: formatBytes(data?.totalBytes ?? 0, intlLocale) })}
        </p>
      )}

      <div className="mt-4">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {t("loading")}
          </div>
        ) : photos.length === 0 ? (
          <div className="rounded-xl border border-border/40 bg-muted/20 px-4 py-8 text-center">
            <Images className="size-8 mx-auto mb-2 text-muted-foreground/40" />
            <p className="text-sm text-muted-foreground">{t("empty")}</p>
          </div>
        ) : (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
            {photos.map((photo) => (
              <div key={photo.id} className="group relative aspect-square overflow-hidden rounded-lg">
                {photo.thumbnailUrl ? (
                  /* Contained, not cropped: this grid is how somebody finds
                     the photo they want to delete, and a square crop of a
                     portrait hides exactly what identifies it. */
                  <img
                    src={photo.thumbnailUrl}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="absolute inset-0 size-full object-contain bg-muted/40"
                  />
                ) : (
                  <div className="absolute inset-0 grid place-items-center bg-muted/40">
                    <AlertCircle className="size-4 text-muted-foreground" />
                  </div>
                )}
                {/* Deleting removes the file for good, so it asks first. The
                    button is always shown and finger-sized: it used to appear
                    only on hover, which a touch screen never has, as a 22 px
                    target that deleted on a single tap. */}
                <ConfirmDestructive
                  title={t("deleteConfirmTitle")}
                  description={t("deleteConfirmBody")}
                  onConfirm={() => {
                    remove.mutate(photo.id, {
                      onError: () => toast.error(t("deleteFailed")),
                    });
                  }}
                >
                  <button
                    type="button"
                    aria-label={t("deleteAria")}
                    data-testid="upload-photo-delete"
                    className="absolute right-0 top-0 grid size-11 place-items-center text-white"
                  >
                    <span className="grid size-7 place-items-center rounded-md bg-black/60">
                      <Trash2 className="size-3.5" />
                    </span>
                  </button>
                </ConfirmDestructive>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

const STATUS_ICON = {
  queued: Clock,
  uploading: Loader2,
  done: Check,
  duplicate: CopyCheck,
  rejected: Ban,
  failed: AlertCircle,
} as const;

const STATUS_TONE = {
  queued: "text-muted-foreground",
  uploading: "text-primary",
  done: "text-emerald-600 dark:text-emerald-400",
  duplicate: "text-muted-foreground",
  rejected: "text-amber-600 dark:text-amber-400",
  failed: "text-destructive",
} as const;

/**
 * The progress list: one row per photo with what became of it, a summary
 * line, and the retry for files that failed on the way. Rejected files
 * (HEIC, too large) get no retry, because it would give the same answer.
 */
function UploadProgress({
  snapshot,
  counts,
  onRetry,
  onRetryAll,
  onClear,
}: {
  snapshot: QueueSnapshot;
  counts: QueueCounts;
  onRetry: (id: number) => void;
  onRetryAll: () => void;
  onClear: () => void;
}) {
  const t = useTranslations("settings.photos.upload");
  const intlLocale = useIntlLocale();
  const percent = counts.total ? Math.round((counts.finished / counts.total) * 100) : 100;
  const anyHeic = snapshot.items.some((i) => i.status === "rejected" && i.reason === "heic");

  function statusText(item: QueueItem): string {
    switch (item.status) {
      case "queued":
        return t("status.queued");
      case "uploading":
        return t("status.uploading");
      case "done":
        return t("status.done");
      case "duplicate":
        return item.reason === "filled" ? t("status.duplicateFilled") : t("status.duplicate");
      case "failed":
        return t("status.failed");
      case "rejected":
        switch (item.reason) {
          case "heic":
            return t("status.heic");
          case "size":
            return t("status.size", { max: formatBytes(MAX_PHOTO_BYTES, intlLocale) });
          case "empty":
            return t("status.empty");
          case "undecodable":
            return t("status.undecodable");
          default:
            return t("status.type");
        }
    }
  }

  return (
    <section className="mt-4 rounded-xl border border-border/60 p-3" aria-label={t("progressAria")} data-testid="photo-upload-progress">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium" aria-live="polite">
          {snapshot.running
            ? t("progressRunning", { finished: counts.finished, total: counts.total })
            : t("progressDone", { total: counts.total })}
        </p>
        {(counts.failed > 0 || !snapshot.running) && (
          <div className="flex gap-2">
            {counts.failed > 0 && (
              <Button size="sm" variant="outline" onClick={onRetryAll}>
                <RotateCcw className="size-3.5 mr-1.5" />
                {t("retryAll", { count: counts.failed })}
              </Button>
            )}
            {!snapshot.running && (
              <Button size="sm" variant="ghost" onClick={onClear}>
                {t("clearList")}
              </Button>
            )}
          </div>
        )}
      </div>

      <Progress value={percent} className="mt-2 h-1.5" />

      <p className="mt-2 text-xs text-muted-foreground" data-testid="photo-upload-summary">
        {[
          t("summaryAdded", { count: counts.done }),
          counts.duplicate > 0 && t("summaryDuplicates", { count: counts.duplicate }),
          counts.rejected > 0 && t("summaryRejected", { count: counts.rejected }),
          counts.failed > 0 && t("summaryFailed", { count: counts.failed }),
          snapshot.ignored > 0 && t("summaryIgnored", { count: snapshot.ignored }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {anyHeic && <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">{t("heicBody")}</p>}

      {snapshot.items.length > 0 && (
        <ul className="mt-3 max-h-64 overflow-y-auto divide-y divide-border/40 text-sm">
          {snapshot.items.map((item) => {
            const Icon = STATUS_ICON[item.status];
            return (
              <li
                key={item.id}
                className="flex items-center gap-2 py-1.5"
                data-testid="photo-upload-row"
                data-status={item.status}
              >
                <Icon
                  className={`size-4 shrink-0 ${STATUS_TONE[item.status]} ${item.status === "uploading" ? "animate-spin" : ""}`}
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate" title={item.path}>
                  {item.path}
                </span>
                <span className={`shrink-0 text-xs ${STATUS_TONE[item.status]}`}>{statusText(item)}</span>
                {item.status === "failed" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 shrink-0 px-2"
                    onClick={() => onRetry(item.id)}
                    aria-label={t("retryAria", { name: item.path })}
                  >
                    <RotateCcw className="size-3.5" />
                    <span className="ml-1 hidden sm:inline">{t("retry")}</span>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
