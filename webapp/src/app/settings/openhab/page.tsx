"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertCircle, AlertTriangle, Check, HousePlug, Key, Loader2, Server, User } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SecretField } from "@/components/settings/secret-field";
import { PageHeader } from "@/components/page-header";
import { IntegrationConfigHint } from "@/components/integration-config-hint";
import { IntegrationStatusBanner } from "@/components/integration-status-banner";
import {
  OpenhabTestFailure,
  openhabConfigured,
  useDisconnectOpenhab,
  useOpenhabConnectionCheck,
  useOpenhabStatus,
  useSaveOpenhabSettings,
  useTestOpenhabConnection,
  type OpenhabTestAnswer,
} from "@/hooks/use-openhab";

/**
 * Settings → openHAB (RFC-013 §6.3): the address, an API token (or a username
 * and password where openHAB allows Basic auth), a Test, and a plain warning
 * when openHAB answers without any credential at all.
 */
export default function OpenhabSettingsPage() {
  const t = useTranslations("settings.openhab");
  const { data: settings, isLoading } = useOpenhabStatus();
  const isConfigured = openhabConfigured(settings);
  const { data: check, error: checkError, isFetching: checking } = useOpenhabConnectionCheck(isConfigured);
  const needsReauth = isConfigured && checkError instanceof OpenhabTestFailure && checkError.kind === "unauthorized";

  const test = useTestOpenhabConnection();
  const save = useSaveOpenhabSettings();
  const disconnect = useDisconnectOpenhab();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [useLogin, setUseLogin] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [tested, setTested] = useState<OpenhabTestAnswer | null>(null);
  const [error, setError] = useState("");

  // Reconnecting: the address stays, only the credential is typed again.
  useEffect(() => {
    if (dialogOpen && settings?.url && !url) setUrl(settings.url);
  }, [dialogOpen, settings?.url, url]);

  const errorText = (err: unknown): string => {
    const kind = err instanceof OpenhabTestFailure ? err.kind : "unreachable";
    return t(`errors.${kind}`);
  };

  const candidate = () => ({
    url: url.trim().replace(/\/+$/, ""),
    ...(useLogin ? { username: username.trim(), password } : { api_token: token.trim() }),
  });
  const canSubmit = url.trim() !== "" && (useLogin ? username.trim() !== "" && password !== "" : token.trim() !== "");

  const handleTest = async () => {
    setError("");
    setTested(null);
    try {
      setTested(await test.mutateAsync(candidate()));
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleSave = async () => {
    setError("");
    try {
      const answer = await test.mutateAsync(candidate());
      setTested(answer);
      await save.mutateAsync(candidate());
      setDialogOpen(false);
      setToken("");
      setPassword("");
      setTested(null);
      toast.success(t("savedToast"));
    } catch (err) {
      if (err instanceof Error && err.message === "pin_required") return;
      setError(err instanceof OpenhabTestFailure ? errorText(err) : t("saveFailed"));
    }
  };

  const handleDisconnect = async () => {
    try {
      await disconnect.mutateAsync();
    } catch (err) {
      if (err instanceof Error && err.message === "pin_required") return;
      toast.error(t("disconnectFailed"));
    }
  };

  if (isLoading) {
    return (
      <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
        <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
          <PageHeader icon={HousePlug} title={t("title")} subtitle={t("subtitle")} />
          <Card className="p-6 flex items-center gap-3">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
            <span className="text-muted-foreground">{t("loading")}</span>
          </Card>
        </div>
      </main>
    );
  }

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
        <PageHeader icon={HousePlug} title={t("title")} subtitle={t("subtitle")} />

        {!isConfigured && (
          <IntegrationConfigHint
            title={t("notConfiguredTitle")}
            description={t("notConfiguredDescription")}
            docsHref="https://github.com/svenger87/tiedenwerk/wiki/openHAB"
            docsLabel={t("docsLabel")}
          />
        )}

        <div data-testid="openhab-status">
          <IntegrationStatusBanner
            connected={isConfigured && !needsReauth}
            needsReauth={needsReauth}
            icon={<HousePlug className="size-6" strokeWidth={1.75} />}
            serviceName="openHAB"
            connectedLabel={t("connectedLabel")}
            connectedSubtitle={settings?.url ?? undefined}
            meta={[
              ...(check?.version ? [{ label: t("versionLabel"), value: check.version }] : []),
              ...(check ? [{ label: t("itemsLabel"), value: String(check.items) }] : []),
              ...(isConfigured && checkError && !needsReauth
                ? [{ label: t("statusLabel"), value: errorText(checkError) }]
                : []),
              ...(isConfigured && checking && !check ? [{ label: t("statusLabel"), value: t("checking") }] : []),
            ]}
            onConnect={() => setDialogOpen(true)}
            onDisconnect={isConfigured && !needsReauth ? handleDisconnect : undefined}
            connectLabel={t("connectButton")}
            disconnectLabel={t("disconnectButton")}
            reauthTitle={t("reauthTitle")}
            reauthBody={t("reauthBody")}
            disconnectedTitle={t("statusHeading")}
            disconnectedBody={t("statusNotConnected")}
          />
        </div>

        {check?.open_without_credentials && (
          <Card
            role="alert"
            data-testid="openhab-open-warning"
            className="p-4 flex gap-3 border-warning/50 bg-warning/10"
          >
            <AlertTriangle className="size-5 shrink-0 text-warning-strong mt-0.5" />
            <div className="flex flex-col gap-1">
              <p className="font-medium text-sm">{t("openWarningTitle")}</p>
              <p className="text-sm text-muted-foreground">{t("openWarningBody")}</p>
            </div>
          </Card>
        )}

        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("connectDialogTitle")}</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-4 mt-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="openhab-url">
                  <Server className="size-4 inline mr-2" />
                  {t("urlLabel")}
                </Label>
                <Input
                  id="openhab-url"
                  type="url"
                  placeholder="http://openhab.local:8080"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">{t("urlHint")}</p>
              </div>

              {useLogin ? (
                <>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="openhab-username">
                      <User className="size-4 inline mr-2" />
                      {t("usernameLabel")}
                    </Label>
                    <Input
                      id="openhab-username"
                      autoComplete="off"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </div>
                  <SecretField
                    id="openhab-password"
                    label={t("passwordLabel")}
                    icon={Key}
                    value={password}
                    onChange={setPassword}
                    hint={t("passwordHint")}
                    showLabel={t("showSecret")}
                    hideLabel={t("hideSecret")}
                  />
                </>
              ) : (
                <SecretField
                  id="openhab-token"
                  label={t("tokenLabel")}
                  icon={Key}
                  value={token}
                  onChange={setToken}
                  placeholder="oh.tiedenwerk.…"
                  hint={t("tokenHint")}
                  showLabel={t("showSecret")}
                  hideLabel={t("hideSecret")}
                />
              )}
              <button
                type="button"
                className="self-start text-xs text-muted-foreground underline underline-offset-2 min-h-11"
                onClick={() => setUseLogin((v) => !v)}
              >
                {useLogin ? t("useTokenInstead") : t("useLoginInstead")}
              </button>

              {error && (
                <div role="alert" className="flex items-center gap-2 text-destructive text-sm">
                  <AlertCircle className="size-4 shrink-0" />
                  {error}
                </div>
              )}
              {tested && (
                <div className="flex flex-col gap-1 text-sm">
                  <div className="flex items-center gap-2 text-success">
                    <Check className="size-4 shrink-0" />
                    {t("testOk", { version: tested.version, items: tested.items })}
                  </div>
                  {tested.open_without_credentials && (
                    <div className="flex items-start gap-2 text-warning-strong">
                      <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                      {t("openWarningShort")}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap gap-2 justify-end">
                <Button variant="outline" onClick={handleTest} disabled={!canSubmit || test.isPending}>
                  {test.isPending && !save.isPending ? t("testing") : t("testButton")}
                </Button>
                <Button onClick={handleSave} disabled={!canSubmit || test.isPending || save.isPending}>
                  {save.isPending ? t("saving") : t("saveButton")}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </main>
  );
}
