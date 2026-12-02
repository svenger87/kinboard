"use client";

import { useMemo } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { useTranslations } from "next-intl";
import { Calendar, CalendarPlus, Rss, Server, ChevronRight, Check, AlertCircle, Users } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/page-header";
import { CalendarDisplayCard } from "@/components/settings/calendar-display-card";
import { CalendarSyncRangeCard } from "@/components/settings/calendar-sync-range-card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useGoogleCalendarStatus, useCalendars } from "@/hooks";
import { isLocalCalendar } from "@/lib/local-calendars";

/**
 * Calendar settings landing — unified entry point for the three calendar
 * sources Tiedenwerk supports: Google Calendar (OAuth, read/write), ICS
 * feeds (read-only public URLs, e.g. iCloud Family Sharing) and CalDAV
 * (authenticated, read/write — Nextcloud, Radicale, Fastmail, iCloud) —
 * plus local calendars, which have no source and live only in Tiedenwerk.
 * Each source has its own detail page reachable via the Manage link; this
 * landing just shows current connection state at a glance.
 *
 * Light unification (per "A first" decision): keep the existing
 * /settings/google and /settings/ics detail pages, point at them
 * from here. The settings landing's two separate Calendar entries
 * collapse into one "Calendar" entry pointing here.
 */
