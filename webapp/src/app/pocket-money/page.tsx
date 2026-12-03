"use client";

import { useGrowthPoints } from "@/hooks/use-point-rewards";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { CalendarClock, Clock, Palette, PiggyBank, Plus, ShoppingBag, Star } from "lucide-react";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { PocketMoneyGoal } from "@/types/database";
import { Skeleton } from "@/components/ui/skeleton";
import { ReactingCreature } from "@/components/pocket-money/creature-reaction";
import type { StageUp } from "@/lib/pocket-money/creature-reactions";
import { CreatureLookEditor } from "@/components/pocket-money/creature-look-editor";
import { hasDrawnArt, readLook, type AvatarStyle, type CreatureLook } from "@/lib/pocket-money/creatures";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { BalanceDisplay } from "@/components/pocket-money/balance-display";
import { GoalCard } from "@/components/pocket-money/goal-card";
import { GoalAddDialog } from "@/components/pocket-money/goal-add-dialog";
import { CelebrationOverlay } from "@/components/pocket-money/celebration-overlay";
import { StagesSheet } from "@/components/pocket-money/stages-sheet";
import { useCreatureMood } from "@/hooks/use-creature-mood";
import {
  useUpdatePocketMoneyGoal,
  useDeletePocketMoneyGoal,
  usePocketMoneyAccounts,
  usePocketMoneyGoals,
  usePocketMoneyAccountTransactions,
  useCreateWithdrawalRequest,
  useWithdrawalRequests,
  usePeople,
  usePointRewards,
  usePointRedemptions,
  usePointTotals,
  useOwnedItems,
  useCreatures,
  activeCreatureOf,
  useUpdateCreature,
} from "@/hooks";
import { RewardsPanel } from "@/components/pocket-money/rewards-panel";
import { pointsStageWrites } from "@/lib/pocket-money/points";
import { creatureStage } from "@/lib/creatures/stage";
import { AmountDialog } from "@/components/pocket-money/amount-dialog";
import { nextAllowanceDate, daysUntil } from "@/lib/pocket-money/allowance";
import { formatCents } from "@/lib/pocket-money/format";
import { useFestivalLook } from "@/hooks/use-festival";
import { useIntlLocale } from "@/hooks/use-intl-locale";

type CelebrationKind = "evolution" | "goal-reached" | "interest-pay";

