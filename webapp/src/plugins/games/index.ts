import { Gamepad2 } from "lucide-react";
import type { SurfacePlugin } from "../types";

/**
 * The games shelf.
 *
 * The games are built into Kinboard itself: the nav button opens a
 * hub of games that ship with the app (jigsaw, minesweeper, sudoku,
 * a word game, trivia, solitaire) and run on the device — nothing is framed and
 * nothing is fetched from outside, so nobody is stranded on an
 * external page with no way back. (Until this plugin grew up, the
 * button framed a separate games site the family hosted; the games
 * moved in and the portal address setting went away.) The plugin
 * holds no data, so it is visible whenever it is enabled.
 *
 * It ships switched off (defaultEnabled: false): games are an extra,
 * not part of the board's job, so a family turns them on under
 * Settings → Plugins. A family that already saved a choice — on or
 * off — keeps it; the default only speaks for families that never
 * touched the switch.
 */
export const gamesPlugin: SurfacePlugin = {
  id: "games",
  defaultEnabled: false,
  navItem: {
    href: "/games",
    icon: Gamepad2,
    labelKey: "games",
  },
  settingsItem: {
    href: "/settings/games",
    icon: Gamepad2,
    titleKey: "title",
    descriptionKey: "description",
  },
  isNavVisible: () => true,
  useOwnDataCount: () => ({ count: undefined, loading: false }),
  i18nNamespace: "games",
};
