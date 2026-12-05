"use client";

import { ConfirmDialog, type ConfirmDialogProps } from "@/components/confirm-dialog";

/**
 * A confirmation step in front of something that destroys data: the shared
 * ConfirmDialog with its confirm button in red.
 *
 * Every screen that had one of these was inlining the same twenty-odd lines of
 * AlertDialog, which is why the screens that lacked one never got it: adding
 * the guard cost more than leaving the button bare. The ones still missing it
 * were all in settings and secondary components — a school subject could be
 * removed by a single tap on a 12px icon, taking its timetable entries with
 * it, and a gift idea by one tap with no undo. Both are reachable by a child
 * on the wall tablet, which is how this came up.
 *
 * Deliberately not applied to the shopping list: that one deletes on a single
 * tap on purpose and backs it with an Undo toast, which is the right trade for
 * a list you work through in a supermarket aisle.
 */
export function ConfirmDestructive(props: Omit<ConfirmDialogProps, "destructive">) {
  return <ConfirmDialog {...props} destructive />;
}
