"use client";

import { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useLocale, useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { CodeInput } from "@/components/code-input";
import {
  ArrowRight,
  Sparkles,
  RefreshCw,
  PartyPopper,
  Plus,
  KeyRound,
  Upload,
  Loader2,
  AlertCircle,
  CalendarDays,
  House,
  ShieldCheck,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { safeNextPath } from "@/components/auth-guard";
import {
  useJoinFamily,
  useCreateFamilyWithDevice,
  useFindRecognizedDevice,
  useQuickRejoin,
} from "@/hooks";
import { postLocale } from "@/lib/locale-client";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { BrandLogo } from "@/components/brand-logo";
import { joinFailureMessageKey } from "@/lib/sign-in-failures";

interface RecognizedDevice {
  device: {
    id: string;
    name: string;
    last_seen: string;
  };
  family: {
    id: string;
    name: string;
  };
}

/** A restore the server refused, carrying its reason for the person restoring. */
class RestoreError extends Error {}

export default function JoinPage() {
  const t = useTranslations("join");
  const locale = useLocale();
  const [mode, setMode] = useState<"join" | "create">("join");
  // Welcome gate: until the user picks a CTA (or is recognized / fresh-install
  // forced into create), show the welcome hero instead of a form.
  const [modeChosen, setModeChosen] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [familyName, setFamilyName] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [error, setError] = useState("");
  const [restoring, setRestoring] = useState(false);
  // A backup archive's upload: the share sent so far (0..1), then null while
  // the server restores it.
  const [restoreSent, setRestoreSent] = useState<number | null>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);

  // Surfaces the demo family's join code on public-demo deployments
  // (TIEDENWERK_DEMO_FAMILY_CODE set on the server). Self-hosters running
  // their own household leave the env var unset and the banner never
  // renders.
  const { data: demoCode } = useQuery({
    queryKey: ["demo-code"],
    queryFn: async (): Promise<string | null> => {
      const r = await fetch("/api/demo");
      if (!r.ok) return null;
      const data = await r.json();
      return typeof data.code === "string" && data.code.length > 0 ? data.code : null;
    },
    staleTime: 60 * 60 * 1000,
  });

  // Fingerprint recognition state
  const [recognizedDevices, setRecognizedDevices] = useState<RecognizedDevice[]>([]);
  const [isCheckingDevice, setIsCheckingDevice] = useState(true);

  // Fresh-install detection: when no families exist yet, default to "Create"
  // mode and surface a welcome message instead of asking for a code that
  // doesn't exist.
  const [isFreshInstall, setIsFreshInstall] = useState(false);
  // The server already has a family and takes no new ones
  // (TIEDENWERK_ALLOW_NEW_FAMILIES unset): only joining is offered.
  const [creationClosed, setCreationClosed] = useState(false);
  // This page came over plain http from the internet, where the server
  // refuses sign-ins (lib/transport-guard.ts): say so up front.
  const [signInRefused, setSignInRefused] = useState(false);

  const router = useRouter();
  const searchParams = useSearchParams();
  const joinFamily = useJoinFamily();
  const createFamily = useCreateFamilyWithDevice();
  const findRecognizedDevice = useFindRecognizedDevice();
  const quickRejoin = useQuickRejoin();

  const loading = joinFamily.isPending || createFamily.isPending || quickRejoin.isPending;

  // Recognize only this browser's saved random device ID.
  useEffect(() => {
    const checkDevice = async () => {
      try {
        const result = await findRecognizedDevice.mutateAsync();
        if (result && result.length > 0) {
          setRecognizedDevices(result);
        }
      } catch (e) {
        console.log("Device check failed:", e);
      } finally {
        setIsCheckingDevice(false);
      }
    };
    checkDevice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Detect fresh install — flip to "create" mode if no families exist
  useEffect(() => {
    let cancelled = false;
    fetch("/api/setup/status")
      .then((r) => r.json())
      .then((data: { hasFamilies?: boolean; newFamiliesAllowed?: boolean; signInRefused?: boolean }) => {
        if (cancelled) return;
        if (data.signInRefused === true) setSignInRefused(true);
        if (data.hasFamilies !== false && data.newFamiliesAllowed === false) {
          setCreationClosed(true);
          setMode("join");
        }
        if (data.hasFamilies === false) {
          setIsFreshInstall(true);
          setMode("create");
          setModeChosen(true);
        }
      })
      .catch(() => {
        // Network/API error → leave defaults; never push the user into
        // "Create" mode unless we're sure the database is empty.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Quick rejoin handler
  const handleQuickRejoin = async (deviceId: string) => {
    setError("");
    try {
      await quickRejoin.mutateAsync({ deviceId });
      router.push(safeNextPath(searchParams.get("next")));
    } catch (err) {
      console.error("Quick rejoin failed:", err);
      setError(t("rejoinError"));
      setRecognizedDevices([]); // Clear recognition on error
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    try {
      await joinFamily.mutateAsync({
        joinCode: joinCode.toUpperCase(),
        deviceName: deviceName || t("deviceNameDefault"),
      });
      router.push(safeNextPath(searchParams.get("next")));
    } catch (err) {
      setError(t(joinFailureMessageKey(err)));
    }
  };

  // Restore from a Tiedenwerk export file. /api/import already creates the
  // new family server-side (fresh id + join_code); joining it here is
  // functionally the same device-registration business logic handleCreate
  // triggers after its own family insert — useJoinFamily just looks the
  // family up by join_code instead of inserting it — so we reuse that hook
  // rather than duplicating device-registration code, then back-fill the
  // locale exactly like handleCreate does for a brand-new family.
  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || restoring) return;
    setRestoring(true);
    try {
      // A backup archive (.zip, Download backup since #698) goes up as it
      // is, streamed, with its progress shown; a .json backup from before
      // goes the way it always went.
      const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
      const isArchive = head[0] === 0x50 && head[1] === 0x4b; // "PK"
      let status: number;
      let answer: string;
      if (isArchive) {
        setRestoreSent(0);
        ({ status, answer } = await new Promise<{ status: number; answer: string }>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", "/api/import/archive");
          xhr.setRequestHeader("Content-Type", "application/zip");
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) setRestoreSent(ev.loaded / ev.total);
          };
          xhr.upload.onload = () => setRestoreSent(null);
          // Node gives a whole request five minutes; a slower upload is cut
          // off with a 408 or a dropped connection.
          const tooSlow = "The upload took longer than the server allows (five minutes). Restore from a device on the same network as the server.";
          xhr.onload = () =>
            resolve({ status: xhr.status, answer: xhr.status === 408 ? JSON.stringify({ message: tooSlow }) : xhr.responseText });
          xhr.onerror = () => reject(new Error(`The connection broke off while the backup was uploading. ${tooSlow}`));
          xhr.send(file);
        }));
      } else {
        const text = await file.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error("Backup file is not valid JSON");
        }
        const res = await fetch("/api/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed),
        });
        status = res.status;
        answer = await res.text();
      }
      const body = (() => {
        try {
          return JSON.parse(answer) as Record<string, unknown>;
        } catch {
          return null;
        }
      })();
      if (status < 200 || status >= 300) {
        // The server says what was wrong (an old format, a table that
        // wouldn't insert, the size, too many attempts); without it the only
        // message was "is this a Tiedenwerk backup file?" for every failure,
        // which left a family that had just lost its data guessing (#458).
        // A refusal (no new families here, plain http from the internet)
        // carries a sentence for a person in `message`; prefer it to the code.
        // A table that would not go in also carries the correlation id of
        // the server log line that says why.
        const reason = [body?.message ?? body?.error, body?.table && `(${body.table})`, body?.correlationId && `[${body.correlationId}]`]
          .filter(Boolean)
          .join(" ");
        throw new RestoreError(reason || `HTTP ${status}`);
      }
      const result = body as unknown as {
        family_id: string;
        join_code: string;
        name: string;
        warnings: string[];
      };

      await joinFamily.mutateAsync({
        joinCode: result.join_code,
        deviceName: deviceName || t("deviceNameDefault"),
      });
      // Best-effort, same as handleCreate — never blocks or fails the flow.
      postLocale(locale, result.family_id).catch(() => {});

      if (result.warnings.length > 0) {
        toast(t("restoreWarnings", { count: result.warnings.length }));
      }
      router.push(safeNextPath(searchParams.get("next")));
    } catch (err) {
      console.error("join: restore from backup failed:", err);
      toast.error(t("restoreFailed"), {
        description: err instanceof Error && err.message ? err.message : undefined,
        duration: 20_000,
      });
    } finally {
      setRestoring(false);
      setRestoreSent(null);
      // Reset so the same file can be re-selected after a failed attempt
      // (browsers don't re-fire onChange for an unchanged input value).
      e.target.value = "";
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    try {
      const { family } = await createFamily.mutateAsync({
        familyName: familyName.trim(),
        deviceName: deviceName || t("deviceNameDefault"),
      });
      // Best-effort: back-fill the family-level locale setting so
      // server-generated push notifications match the UI language the
      // family onboarded in. Must never block or fail the join flow.
      postLocale(locale, family.id).catch(() => {});
      router.push("/setup");
    } catch (err) {
      setError(err instanceof Error && err.message === "new_families_disabled" ? t("newFamiliesClosed") : t("createError"));
    }
  };

  return (
    <main className="min-h-page flex flex-col px-4 pb-10 pt-4 sm:px-6 lg:px-8 relative overflow-hidden">
      {/* Background — flat page gradient, theme-following, no glass */}
      <div className="page-gradient" />

      {/* The language pills get a row of their own. They used to float
          (absolute, top-right) over content that started 40px down, so on a
          phone they sat on the welcome's first line, or on the fresh
          install's icon: 64x26px of overlap at 375px. In the flow, nothing
          can slide under them at any width or text size. */}
      <header className="relative z-20 flex justify-end">
        <LocaleSwitcher />
      </header>

      <div className="flex flex-1 items-center justify-center pt-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6 }}
          // max-w-md is a phone measure. On a 1080x1920 portrait panel it left
          // roughly 70% of the first screen anyone ever sees empty (audit KB-45).
          className="relative z-10 w-full max-w-6xl"
        >
          {/* Plain http from the internet: sign-ins are refused, so say why first. */}
          {signInRefused && (
            <Card role="alert" data-testid="insecure-transport" className="mb-6 border-destructive/40 bg-destructive/5 p-4">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
                <div>
                  <p className="text-sm font-medium">{t("insecureTransportTitle")}</p>
                  <p className="mt-1 text-sm text-muted-foreground">{t("insecureTransportBody")}</p>
                </div>
              </div>
            </Card>
          )}

          {/* Header / Welcome hero */}
          {!modeChosen && recognizedDevices.length === 0 && !isFreshInstall && !isCheckingDevice ? (
            // Landscape: 1024px at most, centred, and the card no wider than
            // 24rem. At 1280 wide (1920x1080 at 150%, a tablet) the two columns
            // ran edge to edge, 64px from each side, and the card's buttons
            // were 420px bars.
            <div className="grid grid-cols-1 gap-10 lg:mx-auto lg:max-w-5xl lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] lg:items-center lg:gap-12 xl:gap-16">
              {/* grid-cols-1 above (a minmax(0,1fr) track, where the implicit
                  one is auto and grows to its content), min-w-0, and a 36px
                  heading below 370px: "Willkommen" at 48px needs 348px, so at
                  320px and 360px it widened this column past the screen and
                  main's overflow-hidden cut the end off every line.
                  break-words for 200% text. */}
              <div className="min-w-0">
                {/* The brand's own lock-up, light or dark (components/brand-logo.tsx),
                    in place of main's mark-plus-text logo. One image to
                    assistive technology, named Tiedenwerk. */}
                <div role="img" aria-label="Tiedenwerk" data-testid="tiedenwerk-logo" className="mb-7 w-fit">
                  <BrandLogo variant="horizontal" alt="" className="h-12 sm:h-14" />
                </div>
                <h1 className="max-w-2xl break-words text-4xl min-[370px]:text-5xl font-display font-medium leading-[0.98] tracking-tight sm:text-6xl lg:text-7xl [@media(orientation:landscape)_and_(max-height:800px)]:text-6xl">
                  {t("welcomeTitle")}
                </h1>
                <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted-foreground sm:text-xl">
                  {t("welcomeBody")}
                </p>
                <div className="mt-10 grid gap-4 sm:grid-cols-3 lg:max-w-2xl">
                  {[
                    { icon: CalendarDays, title: t("welcomeFeatureCalendarTitle"), body: t("welcomeFeatureCalendarBody") },
                    { icon: House, title: t("welcomeFeatureHomeTitle"), body: t("welcomeFeatureHomeBody") },
                    { icon: ShieldCheck, title: t("welcomeFeaturePrivacyTitle"), body: t("welcomeFeaturePrivacyBody") },
                  ].map(({ icon: Icon, title, body }) => (
                    <div key={title} className="rounded-2xl border border-border/70 bg-card/60 p-4 elev-sm">
                      <Icon className="mb-3 size-5 text-primary" strokeWidth={1.8} />
                      <p className="text-sm font-medium">{title}</p>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{body}</p>
                    </div>
                  ))}
                </div>
              </div>
              <Card className="border-primary/20 bg-card p-2 elev-lg">
                <CardContent className="p-6 sm:p-8">
                  <div className="mb-7 flex items-center gap-3">
                    <div className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                      <Sparkles className="size-6" strokeWidth={1.8} />
                    </div>
                    <div>
                      <p className="text-lg font-medium">{t("welcomeActionTitle")}</p>
                      <p className="text-sm text-muted-foreground">{t("welcomeActionBody")}</p>
                    </div>
                  </div>
                  <div className="flex flex-col gap-3">
                    {creationClosed ? (
                      <p data-testid="new-families-closed" className="text-sm text-muted-foreground">
                        {t("newFamiliesClosed")}
                      </p>
                    ) : (
                    <Button
                      size="kiosk"
                      className="w-full justify-between"
                      onClick={() => {
                        setMode("create");
                        setModeChosen(true);
                      }}
                    >
                      <span className="flex items-center gap-2"><Plus className="size-5" strokeWidth={1.75} />{t("welcomeCreateCta")}</span>
                      <ArrowRight className="size-4" />
                    </Button>
                    )}
                    <Button
                      size="kiosk"
                      variant="outline"
                      className="w-full justify-between"
                      onClick={() => {
                        setMode("join");
                        setModeChosen(true);
                      }}
                    >
                      <span className="flex items-center gap-2"><KeyRound className="size-5" strokeWidth={1.75} />{t("welcomeJoinCta")}</span>
                      <ArrowRight className="size-4" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </div>
          ) : (
            <div className="text-center mb-8">
              {/* The mark only: the h1 below already says "Tiedenwerk". */}
              <span data-testid="tiedenwerk-logo" className="inline-flex mb-4">
                <BrandLogo variant="mark" alt="" className="size-16" />
              </span>
              <h1 className="text-2xl font-display font-medium tracking-tight">{t("title")}</h1>
              <p className="text-muted-foreground mt-2">{t("tagline")}</p>
            </div>
          )}

          {/* Fresh-install welcome (only when DB is empty) */}
          <AnimatePresence>
            {isFreshInstall && recognizedDevices.length === 0 && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                className="mb-6"
              >
                <Card className="p-4 border-primary/30 bg-primary/5">
                  <div className="flex items-center gap-2 mb-2">
                    <Sparkles className="size-4 text-primary" />
                    <span className="text-sm font-medium">
                      {t("freshInstallTitle")}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("freshInstallDescription")}
                  </p>
                </Card>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Demo banner — only shown on public-demo installs */}
          {demoCode && recognizedDevices.length === 0 && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6"
            >
              <Card className="p-4 border-primary/30 bg-primary/5">
                <div className="flex items-start gap-3">
                  <PartyPopper className="size-5 shrink-0 text-primary mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium">{t("demoBannerTitle")}</p>
                    <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                      {t("demoBannerDescription")}
                    </p>
                    <div className="flex items-center gap-2 mt-3">
                      <code className="rounded bg-background px-2 py-1 font-mono text-base tracking-[0.2em]">
                        {demoCode}
                      </code>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setMode("join");
                          setJoinCode(demoCode);
                          setModeChosen(true);
                        }}
                      >
                        {t("demoBannerUseCode")}
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            </motion.div>
          )}

          {/* Quick Rejoin Section (shown when device is recognized) */}
          <AnimatePresence>
            {!isCheckingDevice && recognizedDevices.length > 0 && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                className="mb-6"
              >
                <Card className="p-4 border-primary/30 bg-primary/5">
                  <div className="flex items-center gap-2 mb-3">
                    <RefreshCw className="size-4 text-primary" />
                    <span className="text-sm font-medium">
                      {t("rejoinTitle")}
                    </span>
                  </div>

                  {recognizedDevices.map((item) => (
                    <div
                      key={item.device.id}
                      className="flex items-center justify-between py-3 border-t border-border/50 first:border-t-0"
                    >
                      <div>
                        <p className="font-medium">{item.family.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {t("rejoinSubtitle", { deviceName: item.device.name })}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        onClick={() => handleQuickRejoin(item.device.id)}
                        disabled={loading}
                      >
                        {quickRejoin.isPending ? t("rejoinPending") : t("rejoinAction")}
                      </Button>
                    </div>
                  ))}

                  <button
                    onClick={() => setRecognizedDevices([])}
                    className="text-xs text-muted-foreground hover:text-foreground mt-3 w-full text-center transition-colors"
                  >
                    {t("rejoinNotMe")}
                  </button>
                </Card>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Mode Tabs — hidden on fresh install (Create is the only valid path) */}
          {!isFreshInstall && !creationClosed && modeChosen && recognizedDevices.length === 0 && (
            <div className="flex gap-2 mb-6 p-1 bg-secondary/50 rounded-xl">
              <button
                onClick={() => setMode("join")}
                className={`flex-1 py-2.5 px-4 rounded-lg text-sm font-medium transition-all ${
                  mode === "join"
                    ? "bg-background elev-sm text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("tabJoin")}
              </button>
              <button
                onClick={() => setMode("create")}
                className={`flex-1 py-2.5 px-4 rounded-lg text-sm font-medium transition-all ${
                  mode === "create"
                    ? "bg-background elev-sm text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("tabCreate")}
              </button>
            </div>
          )}

          {/* Form Card — only after a mode is chosen (or fresh install forces create) */}
          {(modeChosen || isFreshInstall) && recognizedDevices.length === 0 && (
          <Card>
            <CardContent className="p-6">
            {mode === "join" ? (
              <form onSubmit={handleJoin} className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label htmlFor="join-code" className="text-sm font-medium">{t("joinCodeLabel")}</label>
                  <CodeInput value={joinCode} onChange={setJoinCode} length={6} invalid={!!error} />
                  {error ? (
                    <p id="join-code-error" role="alert" className="mt-1 flex items-center justify-center gap-1.5 text-sm font-medium text-destructive">
                      <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                      {error}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground flex items-center justify-center gap-1.5 mt-1">
                      {t("joinCodeHint")}
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-2">
                  <label htmlFor="join-device-name" className="text-sm font-medium">{t("deviceNameLabel")}</label>
                  <Input
                    id="join-device-name"
                    placeholder={t("deviceNamePlaceholder")}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                  />
                </div>

                <Button
                  type="submit"
                  size="kiosk"
                  className="w-full"
                  disabled={loading || joinCode.length < 6}
                >
                  {loading ? (
                    t("joinSubmitting")
                  ) : (
                    <>
                      {t("joinSubmit")}
                      <ArrowRight className="size-4 ml-2" />
                    </>
                  )}
                </Button>
              </form>
            ) : (
              <form onSubmit={handleCreate} className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <label htmlFor="create-family-name" className="text-sm font-medium">{t("familyNameLabel")}</label>
                  <Input
                    id="create-family-name"
                    placeholder={t("familyNamePlaceholder")}
                    value={familyName}
                    onChange={(e) => setFamilyName(e.target.value)}
                    required
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label htmlFor="create-device-name" className="text-sm font-medium">{t("deviceNameLabel")}</label>
                  <Input
                    id="create-device-name"
                    placeholder={t("deviceNamePlaceholder")}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                  />
                </div>

                {error ? (
                  <p role="alert" className="flex items-center justify-center gap-1.5 text-sm font-medium text-destructive">
                    <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                    {error}
                  </p>
                ) : null}

                <Button
                  type="submit"
                  size="kiosk"
                  className="w-full"
                  disabled={loading || !familyName.trim()}
                >
                  {loading ? (
                    t("createSubmitting")
                  ) : (
                    <>
                      <Sparkles className="size-4 mr-2" />
                      {t("createSubmit")}
                    </>
                  )}
                </Button>
              </form>
            )}
            </CardContent>
          </Card>
          )}

          {/* Restore from backup — quiet secondary action, create-family
              screen only (a restore rebuilds a whole family, so it doesn't
              belong on the join-with-code tab). */}
          {mode === "create" && !creationClosed && (modeChosen || isFreshInstall) && recognizedDevices.length === 0 && (
            <div className="mt-4 text-center">
              <input
                ref={restoreInputRef}
                type="file"
                accept=".zip,.json,application/zip,application/json"
                className="hidden"
                onChange={handleRestoreFile}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                disabled={loading || restoring}
                onClick={() => restoreInputRef.current?.click()}
              >
                {restoring ? (
                  <Loader2 className="size-4 mr-2 animate-spin" />
                ) : (
                  <Upload className="size-4 mr-2" />
                )}
                {t("restoreButton")}
              </Button>
              {restoring && (
                <p className="mt-2 text-xs text-muted-foreground" role="status" aria-live="polite">
                  {restoreSent !== null
                    ? t("restoreUploading", { percent: Math.floor(restoreSent * 100) })
                    : t("restoreWorking")}
                </p>
              )}
            </div>
          )}

          {/* After site data is cleared, the saved device ID is gone. Show where
              to find the family code needed to rejoin. */}
          {!isFreshInstall &&
            modeChosen &&
            !isCheckingDevice &&
            recognizedDevices.length === 0 &&
            mode === "join" && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.4 }}
                className="mt-6"
              >
                <Card className="p-4 bg-muted/20">
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t("recoveryHint")}
                  </p>
                </Card>
              </motion.div>
            )}

        </motion.div>
      </div>
    </main>
  );
}
