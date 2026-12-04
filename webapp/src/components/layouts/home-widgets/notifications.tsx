"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Bell } from "lucide-react";
import { useDeviceNotifications, useDeviceNotificationsOn, useMarkNotificationsRead } from "@/hooks/use-device-notifications";
import type { AreaNotification } from "@/lib/notifications/area";
import { safeDesktopPath } from "@/lib/notifications/desktop";
import { NotificationTime } from "@/components/notifications/notification-list";
import { CountBadge, HOME_ROW, HomeEmptyLine, HomeList } from "./list-shared";
import type { HomeWidgetProps } from "./shared";
import { HomeCard } from "./frame";

const keyOf = (n: AreaNotification) => n.id;

/**
 * This screen's notifications (RFC-026 §5.2), newest first, as many as fit,
 * the unread ones marked and counted beside the title. A tap opens the page
 * a notification is about and marks it read. No "mark all read": a wall
 * screen is everyone's, and one tap should not hide from the others what
 * nobody has looked at. The area has no page of its own, so the title is not
 * a link and "+n" is a count.
 */
export function NotificationsHomeWidget({ editing }: HomeWidgetProps) {
  const t = useTranslations("notificationArea");
  const { rows, unread, isError, data } = useDeviceNotifications();
  const on = useDeviceNotificationsOn();
  const mark = useMarkNotificationsRead();

  const renderItem = (n: AreaNotification) => {
    const isUnread = !n.read_at;
    return (
      <Link
        href={safeDesktopPath(n.url)}
        onClick={() => {
          if (isUnread) mark.mutate(n.id);
        }}
        data-notification-row
        data-unread={isUnread ? "true" : "false"}
        className={`${HOME_ROW} min-h-[48px] transition-colors hover:bg-accent/50 ${isUnread ? "border-primary/30" : ""}`}
      >
        <span
          className={`size-[0.45em] shrink-0 rounded-full ${isUnread ? "bg-primary" : "bg-transparent"}`}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className={`block break-words home-body leading-snug ${isUnread ? "font-semibold" : "text-foreground/85"}`}>
            {isUnread && <span className="sr-only">{t("unread")}: </span>}
            {n.title}
          </span>
          {n.body && <span className="block line-clamp-2 break-words home-meta text-muted-foreground">{n.body}</span>}
          <NotificationTime at={n.created_at} className="block home-meta text-muted-foreground/80" />
        </span>
      </Link>
    );
  };

  const empty = on.data === false
    ? <HomeEmptyLine text={t("offWallShort")} href="/settings/notifications" />
    : isError && !data
      ? <HomeEmptyLine text={t("errorMessage")} />
      : <HomeEmptyLine text={t("widgetEmpty")} />;

  return (
    <HomeCard list
      testId="home-widget-notifications"
      icon={Bell}
      title={t("title")}
      badge={<CountBadge count={unread} />}
      editing={editing}
    >
      <HomeList items={rows} keyOf={keyOf} renderItem={renderItem} empty={empty} />
    </HomeCard>
  );
}
