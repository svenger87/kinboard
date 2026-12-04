/**
 * The notification processor's send loop, one group (family + type, or one
 * addressee) at a time.
 *
 * Each group is marked processed right before its push, by itself, not with
 * the rest of the run afterwards. The old loop wrote one update after the
 * last group, had no try/catch around a group and never looked at that
 * update's error, so anything failing mid-run left every group already
 * pushed in that run unprocessed — and the next tick, 30 seconds later,
 * pushed them all again, every tick, until the cause cleared.
 *
 * At most once, deliberately. A group is marked before it is pushed, so a
 * crash between the two loses that one push; it can never repeat it. Marking
 * after the push would be at least once: the same crash, or a mark that keeps
 * failing, would send the group again every 30 seconds, which is the thing
 * this must make impossible. A lost push is the smaller harm — the item is
 * still on every screen, and a push that fails per device was never retried
 * anyway.
 *
 * The mark only takes rows nobody has taken yet (`claim` returns the ids it
 * actually changed), so two runs that overlap send each row once.
 */

export interface GroupStore {
  /**
   * Mark these rows processed where they are not yet, and return the ids
   * that changed. Throws when the update fails: an unrecorded group is not
   * pushed.
   */
  claim(ids: string[]): Promise<string[]>;
}

export interface GroupOutcome { sent: number; failed: number }
export interface DeliveryTotals {
  /** Rows marked processed in this run (sent, or retired with nobody to tell). */
  processed: number;
  sent: number;
  failed: number;
  /** Groups that threw. Before their mark they wait for the next tick; after it they are not retried. */
  errors: number;
}

export const NOTHING_SENT: GroupOutcome = Object.freeze({ sent: 0, failed: 0 });

/**
 * Run `handle` for every group. `handle` calls `claim()` right before it
 * pushes and pushes only the rows it gets back; a handler that returns
 * without claiming had nobody to tell, and its rows are retired here. One
 * group throwing is logged (family and type, never content) and does not
 * touch the others.
 */
export async function deliverGroups<R extends { id: string; family_id: string; notification_type: string }>(
  groups: Iterable<R[]>,
  handle: (group: R[], claim: () => Promise<R[]>) => Promise<GroupOutcome>,
  store: GroupStore,
  log: (...args: unknown[]) => void = console.error,
): Promise<DeliveryTotals> {
  const totals: DeliveryTotals = { processed: 0, sent: 0, failed: 0, errors: 0 };

  for (const group of groups) {
    if (group.length === 0) continue;
    let claimed: R[] | null = null;
    const claim = async (): Promise<R[]> => {
      if (claimed) return claimed;
      const won = new Set(await store.claim(group.map((r) => r.id)));
      claimed = group.filter((r) => won.has(r.id));
      return claimed;
    };

    try {
      const outcome = await handle(group, claim);
      if (!claimed) await claim();
      totals.sent += outcome.sent;
      totals.failed += outcome.failed;
    } catch (err) {
      totals.errors++;
      log(
        `[process-notifications] Group for family ${group[0].family_id} (${group[0].notification_type}) failed` +
          (claimed ? " after it was marked processed; not retried:" : "; left for the next tick:"),
        err instanceof Error ? err.message : String(err),
      );
    }
    totals.processed += (claimed as R[] | null)?.length ?? 0;
  }

  return totals;
}
