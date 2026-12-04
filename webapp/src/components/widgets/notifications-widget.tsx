"use client";

import { useTranslations } from "next-intl";
import { Bell } from "lucide-react";
import { WidgetCard } from "@/components/widget-card";
import { NotificationRow, NotificationsOff } from "@/components/notifications/notification-list";
import { useIsWallScreen } from "@/components/notifications/notification-bell";
import { useDeviceNotifications, useDeviceNotificationsOn, useMarkNotificationsRead } from "@/hooks/use-device-notifications";

const SHOWN = 5;

/**
 * Today's Home card of the notification area (RFC-026 §5.2), off by default
 * (Settings -> Widgets): this screen's last notifications, the unread ones
 * marked and counted. A tap opens the page and marks it read; no "mark all
 * read" here, the bell has it on a personal device.
 */
export function NotificationsWidget() {
  const t = useTranslations("notificationArea");
  const wall = useIsWallScreen();
  const { rows, unread, isLoading, isError, data } = useDeviceNotifications();
  // A failed fetch is not "no notifications".
  const failed = isError && !data;
  const on = useDeviceNotificationsOn();
  const mark = useMarkNotificationsRead();
  const shown = rows.slice(0, SHOWN);

  return (
    <WidgetCard
      title={t("title")}
      icon={Bell}
      headerRight={unread > 0 ? (
        <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-bold tabular-nums text-primary-foreground" aria-label={t("bellAria", { count: unread })}>
          {unread}
        </span>
      ) : undefined}
    >
      <div className="-mx-2 flex flex-col gap-1" data-testid="notifications-widget">
        {on.data === false && <NotificationsOff wall={wall} />}
        {failed && on.data !== false && (
          <p className="px-2 text-sm text-muted-foreground" data-testid="widget-load-failed">{t("errorMessage")}</p>
        )}
        {rows.length === 0 && !isLoading && !failed && on.data !== false && (
          <p className="px-2 text-sm text-muted-foreground">{t("widgetEmpty")}</p>
        )}
        {shown.map((item) => (
          <NotificationRow
            key={item.id}
            item={item}
            bodyLines={1}
            onOpen={(n) => {
              if (!n.read_at) mark.mutate(n.id);
            }}
          />
        ))}
        {rows.length > SHOWN && (
          <p className="px-3 text-xs text-muted-foreground">{t("bannerMore", { count: rows.length - SHOWN })}</p>
        )}
      </div>
    </WidgetCard>
  );
}
