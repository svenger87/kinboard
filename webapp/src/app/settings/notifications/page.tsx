"use client";

import { motion } from "framer-motion";
import { Bell, ShoppingCart, Moon, Send, Loader2, AlertCircle, CheckCircle2, ListTodo, CalendarClock, Cake, ChefHat, Gift } from "lucide-react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageHeader } from "@/components/page-header";
import { IntegrationConfigHint } from "@/components/integration-config-hint";
import { useState } from "react";
import {
  usePushNotifications,
  usePushServerConfigured,
  sendTestNotification,
} from "@/hooks/use-push-notifications";
import {
  useNotificationPreferences,
  useUpdateNotificationPreferences,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from "@/hooks/use-notification-preferences";
import { useFamilyStore } from "@/stores/family-store";
import { HTTPS_GUIDE_URL } from "@/lib/https-guide";
import { useDesktopNotifications } from "@/hooks/use-desktop-notifications";

export default function NotificationSettingsPage() {
  const t = useTranslations("settings.notifications");
  const { family, device } = useFamilyStore();
  const webPush = usePushNotifications();
  // Inside the desktop app (RFC-025 §14) the app shows the notifications
  // itself: the same switch and event choices, none of web push's needs.
  const desktop = useDesktopNotifications(t("desktopFailed"));
  const {
    isSupported,
    unsupportedReason,
    permission,
    isSubscribed,
    isLoading: pushLoading,
    error: pushError,
    subscribe,
    unsubscribe,
  } = desktop.available
    ? {
        isSupported: true,
        unsupportedReason: null,
        permission: "granted" as const,
        isSubscribed: desktop.isSubscribed,
        isLoading: desktop.isLoading,
        error: desktop.error,
        subscribe: desktop.subscribe,
        unsubscribe: desktop.unsubscribe,
      }
    : webPush;

  const serverConfigured = usePushServerConfigured();

  const { data: preferences, isLoading: prefsLoading } = useNotificationPreferences();
  const updatePreferences = useUpdateNotificationPreferences();

  const [testSending, setTestSending] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string } | null>(null);

  const handleTestNotification = async () => {
    if (!device?.id || !family?.id) {
      setTestResult({ success: false, error: t("testErrorMissing") });
      return;
    }

    setTestSending(true);
    setTestResult(null);
    const result = await sendTestNotification(device.id, family.id);
    setTestResult(result);
    setTestSending(false);
    if (result.success) {
      setTimeout(() => setTestResult(null), 5000);
    }
  };

  const handleToggleSubscription = async () => {
    if (isSubscribed) {
      await unsubscribe();
    } else {
      await subscribe();
    }
  };

  const handlePreferenceChange = (key: string, value: boolean | string | number) => {
    updatePreferences.mutate({ [key]: value });
  };

  const prefs = preferences ?? DEFAULT_NOTIFICATION_PREFERENCES;

  if (prefsLoading) {
    return (
      <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
        <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
          <Skeleton className="h-12 w-48" />
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      </main>
    );
  }

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto">
        <PageHeader
          icon={Bell}
          title={t("title")}
          subtitle={t("subtitle")}
          className="mb-8"
        />

        {/* Server-side push config: VAPID keys missing in .env. Independent
            of browser support — surfaces the real reason push won't work on
            a fresh install where Node.js wasn't available at setup time. */}
        {serverConfigured === false && (
          <IntegrationConfigHint
            title={t("vapidMissingTitle")}
            description={t("vapidMissingDescription")}
            docsHref="https://github.com/svenger87/tiedenwerk/wiki/Notifications"
            docsLabel={t("vapidDocsLabel")}
          />
        )}

        {/* Push Subscription Status */}
        <motion.div id="push" data-setting="push"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("pushStatusHeading")}
          </h2>
          <Card className="p-4">
            {!isSupported ? (
              <div className="flex items-start gap-3 text-muted-foreground">
                <AlertCircle className="size-5 text-warning shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">
                    {unsupportedReason === "no-https"
                      ? t("unsupportedHttpsTitle")
                      : unsupportedReason === "ios-not-installed"
                      ? t("unsupportediOSTitle")
                      : t("unsupportedTitle")}
                  </p>
                  <p className="text-sm">
                    {unsupportedReason === "no-https"
                      ? t("unsupportedHttpsDescription")
                      : unsupportedReason === "ios-not-installed"
                      ? t("unsupportediOSDescription")
                      : t("unsupportedDescription")}
                  </p>
                  {(unsupportedReason === "no-https" || unsupportedReason === "ios-not-installed") && (
                    <a
                      href={
                        unsupportedReason === "no-https"
                          ? HTTPS_GUIDE_URL
                          : "https://github.com/svenger87/tiedenwerk/wiki/Notifications#ios-safari"
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-primary hover:underline mt-2 inline-block"
                    >
                      {t("unsupportedDocsLabel")}
                    </a>
                  )}
                </div>
              </div>
            ) : desktop.available && desktop.systemPermission === "unsupported" ? (
              // macOS refuses notifications for this build of the app
              // outright (RFC-025 §14.6): no switch that silently does nothing.
              <div className="flex items-start gap-3 text-muted-foreground" data-testid="desktop-notifications-unsupported">
                <AlertCircle className="size-5 text-warning shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">{t("desktopMacUnsupportedTitle")}</p>
                  <p className="text-sm">{t("desktopMacUnsupportedDescription")}</p>
                  <a
                    href="https://github.com/svenger87/tiedenwerk/wiki/Notifications#desktop-app"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-primary hover:underline mt-2 inline-block"
                  >
                    {t("unsupportedDocsLabel")}
                  </a>
                </div>
              </div>
            ) : permission === "denied" ? (
              <div className="flex items-center gap-3 text-muted-foreground">
                <AlertCircle className="size-5 text-destructive" />
                <div>
                  <p className="font-medium">{t("blockedTitle")}</p>
                  <p className="text-sm">
                    {t("blockedDescription")}
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className={`size-3 rounded-full ${
                      isSubscribed ? "bg-success animate-pulse" : "bg-muted-foreground"
                    }`} />
                    <div>
                      <Label className="font-medium">{desktop.available ? t("desktopLabel") : t("pushLabel")}</Label>
                      <p className="text-xs text-muted-foreground">
                        {desktop.available
                          ? isSubscribed
                            ? t("desktopReceiving")
                            : t("desktopEnable")
                          : isSubscribed
                          ? t("pushReceiving")
                          : t("pushEnable")}
                      </p>
                    </div>
                  </div>
                  <Switch
                    data-testid="notifications-switch"
                    aria-label={desktop.available ? t("desktopLabel") : t("pushLabel")}
                    checked={isSubscribed}
                    onCheckedChange={handleToggleSubscription}
                    disabled={pushLoading}
                  />
                </div>

                {pushError && (
                  <p className="text-sm text-destructive">{pushError}</p>
                )}

                {desktop.available && (
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground" data-testid="desktop-notifications-note">
                    {device?.is_kiosk && <p>{t("desktopWallScreen")}</p>}
                    {desktop.systemPermission === "denied" && (
                      <p className="text-destructive">{t("desktopMacDenied")}</p>
                    )}
                    {desktop.systemPermission === "pending" && <p>{t("desktopMacPending")}</p>}
                    {desktop.systemPermission === "error" && (
                      <p className="text-destructive">{t("desktopMacError")}</p>
                    )}
                    {isSubscribed && (
                      <p>
                        {desktop.background === "tray"
                          ? t("desktopBackgroundTray")
                          : desktop.background === "dock"
                          ? t("desktopBackgroundDock")
                          : t("desktopBackgroundNone")}
                      </p>
                    )}
                  </div>
                )}

                {isSubscribed && (
                  <div className="pt-2 border-t border-border/50 flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleTestNotification}
                        disabled={testSending}
                      >
                        {testSending ? (
                          <Loader2 className="size-4 mr-2 animate-spin" />
                        ) : (
                          <Send className="size-4 mr-2" />
                        )}
                        {t("testButton")}
                      </Button>
                      {testResult?.success && (
                        <span className="text-sm text-success flex items-center gap-1">
                          <CheckCircle2 className="size-4" />
                          {t("testSuccess")}
                        </span>
                      )}
                    </div>
                    {testResult && !testResult.success && testResult.error && (
                      <p className="text-sm text-destructive flex items-center gap-1">
                        <AlertCircle className="size-4 flex-shrink-0" />
                        {testResult.error}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        </motion.div>

        {/* Shopping Notifications */}
        <motion.div id="shopping" data-setting="shopping"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("shoppingHeading")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <ShoppingCart className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("shoppingNewItemsLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("shoppingNewItemsDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("shoppingNewItemsDescription")}
                  checked={isSubscribed && (prefs.shopping_collaborative ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("shopping_collaborative", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Bell className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("shoppingRemindersLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("shoppingRemindersDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("shoppingRemindersDescription")}
                  checked={isSubscribed && (prefs.shopping_reminders ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("shopping_reminders", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>
            </div>
          </Card>
        </motion.div>

        {/* Todo Notifications */}
        <motion.div id="tasks" data-setting="tasks"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.25 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("todoHeading")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <ListTodo className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("todoNewLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("todoNewDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("todoNewDescription")}
                  checked={isSubscribed && (prefs.todo_collaborative ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("todo_collaborative", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Bell className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("todoReminderLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("todoReminderDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("todoReminderDescription")}
                  checked={isSubscribed && (prefs.todo_reminders ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("todo_reminders", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>
            </div>
          </Card>
        </motion.div>

        {/* Calendar Reminders */}
        <motion.div id="calendar" data-setting="calendar"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.28 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("calendarHeading")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <CalendarClock className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("calendarLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("calendarDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("calendarDescription")}
                  checked={isSubscribed && (prefs.calendar_reminders ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("calendar_reminders", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>

              {prefs.calendar_reminders && (
                <div className="pt-2 border-t border-border/50 flex items-center gap-3">
                  <Label className="text-xs text-muted-foreground shrink-0">
                    {t("calendarMinutesLabel")}
                  </Label>
                  <Select
                    value={String(prefs.default_event_reminder_minutes ?? 30)}
                    onValueChange={(val) =>
                      handlePreferenceChange("default_event_reminder_minutes", Number(val))
                    }
                    disabled={!isSubscribed || updatePreferences.isPending}
                  >
                    {/* SelectValue supplies the visible text but no accessible
                        name, so this reached assistive tech as an unnamed
                        combobox (audit KB-18). */}
                    <SelectTrigger className="w-36" aria-label={t("calendarMinutesLabel")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="5">5 min</SelectItem>
                      <SelectItem value="15">15 min</SelectItem>
                      <SelectItem value="30">30 min</SelectItem>
                      <SelectItem value="60">60 min</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          </Card>
        </motion.div>

        {/* Birthday Reminders */}
        <motion.div id="birthdays" data-setting="birthdays"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.29 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("birthdayTitle")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <Cake className="size-5 text-primary" />
                <div>
                  <Label className="font-medium">{t("birthdayRemindersLabel")}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t("birthdayRemindersDescription")}
                  </p>
                </div>
              </div>
              <Switch
                aria-label={t("birthdayRemindersDescription")}
                checked={isSubscribed && (prefs.birthday_reminders ?? false)}
                onCheckedChange={(checked) =>
                  handlePreferenceChange("birthday_reminders", checked)
                }
                disabled={!isSubscribed || updatePreferences.isPending}
              />
            </div>
          </Card>
        </motion.div>

        {/* Meal-plan preview */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.295 }}
          className="mb-6"
        >
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <ChefHat className="size-5 text-primary" />
                <div>
                  <Label className="font-medium">{t("mealPrepLabel")}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t("mealPrepDescription")}
                  </p>
                </div>
              </div>
              <Switch
                aria-label={t("mealPrepDescription")}
                checked={isSubscribed && (prefs.meal_prep_reminders ?? false)}
                onCheckedChange={(checked) =>
                  handlePreferenceChange("meal_prep_reminders", checked)
                }
                disabled={!isSubscribed || updatePreferences.isPending}
              />
            </div>
          </Card>
        </motion.div>

        {/* Reward requests (RFC-017): a child asked, or a child's request was
            answered. One switch for both, per device: a parent's phone gets
            the first, a child's own device the second. */}
        <motion.div id="rewards" data-setting="rewards"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.298 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("rewardsHeading")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <Gift className="size-5 text-primary" />
                <div>
                  <Label className="font-medium">{t("rewardsLabel")}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t("rewardsDescription")}
                  </p>
                </div>
              </div>
              <Switch
                aria-label={t("rewardsDescription")}
                data-testid="reward-requests-switch"
                checked={isSubscribed && prefs.reward_requests !== false}
                onCheckedChange={(checked) =>
                  handlePreferenceChange("reward_requests", checked)
                }
                disabled={!isSubscribed || updatePreferences.isPending}
              />
            </div>
          </Card>
        </motion.div>

        {/* Quiet Hours */}
        <motion.div id="quiet-hours" data-setting="quiet-hours"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("quietHoursHeading")}
          </h2>
          <Card className={`p-4 ${!isSubscribed ? "opacity-50" : ""}`}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Moon className="size-5 text-primary" />
                  <div>
                    <Label className="font-medium">{t("quietHoursLabel")}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t("quietHoursDescription")}
                    </p>
                  </div>
                </div>
                <Switch
                  aria-label={t("quietHoursDescription")}
                  checked={isSubscribed && (prefs.quiet_hours_enabled ?? false)}
                  onCheckedChange={(checked) =>
                    handlePreferenceChange("quiet_hours_enabled", checked)
                  }
                  disabled={!isSubscribed || updatePreferences.isPending}
                />
              </div>

              {prefs.quiet_hours_enabled && (
                <div className="flex items-center gap-4 pt-2 border-t border-border/50">
                  <div className="flex-1">
                    <Label className="text-xs text-muted-foreground">{t("quietHoursFromLabel")}</Label>
                    <Input
                      type="time"
                      value={prefs.quiet_hours_start ?? ""}
                      onChange={(e) =>
                        handlePreferenceChange("quiet_hours_start", e.target.value)
                      }
                      disabled={!isSubscribed || updatePreferences.isPending}
                      className="mt-1"
                    />
                  </div>
                  <div className="flex-1">
                    <Label className="text-xs text-muted-foreground">{t("quietHoursUntilLabel")}</Label>
                    <Input
                      type="time"
                      value={prefs.quiet_hours_end ?? ""}
                      onChange={(e) =>
                        handlePreferenceChange("quiet_hours_end", e.target.value)
                      }
                      disabled={!isSubscribed || updatePreferences.isPending}
                      className="mt-1"
                    />
                  </div>
                </div>
              )}
            </div>
          </Card>
        </motion.div>

        {/* Info Section */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
        >
          <Card className="p-4">
            <h3 className="font-medium mb-2">{t("infoHeading")}</h3>
            <ul className="text-sm text-muted-foreground flex flex-col gap-1.5">
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info1")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info2")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info3")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info4")}
              </li>
            </ul>
          </Card>
        </motion.div>
      </div>
    </main>
  );
}
