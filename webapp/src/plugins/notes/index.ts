import { StickyNote } from "lucide-react";
import type { SurfacePlugin } from "../types";

/**
 * The family's notes — typed and handwritten in one place.
 *
 * The nav button opens the Notes page: a list of the family's notes,
 * each either written (typed text, as the board's Notes page has always
 * held them) or drawn (handwriting on a big touch canvas, kept as
 * strokes on the note's own record — lib/note.ts). Both kinds share the
 * list, the pin and the places a pinned note shows up: beside the clock
 * on Home, in the screensaver's turn, and in the Notes widget.
 *
 * This plugin is what the core Notes page became: notes are part of
 * the board's job, not an extra, so it ships switched ON — no opt-in
 * default stands in its way — and a family that has never touched the
 * switch keeps the Notes page it has always had. A family's saved
 * choice always wins over the default, in both directions.
 */
export const notesPlugin: SurfacePlugin = {
  id: "notes",
  navItem: {
    href: "/notes",
    icon: StickyNote,
    labelKey: "notes",
  },
  settingsItem: {
    href: "/settings/notes",
    icon: StickyNote,
    titleKey: "title",
    descriptionKey: "description",
  },
  isNavVisible: () => true,
  useOwnDataCount: () => ({ count: undefined, loading: false }),
  i18nNamespace: "notes",
};
