"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Bomb, Brain, Hash, Puzzle, Spade, Type } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import type { GameId } from "./catalog";
import "./games.css";

const GAME_ICONS: Record<GameId, LucideIcon> = {
  jigsaw: Puzzle,
  minesweeper: Bomb,
  sudoku: Hash,
  words: Type,
  trivia: Brain,
  solitaire: Spade,
};

/**
 * The chrome every game page wears: the app's own page header, with a
 * back button to the hub (the board's nav stays on screen too, so nobody
 * is stranded mid-game) and the game's name, translated like the rest of
 * the plugin. The same header, inset and back button as every other page.
 */
export function GameShell({ gameId, children }: { gameId: GameId; children: ReactNode }) {
  const t = useTranslations("games");
  const Icon = GAME_ICONS[gameId];

  return (
    <main id="main-content" className="min-h-page p-4 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 mx-auto max-w-5xl space-y-4">
        <PageHeader
          icon={Icon}
          title={t(`${gameId}.name`)}
          backHref="/games"
          backLabel={t("backToGames")}
        />
        {children}
      </div>
    </main>
  );
}
