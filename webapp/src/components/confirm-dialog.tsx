"use client";

import type { MouseEvent, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

export interface ConfirmDialogProps {
  /**
   * The control that opens it, rendered via asChild.
   *
   * Omit it and drive `open`/`onOpenChange` instead. That is needed when the
   * trigger lives inside a dropdown menu (selecting an item closes the menu
   * and unmounts the trigger, which would take the dialog with it) or when
   * the thing being confirmed is chosen first and kept in state.
   */
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: string;
  /** Usually one sentence; a list of consequences may need more than text. */
  description: ReactNode;
  /** What the confirm button does, in words ("Delete", "Unlock", "Buy"). Defaults to the shared "Delete". */
  confirmLabel?: string;
  /** Defaults to the shared "Cancel". */
  cancelLabel?: string;
  /** Red confirm button, for an action that removes or overwrites something. */
  destructive?: boolean;
  onConfirm: () => void;
  /**
   * Keep the dialog open after confirming; the caller closes it through
   * `open`/`onOpenChange` once the action is done (or leaves it up when it
   * failed). Without it the dialog closes on the click, which is right for
   * nearly every case.
   */
  keepOpenOnConfirm?: boolean;
  /** The action is under way: both buttons are disabled and the confirm one spins. */
  pending?: boolean;
  /** The confirm button is not available yet (e.g. a typed name doesn't match). */
  confirmDisabled?: boolean;
  /** Anything the confirmation needs between the text and the buttons, such as a field to type into. */
  body?: ReactNode;
  confirmTestId?: string;
  contentTestId?: string;
}

/**
 * The one way the app asks "are you sure?".
 *
 * Radix's alertdialog underneath gives what a wall panel and a screen reader
 * both need: focus moves into the dialog and stays there, Cancel takes it on
 * open (so a stray Enter or a second tap where the trigger was does nothing
 * harmful), Escape and Cancel both back out, and the confirm button says what
 * it does instead of "OK".
 *
 * Every screen used to inline the same twenty-odd lines of AlertDialog, each
 * with its own small differences in colour and spinner. A new confirmation
 * goes through here; e2e/confirm-pattern.spec.ts holds that line.
 *
 * Not for deletes that are backed by an Undo toast (the shopping list, a
 * todo): those delete on one tap on purpose and offer the way back afterwards.
 */
export function ConfirmDialog({
  children,
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  destructive = false,
  onConfirm,
  keepOpenOnConfirm = false,
  pending = false,
  confirmDisabled = false,
  body,
  confirmTestId,
  contentTestId,
}: ConfirmDialogProps) {
  const t = useTranslations("common");
  const textOnly = typeof description === "string";
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {children ? <AlertDialogTrigger asChild>{children}</AlertDialogTrigger> : null}
      <AlertDialogContent data-testid={contentTestId}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {textOnly ? (
            <AlertDialogDescription>{description}</AlertDialogDescription>
          ) : (
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">{description}</div>
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {body}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel ?? t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className={cn(destructive && "bg-destructive text-destructive-foreground hover:bg-destructive/90")}
            disabled={pending || confirmDisabled}
            aria-busy={pending || undefined}
            data-testid={confirmTestId}
            onClick={(e: MouseEvent<HTMLButtonElement>) => {
              if (keepOpenOnConfirm) e.preventDefault();
              onConfirm();
            }}
          >
            {pending ? <Loader2 className="size-4 animate-spin mr-2" aria-hidden="true" /> : null}
            {confirmLabel ?? t("delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