export default function PocketMoneyPage() {
  const t = useTranslations("pocketMoney");
  const tCommon = useTranslations("common");
  const intlLocale = useIntlLocale();
  const router = useRouter();
  const { data: accounts = [], isPending } = usePocketMoneyAccounts();
  const { data: people = [] } = usePeople();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  // Non-null while editing; the dialog doubles as the editor.
  const [editingGoal, setEditingGoal] = useState<PocketMoneyGoal | null>(null);
  const [goalPendingDelete, setGoalPendingDelete] = useState<PocketMoneyGoal | null>(null);
  const [stagesSheetOpen, setStagesSheetOpen] = useState(false);
  const [spendDialogOpen, setSpendDialogOpen] = useState(false);
  const [celebration, setCelebration] = useState<CelebrationKind | null>(null);
  // The stage the avatar grew from, for the hatching scene a drawn look plays.
  const [celebrationFrom, setCelebrationFrom] = useState(1);
  // …and to. A tick on another screen announces the new stage before this
  // screen's points have caught up, so it is not always the stage shown.
  const [celebrationTo, setCelebrationTo] = useState<number | null>(null);
  // The stage last celebrated, and when: a stage-up reached by a tick arrives
  // twice -- with the tick (the creature's reaction) and once the points
  // refetch (the effect below) -- and plays once.
  const lastCelebrated = useRef<{ personId: string; to: number; at: number } | null>(null);
  const [lookSheetOpen, setLookSheetOpen] = useState(false);

  useEffect(() => {
    if (!activeId && accounts.length > 0) setActiveId(accounts[0].id);
  }, [accounts, activeId]);

  const celebrateStage = useCallback((personId: string, from: number, to: number) => {
    const last = lastCelebrated.current;
    if (last && last.personId === personId && last.to === to && Date.now() - last.at < 30_000) return;
    lastCelebrated.current = { personId, to, at: Date.now() };
    setCelebrationFrom(from);
    setCelebrationTo(to);
    setCelebration("evolution");
  }, []);

  // ?child=<person id>: the shortcut on a child's profile opens their tab.
  // Read once from the address rather than with useSearchParams, which would
  // need a Suspense boundary around the whole page.
  useEffect(() => {
    if (accounts.length === 0) return;
    const child = new URLSearchParams(window.location.search).get("child");
    const match = child ? accounts.find((a) => a.person_id === child) : undefined;
    if (match) setActiveId(match.id);
  }, [accounts]);

  const active = accounts.find((a) => a.id === activeId) ?? accounts[0];
  const { data: goals = [] } = usePocketMoneyGoals(active?.id);
  const { data: transactions = [] } = usePocketMoneyAccountTransactions(active?.id);
  const createWithdrawalRequest = useCreateWithdrawalRequest();
  const updateCreature = useUpdateCreature();
  const updateGoal = useUpdatePocketMoneyGoal();
  const deleteGoal = useDeletePocketMoneyGoal();
  // Pending spend requests for the active account — drives the
  // "waiting for parent approval" hint above the goal/balance area.
  const { data: pendingRequests = [] } = useWithdrawalRequests(
    active?.id,
    "pending",
  );

  // The child's creature (RFC-017): its own row, switched on by a parent,
  // growing with the task points the child has earned or -- as before, for a
  // child whose creature was set to it -- with the money in this account.
  // Points buy rewards. A child without a creature sees the money only.
  // Waits for the creatures before the first paint, so a child's creature does
  // not pop in after their money; a failed read shows the money alone.
  const { data: creatures, isPending: creaturesPending } = useCreatures();
  const creature = activeCreatureOf(creatures, active?.person_id);
  const { ready: pointsReady, totalsFor } = usePointTotals();
  const { ready: ownedReady, ownedFor } = useOwnedItems();
  // During a festival, its outfit instead of the child's own item (RFC-020 §2.3).
  const festive = useFestivalLook();
  const { data: rewards = [] } = usePointRewards();
  const { data: redemptions = [] } = usePointRedemptions();
  // Sleepy at night, happy once today's tasks are done: one answer for the
  // creature and the stages sheet's current stage.
  const mood = useCreatureMood(active?.person_id);
  const pointThresholds = useGrowthPoints();
  const points = active ? totalsFor(active.person_id) : null;
  const stage = creatureStage({
    creature: creature ?? { grows_with: "money", best_tier: 1 },
    account: active,
    earnedPoints: points?.earned ?? 0,
    pointThresholds,
  });
  const pointsMode = Boolean(creature) && stage.mode === "points";

  // Celebrate a promotion, and record the high-water mark.
  //
  // The stage now follows the balance, so it can go down as well as up.
  // `last_seen_tier` gates the celebration and must therefore track the
  // stage in both directions — otherwise a kid who reaches stage 6,
  // spends down to 4 and saves back to 6 would get no celebration the
  // second time. `best_tier` only ever climbs; that's the whole point of
  // it.
  //
  // In points mode the stage follows the points earned and never shows less
  // than best_tier, so it waits for the points to load -- "not loaded yet"
  // read as "no points" would drop the stage and celebrate it coming back --
  // and a switch from money to points that only brings back a stage reached
  // before is recorded without a celebration.
  useEffect(() => {
    if (!active || !creature) return;
    if (pointsMode && !pointsReady) return;
    // best_tier is written in money mode only: in points mode the stage is
    // the points' own and must be able to go back down (pointsStageWrites).
    const { celebrate, update } = pointsStageWrites({
      stage,
      lastSeenTier: creature.last_seen_tier,
      storedBestTier: creature.best_tier,
    });
    if (celebrate) celebrateStage(active.person_id, creature.last_seen_tier ?? stage.tier - 1, stage.tier);

    if (Object.keys(update).length > 0) {
      updateCreature.mutateAsync({ personId: creature.person_id, change: update }).catch(console.error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, creature?.person_id, active?.balance_cents, stage.tier, pointsMode, pointsReady]);

  // Stable callback so re-renders don't reset CelebrationOverlay's
  // dismissal timer mid-animation.
  const handleCelebrationDone = useCallback(() => {
    setCelebration(null);
    setCelebrationTo(null);
  }, []);

  // Sum today's interest transactions for the "+ N today" tag.
  const todayInterestCents = (() => {
    if (!transactions.length) return 0;
    const today = new Date().toISOString().slice(0, 10);
    return transactions
      .filter((tx) => tx.type === "interest" && tx.created_at.startsWith(today))
      .reduce((sum, tx) => sum + tx.amount_cents, 0);
  })();

  // Stage + high-water mark: the balance's in money mode, the points' in
  // points mode (avatarStage).
  const currentTier = stage.tier;
  const bestTier = stage.best;
  const showBestBadge = bestTier > currentTier;

  // When the next allowance lands. Previously nowhere in the UI, which
  // is why a fortnightly allowance that was working perfectly got
  // reported as broken — ten quiet days look identical to a dead cron.
  const nextAllowance =
    active && active.weekly_allowance_cents > 0
      ? nextAllowanceDate({
          lastAllowanceAt: active.last_allowance_at,
          intervalDays: active.allowance_interval_days ?? 7,
          dayOfWeek: active.allowance_day_of_week,
        })
      : null;

  // Ask a parent to release money for a goal. Previously inline on the
  // primary goal only, with errors going to the console — so a child
  // tapping "ready to buy" on a failure saw no response at all.
  const requestGoalPurchase = (goal: { id: string; name: string; target_amount_cents: number }) => {
    createWithdrawalRequest
      .mutateAsync({
        accountId: active.id,
        input: {
          amount_cents: goal.target_amount_cents,
          reason: goal.name,
          related_goal_id: goal.id,
        },
      })
      .then(() => toast.success(t("goalRequestSent")))
      .catch((err) =>
        toast.error(t("goalRequestFailed"), {
          description: err instanceof Error ? err.message : undefined,
        }),
      );
  };

  const openGoalEditor = (goal: PocketMoneyGoal) => {
    setEditingGoal(goal);
    setGoalDialogOpen(true);
  };

  const makeGoalPrimary = (goal: PocketMoneyGoal) => {
    updateGoal
      .mutateAsync({ id: goal.id, accountId: active.id, update: { is_primary: true } })
      .catch((err) =>
        toast.error(t("goalUpdateFailed"), {
          description: err instanceof Error ? err.message : undefined,
        }),
      );
  };

  const confirmDeleteGoal = () => {
    if (!goalPendingDelete) return;
    const goal = goalPendingDelete;
    setGoalPendingDelete(null);
    deleteGoal
      .mutateAsync({ id: goal.id, accountId: active.id })
      .then(() => toast.success(t("goalDeleted", { name: goal.name })))
      .catch((err) =>
        toast.error(t("goalDeleteFailed"), {
          description: err instanceof Error ? err.message : undefined,
        }),
      );
  };

  const primaryGoal = goals.find((g) => g.is_primary && g.status === "active");
  const secondaryGoals = goals.filter((g) => !g.is_primary && g.status === "active");

  if (isPending || creaturesPending) {
    return (
      <main id="main-content" className="p-8 max-w-2xl mx-auto space-y-3">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </main>
    );
  }

  if (accounts.length === 0) {
    return (
      <main id="main-content" className="p-8 max-w-2xl mx-auto space-y-6">
        <PageHeader title={t("title")} icon={PiggyBank} />
        <EmptyState
          icon={PiggyBank}
          title={t("noAccountsYet")}
          action={{ label: t("goToSettings"), onClick: () => router.push("/settings/pocket-money") }}
        />
      </main>
    );
  }

  if (!active) return null;

  const activePerson = people.find((p) => p.id === active.person_id);
  const activeLook = readLook(creature?.look, ownedFor(active.person_id));
  const species = creature?.species ?? "dragon";
  const creatureStyle = creature?.style ?? "classic";

  // A child in points mode needs no money set up: the money part of the page
  // shows only when there is money to show.
  const usesMoney =
    !pointsMode ||
    active.balance_cents > 0 ||
    active.weekly_allowance_cents > 0 ||
    goals.some((g) => g.status === "active") ||
    pendingRequests.length > 0;

  const moneySummary = (
    <>
        <BalanceDisplay
          cents={active.balance_cents}
          currency={active.currency}
          todayInterestCents={todayInterestCents}
        />

        {/* When the next allowance lands. The single most-missed piece of
            information on this screen: without it there is no way to tell
            "not due yet" from "the job is broken". */}
        {nextAllowance && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarClock className="size-3.5 shrink-0" />
            {(() => {
              const days = daysUntil(nextAllowance);
              const amount = formatCents(active.weekly_allowance_cents, active.currency, intlLocale);
              if (days === 0) return t("nextAllowanceToday", { amount });
              if (days === 1) return t("nextAllowanceTomorrow", { amount });
              return t("nextAllowanceInDays", {
                amount,
                days,
                date: nextAllowance.toLocaleDateString(intlLocale, {
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                }),
              });
            })()}
          </p>
        )}
    </>
  );

  return (
    <main id="main-content" // Widens on a wall panel: with one account this left ~68% of a portrait
      // display empty (audit KB-67).
      className="mx-auto w-full max-w-3xl space-y-6 p-6 safe-area-inset lg:max-w-5xl">
      <PageHeader
        title={t("title")}
        icon={PiggyBank}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/settings/pocket-money">{t("manage")}</Link>
          </Button>
        }
      />

      {accounts.length > 1 && (
        <SegmentedControl value={active.id} onValueChange={setActiveId} className="overflow-x-auto">
          {accounts.map((a) => {
            const p = people.find((pp) => pp.id === a.person_id);
            return (
              <SegmentedControlItem key={a.id} value={a.id}>
                {p?.name ?? a.person_id.slice(0, 6)}
              </SegmentedControlItem>
            );
          })}
        </SegmentedControl>
      )}

      <div className="flex flex-col items-center text-center space-y-3">
        {/* The creature's name, the child's own, above it -- shown only here,
            on the family's own screens. */}
        {creature && activeLook.name && (
          <p className="text-2xl font-bold leading-tight" data-testid="creature-name">
            {activeLook.name}
          </p>
        )}
        {/* The child's own avatar: tapping it makes it hop and send up
            hearts (an egg shakes). The look is theirs to change, no PIN.
            It cheers when one of the child's tasks is ticked off anywhere,
            and a new stage reached that way plays the celebration. A child
            without a creature (RFC-017: a parent switches it on) sees their
            money only. */}
        {creature && (
        <ReactingCreature
          personId={active.person_id}
          onStageUp={({ from, to }: StageUp) => celebrateStage(active.person_id, from, to)}
          species={species}
          tier={currentTier}
          style={creatureStyle}
          // The festival's outfit on the avatar only: the editor shows the child's own items.
          look={festive(activeLook)}
          mood={mood}
          size={220}
          tappable
          label={t(`species.${species}.tier${currentTier}` as never)}
          tapLabel={t("tapAvatarAria", { stage: t(`species.${species}.tier${currentTier}` as never) })}
        />
        )}
        {creature && hasDrawnArt(species) && (
          <Button
            variant="ghost"
            size="sm"
            // Waits for the purchases: the editor saves the whole look, and
            // one opened before they load would take worn items off.
            disabled={!ownedReady}
            onClick={() => setLookSheetOpen(true)}
            className="text-muted-foreground"
            data-testid="change-look"
          >
            <Palette className="size-4 mr-1.5" />
            {t("changeLook")}
          </Button>
        )}
        <div className="flex flex-col items-center gap-0.5">
          {activePerson?.name && (
            <p className="text-lg font-semibold text-muted-foreground">{activePerson.name}</p>
          )}
          {/* Stage caption + next-stage hint — explains what the avatar means
              and what saving more will do. Without this the avatar evolution
              isn't legible to a kid (or parent) on first glance. The whole
              caption is tappable; opens the stages sheet so the kid can see
              the full evolution journey + thresholds. */}
          {creature && (
          <button
            type="button"
            onClick={() => setStagesSheetOpen(true)}
            // A visible affordance rather than a 10px instruction telling a
            // child that something is tappable (audit KB-59). The border makes
            // the target legible on its own; the hint text is gone.
            className="flex flex-col items-center gap-0.5 rounded-xl border border-border/70 px-4 py-2 transition hover:bg-white/[0.04] hover:border-border active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-month-primary/50"
            aria-label={t("stagesSheetOpenAria")}
          >
            <p className="text-xl font-bold flex items-center gap-2">
              {t(`species.${species}.tier${currentTier}` as never)}
              {showBestBadge && (
                <span
                  className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300"
                  title={t("bestStageTooltip")}
                >
                  <Star className="size-3 fill-current" />
                  {t("bestStageBadge", {
                    stage: t(`species.${species}.tier${bestTier}` as never),
                  })}
                </span>
              )}
            </p>
            {(() => {
              if (stage.next === null) {
                return <p className="text-base font-medium text-muted-foreground">{t("maxStageHint")}</p>;
              }
              const nextStage = t(`species.${species}.tier${stage.next.tier}` as never);
              return (
                <p className="text-base font-medium text-muted-foreground">
                  {stage.mode === "points"
                    ? t("nextStageHintPoints", { stage: nextStage, count: stage.next.at })
                    : t("nextStageHint", {
                        stage: nextStage,
                        amount: formatCents(stage.next.at, active.currency, intlLocale),
                      })}
                </p>
              );
            })()}
          </button>
          )}
        </div>
        {!pointsMode && moneySummary}
      </div>

      {pointsMode && points && (
        <RewardsPanel
          personId={active.person_id}
          totals={points}
          rewards={rewards}
          redemptions={redemptions.filter((r) => r.person_id === active.person_id)}
        />
      )}

      {usesMoney && (
      <>
      {pointsMode && (
        <div className="flex flex-col items-center gap-1 border-t border-border pt-6">
          <h2 className="text-lg font-semibold">{t("moneyHeading")}</h2>
          {moneySummary}
        </div>
      )}

      {pendingRequests.length > 0 && (
        // A waiting request now offers the way to resolve it. The nav
        // badge brings a parent here, but approval is PIN-gated in
        // settings — without this link the badge led to a screen where
        // nothing could be done about it.
        <div className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 flex items-center gap-3 text-sm">
          <Clock className="size-4 text-amber-400 shrink-0" />
          <p className="text-amber-100/90 flex-1 min-w-0">
            {pendingRequests.length === 1
              ? t("pendingRequestHintOne", {
                  amount: formatCents(
                    pendingRequests[0].amount_cents,
                    active.currency,
                    intlLocale,
                  ),
                })
              : t("pendingRequestHintMany", {
                  count: pendingRequests.length,
                })}
          </p>
          <Button asChild size="sm" variant="outline" className="shrink-0">
            <Link href="/settings/pocket-money">{t("reviewRequests")}</Link>
          </Button>
        </div>
      )}

      {primaryGoal && (
        <GoalCard
          goal={primaryGoal}
          currentBalanceCents={active.balance_cents}
          currency={active.currency}
          variant="primary"
          allowanceCents={active.weekly_allowance_cents}
          allowanceIntervalDays={active.allowance_interval_days ?? 7}
          onReadyToBuy={() => requestGoalPurchase(primaryGoal)}
          onEdit={() => openGoalEditor(primaryGoal)}
          onDelete={() => setGoalPendingDelete(primaryGoal)}
        />
      )}

      {secondaryGoals.length > 0 && (
        <div className="overflow-x-auto flex gap-3 -mx-6 px-6 pb-2">
          {secondaryGoals.map((g) => (
            <GoalCard
              key={g.id}
              goal={g}
              currentBalanceCents={active.balance_cents}
              currency={active.currency}
              allowanceCents={active.weekly_allowance_cents}
              allowanceIntervalDays={active.allowance_interval_days ?? 7}
              onReadyToBuy={() => requestGoalPurchase(g)}
              onEdit={() => openGoalEditor(g)}
              onDelete={() => setGoalPendingDelete(g)}
              onMakePrimary={() => makeGoalPrimary(g)}
            />
          ))}
        </div>
      )}

      <div className="flex gap-3">
        <Button onClick={() => setGoalDialogOpen(true)}>
          <Plus className="size-4 mr-2" />
          {t("addGoal")}
        </Button>
        <Button
          variant="outline"
          onClick={() => setSpendDialogOpen(true)}
        >
          <ShoppingBag className="size-4 mr-2" />
          {t("spend")}
        </Button>
      </div>
      </>
      )}

      <GoalAddDialog
        accountId={active.id}
        open={goalDialogOpen}
        goal={editingGoal}
        onOpenChange={(open) => {
          setGoalDialogOpen(open);
          if (!open) setEditingGoal(null);
        }}
      />

      <AlertDialog
        open={goalPendingDelete !== null}
        onOpenChange={(open) => !open && setGoalPendingDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("goalDeleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("goalDeleteDescription", { name: goalPendingDelete?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={confirmDeleteGoal}
            >
              {t("goalDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AmountDialog
        open={spendDialogOpen}
        onOpenChange={setSpendDialogOpen}
        title={t("spend")}
        description={t("spendDialogDescription")}
        amountLabel={t("spendAmountLabel")}
        withReason
        reasonLabel={t("spendReasonLabel")}
        confirmLabel={t("requestSpend")}
        currency={active.currency}
        onConfirm={async (cents, reason) => {
          await createWithdrawalRequest.mutateAsync({
            accountId: active.id,
            input: { amount_cents: cents, reason: reason ?? "" },
          });
        }}
        isSubmitting={createWithdrawalRequest.isPending}
      />

      <CelebrationOverlay
        kind={celebration}
        onDone={handleCelebrationDone}
        creature={{
          species,
          style: creatureStyle,
          look: activeLook,
          from: celebrationFrom,
          to: celebrationTo ?? currentTier,
        }}
      />

      <Sheet open={lookSheetOpen} onOpenChange={setLookSheetOpen}>
        <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{t("changeLookTitle")}</SheetTitle>
            <SheetDescription>{t("changeLookDescription")}</SheetDescription>
          </SheetHeader>
          <div className="mt-4">
            {lookSheetOpen && creature && (
              <CreatureLookEditor
                // A fresh draft each time the sheet opens, or per child.
                key={active.id}
                species={species}
                tier={currentTier}
                style={creatureStyle}
                look={activeLook}
                owned={ownedFor(active.person_id)}
                childName={activePerson?.name ?? ""}
                saving={updateCreature.isPending}
                onCancel={() => setLookSheetOpen(false)}
                onSave={({ style, look }: { style: AvatarStyle; look: CreatureLook }) =>
                  updateCreature
                    .mutateAsync({ personId: creature.person_id, change: { style, look } })
                    .then(() => setLookSheetOpen(false))
                    .catch(() => toast.error(t("avatarStyleSaveFailed")))
                }
              />
            )}
          </div>
        </SheetContent>
      </Sheet>

      <StagesSheet
        open={stagesSheetOpen}
        onOpenChange={setStagesSheetOpen}
        species={species}
        avatarStyle={creatureStyle}
        look={activeLook}
        stage={stage}
        currency={active.currency}
        mood={mood}
      />
    </main>
  );
}
