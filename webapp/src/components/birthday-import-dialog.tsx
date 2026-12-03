"use client";

import { useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { Cake, FileUp, ImageIcon, Link2, Loader2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { hasBirthYear, parseBirthdayDate } from "@/lib/birthday";
import {
  classifyContacts,
  contactDateString,
  ContactsFileError,
  parseContactsFile,
  type ImportStatus,
  type ParsedContact,
} from "@/lib/contacts-import";
import { useFamilyStore } from "@/stores/family-store";
import { queryKeys } from "@/hooks";
import type { Birthday } from "@/types/database";
import { useIntlLocale } from "@/hooks/use-intl-locale";

/** Rows per request; the route's MAX_IMPORT_BATCH. Photos travel with them. */
const BATCH = 20;
/** Bytes per request, below the route's MAX_IMPORT_BODY_BYTES (8 MiB). */
const BATCH_BYTES = 7 * 1024 * 1024;

type Step =
  | { kind: "pick"; error?: string }
  | { kind: "preview" }
  | { kind: "importing"; done: number; total: number }
  | { kind: "done"; added: number; exists: number; photos: number; photoFailed: number; placeholders: number; failed: number };

interface Row {
  contact: ParsedContact;
  status: ImportStatus;
}

/**
 * Import birthdays from an address-book export (#625): pick a Google
 * Contacts CSV or a vCard file, see which contacts become birthdays, tick
 * the ones wanted, import. Parsing happens here, in the browser; the server
 * (POST /api/birthdays/import) checks every row again and keeps the photos.
 */
export function BirthdayImportDialog({
  open,
  onOpenChange,
  existing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: readonly Birthday[];
}) {
  const t = useTranslations("birthdays.import");
  const tCommon = useTranslations("common");
  const intlLocale = useIntlLocale();
  const queryClient = useQueryClient();
  const { family } = useFamilyStore();
  const inputRef = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<Step>({ kind: "pick" });
  const [contacts, setContacts] = useState<ParsedContact[]>([]);
  /** Rows the family unticked; everything new is ticked otherwise. */
  const [unticked, setUnticked] = useState<Set<number>>(new Set());
  const [showSkipped, setShowSkipped] = useState(false);

  // Classified against the list as it is now, not as it was when the file
  // was picked: the list may still have been loading then, and a birthday
  // added meanwhile (another screen, an assistant) must not be added twice.
  const rows: Row[] = useMemo(() => {
    const now = new Date();
    const statuses = classifyContacts(
      contacts,
      existing.map((b) => ({ name: b.name, date: b.date, yearKnown: hasBirthYear(parseBirthdayDate(b.date), now, b.year_known) })),
    );
    return contacts.map((contact, i) => ({ contact, status: statuses[i] }));
  }, [contacts, existing]);
  const selected = useMemo(
    () => new Set(rows.flatMap((r, i) => (r.status === "new" && !unticked.has(i) ? [i] : []))),
    [rows, unticked],
  );

  const reset = () => {
    setStep({ kind: "pick" });
    setContacts([]);
    setUnticked(new Set());
    setShowSkipped(false);
  };

  const close = (next: boolean) => {
    if (!next && step.kind === "importing") return; // let the batches finish
    onOpenChange(next);
    if (!next) setTimeout(reset, 200);
  };

  const readFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = parseContactsFile(text);
      setContacts(parsed.contacts);
      setUnticked(new Set());
      setStep({ kind: "preview" });
    } catch (error) {
      const reason = error instanceof ContactsFileError ? error.reason : "unreadable";
      setStep({ kind: "pick", error: t(`errors.${reason}` as never) });
    }
  };

  const counts = useMemo(() => {
    const c = { new: 0, exists: 0, no_birthday: 0 };
    for (const r of rows) c[r.status]++;
    return c;
  }, [rows]);

  const runImport = async () => {
    const picked = [...selected].sort((a, b) => a - b).map((i) => rows[i].contact);
    const total = picked.length;
    const tally = { added: 0, exists: 0, photos: 0, photoFailed: 0, placeholders: 0, failed: 0 };
    setStep({ kind: "importing", done: 0, total });
    // Batches of at most BATCH rows and BATCH_BYTES, so a file full of
    // embedded photos goes a few at a time (the route refuses larger bodies).
    const batches: { name: string; date: string; photo: ParsedContact["photo"] }[][] = [];
    let current: (typeof batches)[number] = [];
    let size = 0;
    for (const c of picked) {
      const entry = { name: c.birthday!.name, date: contactDateString(c.birthday!), photo: c.photo };
      const bytes = JSON.stringify(entry).length + 1;
      if (current.length > 0 && (current.length >= BATCH || size + bytes > BATCH_BYTES)) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(entry);
      size += bytes;
    }
    if (current.length > 0) batches.push(current);

    let done = 0;
    for (const entries of batches) {
      let result: { added: number; exists: number; invalid: number; photos: { kept: number; placeholder: number; failed: number } } | null = null;
      for (let attempt = 0; attempt < 4 && !result; attempt++) {
        try {
          const res = await fetch("/api/birthdays/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entries }),
          });
          if (res.status === 429) {
            const wait = Number(res.headers.get("retry-after")) || 20;
            await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
            continue;
          }
          if (!res.ok) break;
          result = await res.json();
        } catch {
          // Network: tried again, then counted as failed.
        }
      }
      if (result) {
        tally.added += result.added;
        tally.exists += result.exists;
        tally.failed += result.invalid;
        tally.photos += result.photos.kept;
        tally.photoFailed += result.photos.failed;
        tally.placeholders += result.photos.placeholder;
      } else {
        tally.failed += entries.length;
      }
      done += entries.length;
      setStep({ kind: "importing", done, total });
    }
    if (family?.id) await queryClient.invalidateQueries({ queryKey: queryKeys.birthdays(family.id) });
    setStep({ kind: "done", ...tally });
  };

  const dateLabel = (c: ParsedContact) => {
    const b = c.birthday!;
    const d = new Date(b.year ?? 2000, b.month - 1, b.day, 12);
    return d.toLocaleDateString(intlLocale, b.year === null ? { day: "numeric", month: "long" } : { dateStyle: "long" });
  };

  const listed = rows
    .map((r, i) => ({ ...r, i }))
    .filter((r) => r.status !== "no_birthday" || showSkipped)
    .sort((a, b) => ["new", "exists", "no_birthday"].indexOf(a.status) - ["new", "exists", "no_birthday"].indexOf(b.status) || a.i - b.i);

  const toggle = (i: number, on: boolean) =>
    setUnticked((prev) => {
      const next = new Set(prev);
      if (on) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-xl" data-testid="birthday-import-dialog">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{step.kind === "pick" ? t("intro") : null}</DialogDescription>
        </DialogHeader>

        {step.kind === "pick" && (
          <div className="flex flex-col gap-3 py-2">
            <ul className="text-sm text-muted-foreground list-disc pl-5 flex flex-col gap-1">
              <li>{t("formatGoogle")}</li>
              <li>{t("formatVcard")}</li>
            </ul>
            <p className="text-sm text-muted-foreground">{t("photosNote")}</p>
            {step.error && (
              <p role="alert" className="text-sm text-destructive">
                {step.error}
              </p>
            )}
            <Button type="button" className="self-start gap-2" onClick={() => inputRef.current?.click()}>
              <FileUp className="size-4" strokeWidth={1.75} />
              {t("chooseFile")}
            </Button>
            <input
              ref={inputRef}
              type="file"
              accept=".csv,.vcf,.vcard,text/csv,text/vcard,text/x-vcard"
              className="hidden"
              data-testid="birthday-import-file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void readFile(file);
              }}
            />
          </div>
        )}

        {step.kind === "preview" && (
          <div className="flex flex-col gap-3 min-h-0">
            <p className="text-sm" data-testid="birthday-import-summary">
              {t("summary", { total: rows.length, new: counts.new, exists: counts.exists, none: counts.no_birthday })}
            </p>
            {counts.new > 0 && (
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setUnticked(new Set())}>
                  {t("selectAll")}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setUnticked(new Set(rows.map((_, i) => i)))}>
                  {t("selectNone")}
                </Button>
              </div>
            )}
            <div className="max-h-[50vh] overflow-y-auto rounded-md border border-border divide-y divide-border">
              {listed.length === 0 && <p className="p-4 text-sm text-muted-foreground">{t("nothingToImport")}</p>}
              {listed.map((r) => {
                const disabled = r.status !== "new";
                const photo = r.contact.photo;
                return (
                  <label
                    key={r.i}
                    className={`flex items-center gap-3 p-3 ${disabled ? "opacity-60" : "cursor-pointer hover:bg-accent/40"}`}
                    data-testid="birthday-import-row"
                    data-status={r.status}
                  >
                    <Checkbox
                      checked={selected.has(r.i)}
                      disabled={disabled}
                      onCheckedChange={(on) => toggle(r.i, on === true)}
                      aria-label={r.contact.name || t("noName")}
                    />
                    <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-muted">
                      {photo?.kind === "embedded" ? (
                        <img src={`data:${photo.mime};base64,${photo.data}`} alt="" className="size-full object-cover" />
                      ) : photo?.kind === "link" ? (
                        <Link2 className="size-4 text-muted-foreground" strokeWidth={1.75} aria-label={t("photoLink")} />
                      ) : (
                        <Cake className="size-4 text-muted-foreground" strokeWidth={1.75} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{r.contact.name || t("noName")}</p>
                      <p className="text-xs text-muted-foreground">
                        {r.contact.birthday ? dateLabel(r.contact) : t("statusNoBirthday")}
                        {r.contact.birthday && r.contact.birthday.year === null && ` · ${t("noYear")}`}
                      </p>
                    </div>
                    {r.status === "exists" && <span className="text-xs text-muted-foreground shrink-0">{t("statusExists")}</span>}
                    {r.status === "new" && photo && (
                      <ImageIcon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-label={t("hasPhoto")} />
                    )}
                  </label>
                );
              })}
            </div>
            {counts.no_birthday > 0 && (
              <Button type="button" variant="link" size="sm" className="self-start px-0" onClick={() => setShowSkipped((v) => !v)}>
                {showSkipped ? t("hideNoBirthday") : t("showNoBirthday", { count: counts.no_birthday })}
              </Button>
            )}
          </div>
        )}

        {step.kind === "importing" && (
          <div className="flex items-center gap-3 py-6" role="status">
            <Loader2 className="size-5 animate-spin" />
            <span>{t("importing", { done: step.done, total: step.total })}</span>
          </div>
        )}

        {step.kind === "done" && (
          <div className="flex flex-col gap-1 py-2 text-sm" role="status" data-testid="birthday-import-done">
            <p className="font-medium">{t("doneAdded", { count: step.added })}</p>
            {step.photos > 0 && <p>{t("donePhotos", { count: step.photos })}</p>}
            {step.photoFailed > 0 && <p className="text-muted-foreground">{t("donePhotoFailed", { count: step.photoFailed })}</p>}
            {step.placeholders > 0 && <p className="text-muted-foreground">{t("donePlaceholders", { count: step.placeholders })}</p>}
            {step.exists > 0 && <p className="text-muted-foreground">{t("doneExists", { count: step.exists })}</p>}
            {step.failed > 0 && <p className="text-destructive">{t("doneFailed", { count: step.failed })}</p>}
          </div>
        )}

        <DialogFooter>
          {step.kind === "preview" && (
            <>
              <Button variant="outline" onClick={reset}>
                {t("otherFile")}
              </Button>
              <Button onClick={runImport} disabled={selected.size === 0} className="gap-2" data-testid="birthday-import-run">
                <Upload className="size-4" strokeWidth={1.75} />
                {t("importButton", { count: selected.size })}
              </Button>
            </>
          )}
          {step.kind === "pick" && (
            <Button variant="outline" onClick={() => close(false)}>
              {tCommon("cancel")}
            </Button>
          )}
          {step.kind === "done" && <Button onClick={() => close(false)}>{t("close")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
