# Trivia question bank — source and licence

`bank.json` in this folder holds 4,494 multiple-choice questions from the
**Open Trivia Database**, <https://opentdb.com/>, © its contributors and
licensed under **CC BY-SA 4.0**
(<https://creativecommons.org/licenses/by-sa/4.0/>).

It is the one copy of the bank in the app: the Trivia game
(`src/plugins/games/trivia`) and the screensaver's trivia card
(`/api/trivia`) both read it.

## Changes from the source

- Only multiple-choice questions (one correct, three wrong answers) are kept.
- HTML entities in the questions and answers are decoded to plain text.
- Each question is packed as one row:
  `[category index, difficulty (0 easy, 1 medium, 2 hard), question,
  correct answer, wrong answer, wrong answer, wrong answer]`, with the
  category names listed once in `cats`.

The questions are in English only; the Open Trivia Database publishes no
translations.

## Licence

This adaptation is licensed under **CC BY-SA 4.0**, like its source. It is a
data file shipped alongside the AGPL-3.0 code, not part of it, and carries
its own licence. Attribution: Open Trivia Database contributors,
opentdb.com. Both places that show the questions credit the source.
