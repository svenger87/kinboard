"use client";

import type { ReactNode } from "react";
import { useTranslations, useLocale } from "next-intl";
import { format } from "date-fns";
import { Sparkles } from "lucide-react";
import { getDateFnsLocale } from "@/lib/date-fns-locale";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { useChangelog, type ChangelogEntry } from "@/hooks/use-changelog";

const REPO_RELEASES_URL = "https://github.com/svenger87/tiedenwerk/releases";

// Strips markdown link syntax [text](url) -> text; everything else is kept literal.
function stripLinks(line: string): string {
  return line.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

// Minimal markdown-lite renderer for GitHub release bodies: headings, list
// items, and paragraphs. No raw HTML, no markdown dependency.
interface ListItem {
  text: string;
  nested: string[];
}

function renderBody(body: string): ReactNode[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let listItems: ListItem[] = [];
  let paragraph: string[] = [];

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`} className="list-disc pl-5 space-y-0.5 text-sm">
        {listItems.map((item, i) => (
          <li key={i}>
            {stripLinks(item.text)}
            {item.nested.length > 0 && (
              <ul className="list-[circle] pl-5 mt-0.5 space-y-0.5">
                {item.nested.map((nested, j) => (
                  <li key={j}>{stripLinks(nested)}</li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    );
    listItems = [];
  };

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(
      <p key={`p-${blocks.length}`} className="text-sm text-muted-foreground">
        {stripLinks(paragraph.join(" "))}
      </p>
    );
    paragraph = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith("## ")) {
      flushList();
      flushParagraph();
      blocks.push(
        <h3 key={`h2-${blocks.length}`} className="font-semibold text-base mt-3 first:mt-0">
          {stripLinks(line.slice(3))}
        </h3>,
      );
    } else if (line.startsWith("### ")) {
      flushList();
      flushParagraph();
      blocks.push(
        <h4 key={`h3-${blocks.length}`} className="font-medium text-sm mt-2">
          {stripLinks(line.slice(4))}
        </h4>,
      );
    } else if (/^\s+[-*] /.test(line) && listItems.length > 0) {
      // Indented bullet under the preceding top-level item — nested list.
      listItems[listItems.length - 1].nested.push(line.trim().slice(2));
    } else if (line.startsWith("- ") || line.startsWith("* ")) {
      flushParagraph();
      listItems.push({ text: line.slice(2), nested: [] });
    } else if (line.trim() === "") {
      flushList();
      flushParagraph();
    } else {
      flushList();
      paragraph.push(line.trim());
    }
  }
  flushList();
  flushParagraph();

  return blocks;
}

interface WhatsNewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function WhatsNewDialog({ open, onOpenChange }: WhatsNewDialogProps) {
  const t = useTranslations("components.whatsNew");
  const locale = useLocale();
  const { data, isLoading, isError } = useChangelog(open);
  const releases = data?.releases ?? [];
  const unavailable = !isLoading && (isError || releases.length === 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-5 text-month-primary" />
            {t("title")}
          </DialogTitle>
        </DialogHeader>
        {isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
          </div>
        ) : unavailable ? (
          <p className="text-sm text-muted-foreground">
            {t("changelogUnavailable")}{" "}
            <a
              href={REPO_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              GitHub
            </a>
          </p>
        ) : (
          <ScrollArea className="max-h-[60vh] pr-4">
            <div className="space-y-6">
              {releases.map((release: ChangelogEntry) => (
                <div key={release.tag} className="space-y-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-semibold text-sm">
                      {release.name || release.tag}
                      {release.prerelease && (
                        // Reached only on an instance running a
                        // pre-release; a stable install never receives
                        // these entries at all.
                        //
                        // The text is --warning-strong, not
                        // --warning-foreground: the latter is meant for text
                        // on a *solid* --warning fill, and this fill is a 10%
                        // tint, so in dark mode it rendered at 10% lightness
                        // on a dark card and was all but invisible.
                        // --warning-strong is the text-safe companion the
                        // palette already carries for exactly this (audit
                        // KB-12), and what this badge pattern uses elsewhere.
                        <span className="ml-2 align-middle rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-3xs font-medium uppercase tracking-wide text-warning-strong">
                          {t("prereleaseBadge")}
                        </span>
                      )}
                    </span>
                    {release.publishedAt && (
                      <span className="text-xs text-muted-foreground shrink-0">
                        {format(new Date(release.publishedAt), "PP", {
                          locale: getDateFnsLocale(locale),
                        })}
                      </span>
                    )}
                  </div>
                  <div className="space-y-1">{renderBody(release.body)}</div>
                </div>
              ))}
            </div>
          </ScrollArea>
        )}
      </DialogContent>
    </Dialog>
  );
}
