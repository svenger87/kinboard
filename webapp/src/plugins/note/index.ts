import { PenLine } from "lucide-react";
import type { SurfacePlugin } from "../types";

/**
 * The handwritten note.
 *
 * The nav button opens a page with a big touch canvas: draw with a
 * finger or a stylus, in MS Paint's shape — a row of colours, three
 * brush sizes, an eraser, undo, clear, save. One note per family, kept
 * as strokes in the family's settings (lib/note.ts), so reopening the
 * page shows the same note ready to be added to. A note its family
 * pins also appears as a card on the home page and takes a turn in
 * the screensaver's photo rotation.
 *
 * It ships switched off (defaultEnabled: false): a note is an extra,
 * not part of the board's job, so a family turns it on under
 * Settings → Plugins. A family that already saved a choice — on or
 * off — keeps it; the default only speaks for families that never
 * touched the switch.
 */
export const notePlugin: SurfacePlugin = {
  id: "note",
  defaultEnabled: false,
  navItem: {
    href: "/note",
    icon: PenLine,
    labelKey: "note",
  },
  settingsItem: {
    href: "/settings/note",
    icon: PenLine,
    titleKey: "title",
    descriptionKey: "description",
  },
  isNavVisible: () => true,
  useOwnDataCount: () => ({ count: undefined, loading: false }),
  i18nNamespace: "note",
};
