"use client";

import { useState, useEffect } from "react";
import { motion } from "framer-motion";
import { DlnaSection } from "./dlna-section";
import { IcloudSection } from "./icloud-section";
import { UploadSection } from "./upload-section";
import { useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  Camera,
  Check,
  RefreshCw,
  AlertCircle,
  Server,
  HardDrive,
  Cloud,
  Key,
  Loader2,
  Image as ImageIcon,
  FolderOpen,
  Upload,
  RotateCcw,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { IntegrationStatusBanner } from "@/components/integration-status-banner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { SecretField } from "@/components/settings/secret-field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  isImmichConnected,
  useDlnaStatus,
  useIcloudStatus,
  useImmichStatus,
  useImmichAlbums,
  useSaveImmichSettings,
  useTestImmichConnection,
  useDisconnectImmich,
  useUnsplashStatus,
  useSaveUnsplashSettings,
  useTestUnsplashConnection,
  useDisconnectUnsplash,
  useSetting,
  useUpdateSetting,
} from "@/hooks";
import { toast } from "sonner";
import { DEFAULT_MONTHLY_TERMS, allMonthTerms, customizedTerms } from "@/lib/unsplash-defaults";
import { PageHeader } from "@/components/page-header";
import { IntegrationConfigHint } from "@/components/integration-config-hint";
import { useDateFnsLocale, useIntlLocale } from "@/hooks/use-intl-locale";
import { pressable } from "@/lib/pressable";