export default function CalendarSettingsPage() {
  const t = useTranslations("settings.calendar");
  const { data: googleStatus, isLoading: googleLoading } = useGoogleCalendarStatus();
  const { data: allCalendars = [], isLoading: calendarsLoading } = useCalendars();

  const icsCount = useMemo(
    () => allCalendars.filter((c) => Boolean(c.ics_url)).length,
    [allCalendars],
  );

  const caldavCount = useMemo(
    () => allCalendars.filter((c) => Boolean(c.caldav_url)).length,
    [allCalendars],
  );

  const localCount = useMemo(
    () => allCalendars.filter(isLocalCalendar).length,
    [allCalendars],
  );

  // GoogleCalendarSettings has no boolean `connected` field — presence
  // of `access_token` (set after OAuth callback completes) is the
  // canonical "is this family connected" signal. `connected_at` is
  // useful as a "since when" hint but `access_token` is the gate.
  const googleConnected = Boolean(googleStatus?.access_token);
  const googleEmail = googleStatus?.email ?? null;

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
    <div className="relative z-10 max-w-2xl mx-auto space-y-6">
      <PageHeader title={t("title")} icon={Calendar} />

      <p className="text-sm text-muted-foreground">{t("intro")}</p>

      {/* What the calendar marks on a day, besides events */}
      <CalendarDisplayCard />

      {/* How far ahead ICS and CalDAV calendars sync */}
      <CalendarSyncRangeCard />

      {/* Google Calendar */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <Link
          href="/settings/google"
          className="block group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-4 focus-visible:ring-offset-background rounded-lg"
        >
          <Card className="p-5 flex items-center gap-4 group-hover:bg-muted/30 transition-colors">
            <div className="p-3 rounded-xl bg-primary/10 shrink-0">
              <Calendar className="size-6 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="font-medium">{t("googleHeading")}</h2>
                {googleLoading ? (
                  <Skeleton className="h-5 w-20" />
                ) : googleConnected ? (
                  <Badge variant="outline" className="border-success/50 text-success text-xs">
                    <Check className="size-3 mr-1" />
                    {t("statusConnected")}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-xs">
                    {t("statusNotConnected")}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground truncate">
                {googleConnected && googleEmail
                  ? googleEmail
                  : t("googleDescription")}
              </p>
            </div>
            <ChevronRight className="size-5 text-muted-foreground shrink-0" />
          </Card>
        </Link>
      </motion.div>

      {/* ICS feeds */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: 0.05 }}
      >
        <Link
          href="/settings/ics"
          className="block group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-4 focus-visible:ring-offset-background rounded-lg"
        >
          <Card className="p-5 flex items-center gap-4 group-hover:bg-muted/30 transition-colors">
            <div className="p-3 rounded-xl bg-primary/10 shrink-0">
              <Rss className="size-6 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="font-medium">{t("icsHeading")}</h2>
                {calendarsLoading ? (
                  <Skeleton className="h-5 w-16" />
                ) : icsCount > 0 ? (
                  <Badge variant="outline" className="border-success/50 text-success text-xs">
                    {t("statusFeedCount", { count: icsCount })}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-xs">
                    {t("statusNoFeeds")}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t("icsDescription")}</p>
            </div>
            <ChevronRight className="size-5 text-muted-foreground shrink-0" />
          </Card>
        </Link>
      </motion.div>

      {/* CalDAV */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: 0.1 }}
      >
        <Link
          href="/settings/caldav"
          className="block group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-4 focus-visible:ring-offset-background rounded-lg"
        >
          <Card className="p-5 flex items-center gap-4 group-hover:bg-muted/30 transition-colors">
            <div className="p-3 rounded-xl bg-primary/10 shrink-0">
              <Server className="size-6 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="font-medium">{t("caldavHeading")}</h2>
                {calendarsLoading ? (
                  <Skeleton className="h-5 w-16" />
                ) : caldavCount > 0 ? (
                  <Badge variant="outline" className="border-success/50 text-success text-xs">
                    {t("statusCalendarCount", { count: caldavCount })}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-xs">
                    {t("statusNotConnected")}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t("caldavDescription")}</p>
            </div>
            <ChevronRight className="size-5 text-muted-foreground shrink-0" />
          </Card>
        </Link>
      </motion.div>

      {/* Local calendars -- no source, nothing to connect */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: 0.15 }}
      >
        <Link
          href="/settings/local-calendars"
          className="block group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-4 focus-visible:ring-offset-background rounded-lg"
        >
          <Card className="p-5 flex items-center gap-4 group-hover:bg-muted/30 transition-colors">
            <div className="p-3 rounded-xl bg-primary/10 shrink-0">
              <CalendarPlus className="size-6 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="font-medium">{t("localHeading")}</h2>
                {calendarsLoading ? (
                  <Skeleton className="h-5 w-16" />
                ) : localCount > 0 ? (
                  <Badge variant="outline" className="border-success/50 text-success text-xs">
                    {t("statusCalendarCount", { count: localCount })}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-xs">
                    {t("statusNone")}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t("localDescription")}</p>
            </div>
            <ChevronRight className="size-5 text-muted-foreground shrink-0" />
          </Card>
        </Link>
      </motion.div>

      {/* Person assignment -- shared by every source above: a name in an
          event's title is matched automatically, and the mapping rules
          refine it. The rules editor lives on the Google page, outside
          its connected gate, so households on any source can use it. */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: 0.2 }}
      >
        <Link
          href="/settings/google#person-mapping"
          className="block group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-4 focus-visible:ring-offset-background rounded-lg"
        >
          <Card className="p-5 flex items-center gap-4 group-hover:bg-muted/30 transition-colors">
            <div className="p-3 rounded-xl bg-primary/10 shrink-0">
              <Users className="size-6 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="font-medium">{t("peopleHeading")}</h2>
              </div>
              <p className="text-sm text-muted-foreground">{t("peopleDescription")}</p>
            </div>
            <ChevronRight className="size-5 text-muted-foreground shrink-0" />
          </Card>
        </Link>
      </motion.div>

      {/* Why three sources? */}
      <Card className="p-4 bg-muted/20 border-muted-foreground/20">
        <div className="flex items-start gap-3">
          <AlertCircle className="size-5 text-muted-foreground shrink-0 mt-0.5" />
          <div className="text-xs text-muted-foreground space-y-1">
            <p className="font-medium text-foreground">{t("whyTwoSourcesTitle")}</p>
            <p>{t("whyTwoSourcesBody")}</p>
          </div>
        </div>
      </Card>
    </div>
    </main>
  );
}
