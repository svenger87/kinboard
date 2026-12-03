"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { SecretField } from "@/components/settings/secret-field";
import { CheckCircle2, AlertCircle, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { WizardProgress } from "@/components/setup/wizard-progress";
import { WizardStepFooter } from "@/components/setup/wizard-step-footer";
import {
  useSaveHomeAssistantSettings,
  useTestHomeAssistantConnection,
} from "@/hooks";
import {
  OpenhabTestFailure,
  useSaveOpenhabSettings,
  useSetHomeProvider,
  useTestOpenhabConnection,
  type OpenhabTestAnswer,
} from "@/hooks/use-openhab";

/**
 * "Which smart home do you use?" (RFC-013 §6.3). Home Assistant is the
 * default and its form is the one this step always had; openHAB is the
 * second choice, and choosing it makes openHAB the family's home provider.
 */
export default function SetupHomeAssistantPage() {
  const t = useTranslations("setup.homeassistant");
  const [kind, setKind] = useState<"ha" | "openhab">("ha");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [testResult, setTestResult] = useState<
    | { ok: true; locationName: string }
    | { ok: false; message: string }
    | null
  >(null);

  const test = useTestHomeAssistantConnection();
  const save = useSaveHomeAssistantSettings();

  const handleTest = async () => {
    setTestResult(null);
    const cleanUrl = url.replace(/\/+$/, "");
    try {
      const res = await test.mutateAsync({ url: cleanUrl, access_token: token });
      const locationName: string = res?.config?.location_name ?? "Home Assistant";
      setTestResult({ ok: true, locationName });
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : t("fail") });
    }
  };

  const handleNext = async () => {
    if (!url || !token) return;
    const cleanUrl = url.replace(/\/+$/, "");
    try {
      await save.mutateAsync({ url: cleanUrl, access_token: token });
    } catch (err) {
      console.error("setup/homeassistant: save failed:", err);
      toast.error(t("fail"));
      throw err;
    }
  };

  if (kind === "openhab") return <SetupOpenhab onChoose={setKind} />;

  return (
    <>
      <WizardProgress current="homeassistant" />
      <Card><CardContent className="p-6 md:p-8">
        <ProviderChoice kind={kind} onChoose={setKind} />
        <h1 className="text-2xl font-display tracking-tight mb-2">{t("title")}</h1>
        <p className="text-muted-foreground text-sm mb-6">{t("description")}</p>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="ha-url">{t("urlLabel")}</Label>
            <Input
              id="ha-url"
              type="url"
              placeholder={t("urlPlaceholder")}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>

          <SecretField
            id="ha-token"
            label={t("tokenLabel")}
            value={token}
            onChange={setToken}
            placeholder={t("tokenPlaceholder")}
            hint={t("tokenHelp")}
            showLabel={t("showToken")}
            hideLabel={t("hideToken")}
          />

          <Button
            variant="outline"
            onClick={handleTest}
            disabled={!url || !token || test.isPending}
            className="self-start"
          >
            {test.isPending ? t("testing") : t("test")}
          </Button>

          {testResult?.ok && (
            <div className="flex items-center gap-2 text-sm text-success">
              <CheckCircle2 className="size-4" />
              {t("ok", { locationName: testResult.locationName })}
            </div>
          )}
          {testResult && !testResult.ok && (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertCircle className="size-4" />
              {testResult.message}
            </div>
          )}
        </div>
      </CardContent></Card>

      <WizardStepFooter
        step="homeassistant"
        onNextClick={handleNext}
        disabled={save.isPending}
      />
    </>
  );
}

function ProviderChoice({ kind, onChoose }: { kind: "ha" | "openhab"; onChoose: (k: "ha" | "openhab") => void }) {
  const t = useTranslations("setup.homeassistant");
  return (
    <div className="mb-6 flex flex-col gap-2">
      <p className="text-sm font-medium" id="smart-home-choice">{t("choiceLabel")}</p>
      <div role="radiogroup" aria-labelledby="smart-home-choice" className="flex flex-wrap gap-2">
        {(["ha", "openhab"] as const).map((k) => (
          <Button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            data-testid={`smart-home-${k}`}
            variant={kind === k ? "default" : "outline"}
            size="sm"
            className="min-h-11"
            onClick={() => onChoose(k)}
          >
            {k === "ha" ? t("choiceHa") : t("choiceOpenhab")}
          </Button>
        ))}
      </div>
    </div>
  );
}

function SetupOpenhab({ onChoose }: { onChoose: (k: "ha" | "openhab") => void }) {
  const t = useTranslations("setup.openhab");
  const tErr = useTranslations("settings.openhab.errors");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [result, setResult] = useState<{ ok: true; answer: OpenhabTestAnswer } | { ok: false; message: string } | null>(null);
  const test = useTestOpenhabConnection();
  const save = useSaveOpenhabSettings();
  const setProvider = useSetHomeProvider();

  const candidate = () => ({ url: url.trim().replace(/\/+$/, ""), api_token: token.trim() });
  const failure = (err: unknown) => tErr(err instanceof OpenhabTestFailure ? err.kind : "unreachable");

  const handleTest = async () => {
    setResult(null);
    try {
      setResult({ ok: true, answer: await test.mutateAsync(candidate()) });
    } catch (err) {
      setResult({ ok: false, message: failure(err) });
    }
  };

  const handleNext = async () => {
    if (!url.trim() || !token.trim()) return;
    try {
      await save.mutateAsync(candidate());
      await setProvider.mutateAsync("openhab");
    } catch (err) {
      console.error("setup/openhab: save failed:", err);
      toast.error(t("fail"));
      throw err;
    }
  };

  return (
    <>
      <WizardProgress current="homeassistant" />
      <Card><CardContent className="p-6 md:p-8">
        <ProviderChoice kind="openhab" onChoose={onChoose} />
        <h1 className="text-2xl font-display tracking-tight mb-2">{t("title")}</h1>
        <p className="text-muted-foreground text-sm mb-6">{t("description")}</p>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="openhab-url">{t("urlLabel")}</Label>
            <Input
              id="openhab-url"
              type="url"
              placeholder="http://openhab.local:8080"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>

          <SecretField
            id="openhab-token"
            label={t("tokenLabel")}
            value={token}
            onChange={setToken}
            placeholder="oh.tiedenwerk.…"
            hint={t("tokenHelp")}
            showLabel={t("showToken")}
            hideLabel={t("hideToken")}
          />

          <Button
            variant="outline"
            onClick={handleTest}
            disabled={!url.trim() || !token.trim() || test.isPending}
            className="self-start"
          >
            {test.isPending ? t("testing") : t("test")}
          </Button>

          {result?.ok && (
            <div className="flex flex-col gap-1 text-sm">
              <div className="flex items-center gap-2 text-success">
                <CheckCircle2 className="size-4" />
                {t("ok", { version: result.answer.version, items: result.answer.items })}
              </div>
              {result.answer.open_without_credentials && (
                <div className="flex items-start gap-2 text-warning-strong">
                  <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                  {t("openWarning")}
                </div>
              )}
            </div>
          )}
          {result && !result.ok && (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertCircle className="size-4" />
              {result.message}
            </div>
          )}
        </div>
      </CardContent></Card>

      <WizardStepFooter
        step="homeassistant"
        onNextClick={handleNext}
        disabled={save.isPending || setProvider.isPending}
      />
    </>
  );
}
