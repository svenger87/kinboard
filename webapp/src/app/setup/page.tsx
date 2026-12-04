"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { ErrorState } from "@/components/error-state";
import { useSetupState } from "@/hooks";
import { useInstanceSetup } from "@/hooks/use-instance-setup";
import { firstIncompleteStep, installStepsDue, stepHref } from "@/lib/first-run";

export default function SetupRootPage() {
  const router = useRouter();
  const t = useTranslations("setup");
  const { data: state, isLoading, isError, refetch, isFetching } = useSetupState();
  const { data: instance, isLoading: instanceLoading } = useInstanceSetup();

  useEffect(() => {
    if (isLoading || instanceLoading || !state) return;
    // Send the user to the first incomplete step: the install's own steps
    // first, once, for its operator (RFC-024 §8), then the family's.
    // Skipping is fine — the user comes back here via the dashboard
    // checklist; we always route forward, never back.
    router.replace(stepHref(firstIncompleteStep(state, installStepsDue(instance))));
  }, [isLoading, instanceLoading, state, instance, router]);

  // The state is asked for once (no retry): when that fails, the spinner
  // below would turn forever with nothing to press.
  if (isError && !isFetching) {
    return (
      <div className="py-12">
        <ErrorState message={t("stateLoadFailed")} onRetry={() => void refetch()} />
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center py-24">
      <Loader2 className="size-8 animate-spin text-muted-foreground" />
    </div>
  );
}