export default function PhotoSettingsPage() {
  const t = useTranslations("settings.photos");
  const dateLocale = useDateFnsLocale();
  const intlLocale = useIntlLocale();

  // Localized month names (1-indexed)
  const monthName = (idx: number): string => {
    const date = new Date(2000, idx, 1);
    return format(date, "MMMM", { locale: dateLocale });
  };

  // ── Photo source toggle ──
  const { data: photoSourceRaw, isLoading: loadingSource } = useSetting<{ source: string } | null>("photo_source", null);
  const updateSetting = useUpdateSetting();
  const photoSource: "immich" | "unsplash" | "dlna" | "icloud" | "upload" =
    (photoSourceRaw?.source as "immich" | "unsplash" | "dlna" | "icloud" | "upload") || "immich";

  // ── Immich hooks ──
  const { data: immichSettings, isLoading: loadingImmich } = useImmichStatus();
  const saveImmichSettings = useSaveImmichSettings();
  const testImmichConnection = useTestImmichConnection();
  const disconnectImmichMutation = useDisconnectImmich();

  const immichConnected = isImmichConnected(immichSettings);
  const { data: albums, isLoading: loadingAlbums, refetch: refetchAlbums } = useImmichAlbums(immichConnected);

  // ── Immich local state ──
  const [immichUrl, setImmichUrl] = useState("");
  const [immichApiKey, setImmichApiKey] = useState("");
  const [immichDialogOpen, setImmichDialogOpen] = useState(false);
  const [immichError, setImmichError] = useState("");
  const [immichTestSuccess, setImmichTestSuccess] = useState(false);

  // ── Unsplash hooks ──
  const { data: unsplashSettings, isLoading: loadingUnsplash } = useUnsplashStatus();
  const saveUnsplashSettings = useSaveUnsplashSettings();
  const testUnsplashConnection = useTestUnsplashConnection();
  const disconnectUnsplashMutation = useDisconnectUnsplash();

  // Unsplash keeps its access key in `integration_secrets`, merged in
  // server-side — the browser never sees it, so the row existing is the
  // strongest signal available here.
  const unsplashConnected = !!unsplashSettings;
  const { data: dlnaSettings } = useDlnaStatus();
  const { data: icloudSettings } = useIcloudStatus();
  const dlnaConnected = !!dlnaSettings?.control_url;
  const icloudConnected = !!icloudSettings?.token;

  // ── Unsplash local state ──
  const [unsplashKey, setUnsplashKey] = useState("");
  const [unsplashDialogOpen, setUnsplashDialogOpen] = useState(false);
  const [unsplashError, setUnsplashError] = useState("");
  const [unsplashTestSuccess, setUnsplashTestSuccess] = useState(false);
  const [monthlyTerms, setMonthlyTerms] = useState<Record<string, string[]>>(
    Object.fromEntries(Object.entries(DEFAULT_MONTHLY_TERMS).map(([k, v]) => [k, [...v]]))
  );
  const [termsChanged, setTermsChanged] = useState(false);
  const [newTermInputs, setNewTermInputs] = useState<Record<string, string>>({});

  // Show what each month actually uses: the household's own list where they
  // edited one, the current defaults everywhere else.
  useEffect(() => {
    setMonthlyTerms(allMonthTerms(unsplashSettings?.monthly_terms));
  }, [unsplashSettings?.monthly_terms]);

  // ── Loading state ──
  const isLoading = loadingSource || loadingImmich || loadingUnsplash;

  if (isLoading) {
    return (
      <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
        <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
          <PageHeader
            icon={Camera}
            title={t("title")}
            subtitle={t("subtitleLoading")}
          />
          <Card>
            <div className="p-6">
              <div className="flex items-center gap-3">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
                <span className="text-muted-foreground">{t("loadingHint")}</span>
              </div>
            </div>
          </Card>
        </div>
      </main>
    );
  }

  // ── Source toggle handler ──
  const handleSourceChange = (value: string) => {
    updateSetting.mutate({ key: "photo_source", value: { source: value } });
  };

  // ── Immich handlers ──
  const selectedAlbum = immichSettings?.selected_album;

  const handleImmichConnect = async () => {
    if (!immichUrl || !immichApiKey) return;

    setImmichError("");
    setImmichTestSuccess(false);

    const cleanUrl = immichUrl.replace(/\/+$/, "");

    try {
      await testImmichConnection.mutateAsync({ url: cleanUrl, api_key: immichApiKey });
      setImmichTestSuccess(true);

      await saveImmichSettings.mutateAsync({
        url: cleanUrl,
        api_key: immichApiKey,
      });

      setImmichDialogOpen(false);
      setImmichUrl("");
      setImmichApiKey("");
      setImmichTestSuccess(false);
    } catch {
      setImmichError(t("immichConnectionFailed"));
    }
  };

  const handleImmichDisconnect = async () => {
    try {
      await disconnectImmichMutation.mutateAsync();
    } catch {
      toast.error(t("immichDisconnectFailed"));
    }
  };

  const handleAlbumChange = async (albumId: string) => {
    if (!immichSettings) return;

    try {
      await saveImmichSettings.mutateAsync({
        ...immichSettings,
        selected_album: albumId === "auto" ? undefined : albumId,
      });
    } catch {
      toast.error(t("immichAlbumChangeFailed"));
    }
  };

  // Find current month album for display
  const currentMonth = new Date();
  const monthPatterns = [
    `${currentMonth.getFullYear()}-${String(currentMonth.getMonth() + 1).padStart(2, "0")}`,
    currentMonth.toLocaleDateString("en-US", { month: "long", year: "numeric" }),
    currentMonth.toLocaleDateString(intlLocale, { month: "long", year: "numeric" }),
  ];
  const currentMonthAlbum = albums?.find((album) =>
    monthPatterns.some((pattern) =>
      album.name.toLowerCase().includes(pattern.toLowerCase())
    )
  );

  // ── Unsplash handlers ──
  const handleUnsplashConnect = async () => {
    if (!unsplashKey) return;

    setUnsplashError("");
    setUnsplashTestSuccess(false);

    try {
      await testUnsplashConnection.mutateAsync(unsplashKey);
      setUnsplashTestSuccess(true);

      // Only months someone edited are stored; the rest follow the
      // defaults, so a later release's better list still reaches them.
      await saveUnsplashSettings.mutateAsync({
        access_key: unsplashKey,
        monthly_terms: customizedTerms(monthlyTerms),
      });

      setUnsplashDialogOpen(false);
      setUnsplashKey("");
      setUnsplashTestSuccess(false);
    } catch {
      setUnsplashError(t("unsplashConnectionFailed"));
    }
  };

  const handleUnsplashDisconnect = async () => {
    try {
      await disconnectUnsplashMutation.mutateAsync();
    } catch {
      toast.error(t("unsplashDisconnectFailed"));
    }
  };

  const handleResetTerms = () => {
    setMonthlyTerms(
      Object.fromEntries(Object.entries(DEFAULT_MONTHLY_TERMS).map(([k, v]) => [k, [...v]]))
    );
    setNewTermInputs({});
    setTermsChanged(true);
  };

  const handleAddTerm = (month: string) => {
    const term = (newTermInputs[month] || "").trim();
    if (!term) return;
    setMonthlyTerms((prev) => ({
      ...prev,
      [month]: [...(prev[month] || []), term],
    }));
    setNewTermInputs((prev) => ({ ...prev, [month]: "" }));
    setTermsChanged(true);
  };

  const handleRemoveTerm = (month: string, index: number) => {
    setMonthlyTerms((prev) => ({
      ...prev,
      [month]: prev[month].filter((_, i) => i !== index),
    }));
    setTermsChanged(true);
  };

  const handleSaveTerms = async () => {
    if (!unsplashSettings) return;

    try {
      await saveUnsplashSettings.mutateAsync({
        ...unsplashSettings,
        monthly_terms: customizedTerms(monthlyTerms),
      });
      setTermsChanged(false);
      toast.success(t("termsSavedToast"));
    } catch {
      toast.error(t("termsSaveFailed"));
    }
  };

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
        <PageHeader
          icon={Camera}
          title={t("title")}
          subtitle={t("subtitle")}
        />

        {/* "Nothing is set up yet" has to mean all four, or a family who
            connected a NAS is told they have no photo source — and the
            uploaded library needs no connection at all: choosing it is
            setting it up. */}
        {photoSource !== "upload" && !immichConnected && !unsplashConnected && !dlnaConnected && !icloudConnected && (
          <IntegrationConfigHint
            title={t("notConfiguredTitle")}
            description={t("notConfiguredDescription")}
            docsHref="https://github.com/svenger87/tiedenwerk/wiki/Immich"
            docsLabel={t("notConfiguredDocsLabel")}
          />
        )}

        {/* Source Selector */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
        >
          <Card id="source" data-setting="source">
            <div className="p-6">
              <h2 className="font-medium mb-4">{t("sourceHeading")}</h2>
              <RadioGroup
                value={photoSource}
                onValueChange={handleSourceChange}
                className="flex flex-col gap-3"
              >
                <div className="flex items-center space-x-3">
                  <RadioGroupItem value="upload" id="source-upload" />
                  <Label htmlFor="source-upload" className="flex items-center gap-2 cursor-pointer">
                    <Upload className="size-4" />
                    {t("sourceUploadLabel")}
                    <span className="text-xs text-muted-foreground">{t("sourceUploadSuffix")}</span>
                  </Label>
                </div>
                <div className="flex items-center space-x-3">
                  <RadioGroupItem value="immich" id="source-immich" />
                  <Label htmlFor="source-immich" className="flex items-center gap-2 cursor-pointer">
                    <Server className="size-4" />
                    {t("sourceImmichLabel")}
                    <span className="text-xs text-muted-foreground">{t("sourceImmichSuffix")}</span>
                  </Label>
                </div>
                <div className="flex items-center space-x-3">
                  <RadioGroupItem value="dlna" id="source-dlna" />
                  <Label htmlFor="source-dlna" className="flex items-center gap-2 cursor-pointer">
                    <HardDrive className="size-4" />
                    {t("sourceDlnaLabel")}
                    <span className="text-xs text-muted-foreground">{t("sourceDlnaSuffix")}</span>
                  </Label>
                </div>
                <div className="flex items-center space-x-3">
                  <RadioGroupItem value="icloud" id="source-icloud" />
                  <Label htmlFor="source-icloud" className="flex items-center gap-2 cursor-pointer">
                    <Cloud className="size-4" />
                    {t("sourceIcloudLabel")}
                    <span className="text-xs text-muted-foreground">{t("sourceIcloudSuffix")}</span>
                  </Label>
                </div>
                <div className="flex items-center space-x-3">
                  <RadioGroupItem value="unsplash" id="source-unsplash" />
                  <Label htmlFor="source-unsplash" className="flex items-center gap-2 cursor-pointer">
                    <ImageIcon className="size-4" />
                    {t("sourceUnsplashLabel")}
                    <span className="text-xs text-muted-foreground">{t("sourceUnsplashSuffix")}</span>
                  </Label>
                </div>
              </RadioGroup>
            </div>
          </Card>
        </motion.div>

        {/* ═══════════════ IMMICH SECTION ═══════════════ */}
        {photoSource === "immich" && (
          <>
            {/* Immich Connection Status */}
            <IntegrationStatusBanner
              connected={immichConnected}
              icon={<Server className="size-6" strokeWidth={1.75} />}
              serviceName={t("immichConnectionTitle")}
              connectedLabel={t("immichConnectedBadge")}
              connectedSubtitle={immichConnected ? immichSettings?.url : undefined}
              onConnect={immichConnected ? undefined : () => setImmichDialogOpen(true)}
              onDisconnect={immichConnected ? handleImmichDisconnect : undefined}
              connectLabel={t("immichConnectButton")}
              disconnectLabel={t("immichDisconnectButton")}
              disconnectDialogTitle={t("immichDisconnectDialogTitle")}
              disconnectDialogDescription={t("immichDisconnectDialogDescription")}
              disconnectedTitle={t("immichConnectionTitle")}
              disconnectedBody={t("immichNotConnected")}
            />

            {/* Immich connect dialog */}
            <Dialog open={immichDialogOpen} onOpenChange={setImmichDialogOpen}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t("immichDialogTitle")}</DialogTitle>
                </DialogHeader>
                <div className="flex flex-col gap-4 mt-4">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="immich-url">
                      <Server className="size-4 inline mr-2" />
                      {t("immichUrlLabel")}
                    </Label>
                    <Input
                      id="immich-url"
                      type="url"
                      placeholder={t("immichUrlPlaceholder")}
                      value={immichUrl}
                      onChange={(e) => setImmichUrl(e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t("immichUrlHint")}
                    </p>
                  </div>
                  <SecretField
                    id="immich-api-key"
                    label={t("immichApiKeyLabel")}
                    icon={Key}
                    value={immichApiKey}
                    onChange={setImmichApiKey}
                    placeholder={t("immichApiKeyPlaceholder")}
                    hint={t("immichApiKeyHint")}
                    showLabel={t("showKey")}
                    hideLabel={t("hideKey")}
                  />

                  {immichError && (
                    <div className="flex items-center gap-2 text-destructive text-sm">
                      <AlertCircle className="size-4" />
                      {immichError}
                    </div>
                  )}

                  {immichTestSuccess && (
                    <div className="flex items-center gap-2 text-success text-sm">
                      <Check className="size-4" />
                      {t("immichConnectionSuccess")}
                    </div>
                  )}

                  <Button
                    onClick={handleImmichConnect}
                    disabled={!immichUrl || !immichApiKey || testImmichConnection.isPending || saveImmichSettings.isPending}
                    className="w-full"
                  >
                    {testImmichConnection.isPending || saveImmichSettings.isPending ? (
                      <>
                        <Loader2 className="size-4 mr-2 animate-spin" />
                        {t("immichConnecting")}
                      </>
                    ) : (
                      <>
                        <Check className="size-4 mr-2" />
                        {t("immichConnectSubmit")}
                      </>
                    )}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            {/* Immich album details (connected only) */}
            {immichConnected && (
              <Card className="p-6">
                <div className="flex flex-col gap-4">
                  {/* Album Selection */}
                  <div className="flex flex-col gap-2">
                    <Label>{t("albumLabel")}</Label>
                    <Select
                      value={selectedAlbum || "auto"}
                      onValueChange={handleAlbumChange}
                      disabled={loadingAlbums}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={t("albumPlaceholder")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">
                          <div className="flex items-center gap-2">
                            <FolderOpen className="size-4" />
                            <span>{t("albumAuto")}</span>
                          </div>
                        </SelectItem>
                        {albums?.map((album) => (
                          <SelectItem key={album.id} value={album.id}>
                            <div className="flex items-center justify-between gap-4">
                              <span>{album.name}</span>
                              <Badge variant="outline" className="text-xs">
                                {t("albumPhotosCount", { count: album.assetCount })}
                              </Badge>
                            </div>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {!selectedAlbum && currentMonthAlbum && (
                      <p className="text-xs text-muted-foreground">
                        {t("currentMonthAlbumHint", {
                          name: currentMonthAlbum.name,
                          count: currentMonthAlbum.assetCount,
                        })}
                      </p>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-2 pt-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => refetchAlbums()}
                      disabled={loadingAlbums}
                    >
                      <RefreshCw
                        className={`size-4 mr-2 ${loadingAlbums ? "animate-spin" : ""}`}
                      />
                      {t("albumsRefreshButton")}
                    </Button>
                  </div>
                </div>
              </Card>
            )}

            {/* Album Preview */}
            {immichConnected && albums && albums.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.1 }}
              >
                <Card id="albums" data-setting="albums">
                  <div className="p-6">
                    <div className="flex items-center gap-3 mb-4">
                      <ImageIcon className="size-5 text-primary" />
                      <h2 className="font-medium">{t("albumsHeading")}</h2>
                      <Badge variant="outline">{t("albumsCountBadge", { count: albums.length })}</Badge>
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                      {albums.slice(0, 8).map((album) => (
                        <div
                          key={album.id}
                          className={`p-3 rounded-lg border transition-colors cursor-pointer ${
                            selectedAlbum === album.id || (!selectedAlbum && currentMonthAlbum?.id === album.id)
                              ? "border-primary bg-primary/5"
                              : "border-border hover:border-primary/50"
                          }`}
                          {...pressable(() => handleAlbumChange(album.id))} aria-pressed={selectedAlbum === album.id || (!selectedAlbum && currentMonthAlbum?.id === album.id)}
                        >
                          <p className="font-medium text-sm truncate">{album.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {t("albumPhotosCount", { count: album.assetCount })}
                          </p>
                        </div>
                      ))}
                    </div>
                    {albums.length > 8 && (
                      <p className="text-xs text-muted-foreground mt-3">
                        {t("albumsMore", { count: albums.length - 8 })}
                      </p>
                    )}
                  </div>
                </Card>
              </motion.div>
            )}
          </>
        )}

        {/* ═══════════════ DLNA SECTION ═══════════════ */}
        {photoSource === "upload" && <UploadSection />}

        {photoSource === "dlna" && <DlnaSection />}

        {/* ═══════════════ ICLOUD SECTION ═══════════════ */}
        {photoSource === "icloud" && <IcloudSection />}

        {/* ═══════════════ UNSPLASH SECTION ═══════════════ */}
        {photoSource === "unsplash" && (
          <>
            {/* Unsplash Connection Status */}
            <IntegrationStatusBanner
              connected={unsplashConnected}
              icon={<ImageIcon className="size-6" strokeWidth={1.75} />}
              serviceName={t("unsplashConnectionTitle")}
              connectedLabel={t("unsplashConnectedBadge")}
              connectedSubtitle={unsplashConnected ? t("unsplashApiKeyConfigured") : undefined}
              onConnect={unsplashConnected ? undefined : () => setUnsplashDialogOpen(true)}
              onDisconnect={unsplashConnected ? handleUnsplashDisconnect : undefined}
              connectLabel={t("unsplashConnectButton")}
              disconnectLabel={t("unsplashDisconnectButton")}
              disconnectDialogTitle={t("unsplashDisconnectDialogTitle")}
              disconnectDialogDescription={t("unsplashDisconnectDialogDescription")}
              disconnectedTitle={t("unsplashConnectionTitle")}
              disconnectedBody={t("unsplashNotConnected")}
            />

            {/* Unsplash connect dialog */}
            <Dialog open={unsplashDialogOpen} onOpenChange={setUnsplashDialogOpen}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t("unsplashDialogTitle")}</DialogTitle>
                </DialogHeader>
                <div className="flex flex-col gap-4 mt-4">
                  <SecretField
                    id="unsplash-key"
                    label={t("unsplashAccessKeyLabel")}
                    icon={Key}
                    value={unsplashKey}
                    onChange={setUnsplashKey}
                    placeholder={t("unsplashAccessKeyPlaceholder")}
                    hint={t("unsplashAccessKeyHint")}
                    showLabel={t("showKey")}
                    hideLabel={t("hideKey")}
                  />

                  {unsplashError && (
                    <div className="flex items-center gap-2 text-destructive text-sm">
                      <AlertCircle className="size-4" />
                      {unsplashError}
                    </div>
                  )}

                  {unsplashTestSuccess && (
                    <div className="flex items-center gap-2 text-success text-sm">
                      <Check className="size-4" />
                      {t("unsplashConnectionSuccess")}
                    </div>
                  )}

                  <Button
                    onClick={handleUnsplashConnect}
                    disabled={!unsplashKey || testUnsplashConnection.isPending || saveUnsplashSettings.isPending}
                    className="w-full"
                  >
                    {testUnsplashConnection.isPending || saveUnsplashSettings.isPending ? (
                      <>
                        <Loader2 className="size-4 mr-2 animate-spin" />
                        {t("unsplashConnecting")}
                      </>
                    ) : (
                      <>
                        <Check className="size-4 mr-2" />
                        {t("unsplashConnectSubmit")}
                      </>
                    )}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            {/* Monthly Search Terms */}
            {unsplashConnected && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.1 }}
              >
                <Card id="search-terms" data-setting="search-terms">
                  <div className="p-6">
                    <div className="flex items-center justify-between mb-4">
                      <div className="flex items-center gap-3">
                        <ImageIcon className="size-5 text-primary" />
                        <h2 className="font-medium">{t("termsHeading")}</h2>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={handleResetTerms}
                        >
                          <RotateCcw className="size-4 mr-2" />
                          {t("termsResetButton")}
                        </Button>
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground mb-4">
                      {t("termsIntro")}
                    </p>
                    <div className="flex flex-col gap-4">
                      {Array.from({ length: 12 }, (_, index) => {
                        const month = String(index + 1);
                        const terms = monthlyTerms[month] || [];
                        return (
                          <div key={index} className="flex flex-col gap-2">
                            <Label className="text-xs font-medium">{monthName(index)}</Label>
                            <div className="flex flex-wrap gap-1.5">
                              {terms.map((term, termIndex) => (
                                <span
                                  key={termIndex}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-primary/10 text-xs text-foreground"
                                >
                                  {term}
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveTerm(month, termIndex)}
                                    className="ml-0.5 hover:text-destructive transition-colors"
                                    aria-label={t("termsRemoveAria", { term })}
                                  >
                                    ×
                                  </button>
                                </span>
                              ))}
                            </div>
                            <div className="flex gap-2">
                              <Input
                                value={newTermInputs[month] || ""}
                                onChange={(e) => setNewTermInputs((prev) => ({ ...prev, [month]: e.target.value }))}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    handleAddTerm(month);
                                  }
                                }}
                                placeholder={t("termsAddPlaceholder")}
                                className="text-sm h-8"
                              />
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => handleAddTerm(month)}
                                className="h-8 px-3 shrink-0"
                              >
                                +
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {termsChanged && (
                      <div className="flex justify-end mt-4">
                        <Button
                          onClick={handleSaveTerms}
                          disabled={saveUnsplashSettings.isPending}
                          size="sm"
                        >
                          {saveUnsplashSettings.isPending ? (
                            <>
                              <Loader2 className="size-4 mr-2 animate-spin" />
                              {t("termsSavingButton")}
                            </>
                          ) : (
                            <>
                              <Check className="size-4 mr-2" />
                              {t("termsSaveButton")}
                            </>
                          )}
                        </Button>
                      </div>
                    )}
                  </div>
                </Card>
              </motion.div>
            )}
          </>
        )}

        {/* Info */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
        >
          <Card>
            <div className="p-6">
              <h3 className="font-medium mb-2">{t("infoHeading")}</h3>
              <ul className="text-sm text-muted-foreground flex flex-col gap-1">
                {photoSource === "immich" ? (
                  <>
                    <li>&#8226; {t("immichInfo1")}</li>
                    <li>&#8226; {t("immichInfo2")}</li>
                    <li>&#8226; {t("immichInfo3")}</li>
                    <li>&#8226; {t("immichInfo4")}</li>
                  </>
                ) : (
                  <>
                    <li>&#8226; {t("unsplashInfo1")}</li>
                    <li>&#8226; {t("unsplashInfo2")}</li>
                    <li>&#8226; {t("unsplashInfo3")}</li>
                    <li>&#8226; {t("unsplashInfo4")}</li>
                  </>
                )}
              </ul>
            </div>
          </Card>
        </motion.div>
      </div>
    </main>
  );
}
