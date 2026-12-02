import { GameShell } from "@/plugins/games/shell";
import { WordsGame } from "@/plugins/games/words/WordsGame";
import "@/plugins/games/words/words.css";

export default function WordsPage() {
  return (
    <GameShell gameId="words">
      <WordsGame />
    </GameShell>
  );
}
