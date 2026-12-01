"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { LogOut, Minimize } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { desktopBridge } from "@/lib/desktop-bridge";

/**
 * "Exit app" and "Leave fullscreen" (RFC-025 §5.4), only inside the desktop
 * app, and only from an app build that has them. The app asks for the
 * Settings PIN in its own prompt and acts after a right one; the page cannot
 * skip it, so this just asks.
 */
export function DesktopAppControls() {
  const t = useTranslations("settings.devices");
  // Read after hydration: the server never sees the bridge.
  const [can, setCan] = useState({ exit: false, leave: false });
  useEffect(() => {
    const bridge = desktopBridge();
    setCan({
      exit: typeof bridge?.exitApp === "function",
      leave: typeof bridge?.leaveFullscreen === "function",
    });
  }, []);
  if (!can.exit && !can.leave) return null;

  const ask = (what: "exitApp" | "leaveFullscreen") => {
    const bridge = desktopBridge();
    const call = bridge?.[what];
    if (typeof call !== "function") return;
    call.call(bridge).catch((error: unknown) => {
      console.error(`desktop ${what}:`, error);
      toast.error(t("appFailed"));
    });
  };

  return (
    <Card className="mb-6 flex flex-col gap-3 p-4 sm:flex-row sm:items-center" data-testid="desktop-app-controls">
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t("appTitle")}</p>
        <p className="text-sm text-muted-foreground">{t("appHint")}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {can.leave && (
          <Button variant="outline" size="sm" className="gap-2" onClick={() => ask("leaveFullscreen")}>
            <Minimize className="size-4" aria-hidden="true" />
            {t("appLeaveFullscreen")}
          </Button>
        )}
        {can.exit && (
          <Button variant="outline" size="sm" className="gap-2" onClick={() => ask("exitApp")}>
            <LogOut className="size-4" aria-hidden="true" />
            {t("appExit")}
          </Button>
        )}
      </div>
    </Card>
  );
}
