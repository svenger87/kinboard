# Trivia question bank — source and licence

`bank.json` in this folder holds the English bank: 4,494 multiple-choice
questions from the **Open Trivia Database**, <https://opentdb.com/>,
© its contributors and licensed under **CC BY-SA 4.0**
(<https://creativecommons.org/licenses/by-sa/4.0/>).

Each bank lives in exactly one copy, here. The Trivia game
(`src/plugins/games/trivia`) and the screensaver's trivia card
(`/api/trivia`) both read the banks through the registry in `banks.ts`
in this folder, which serves the bank for the family's trivia language
(Settings -> Screensaver): an explicit choice wins, Automatic follows
the board's language, and a language with no bank gets the English
questions.

## Changes from the source

- Only multiple-choice questions (one correct, three wrong answers) are kept.
- HTML entities in the questions and answers are decoded to plain text.
- Each question is packed as one row:
  `[category index, difficulty (0 easy, 1 medium, 2 hard), question,
  correct answer, wrong answer, wrong answer, wrong answer]`, with the
  category names listed once in `cats`.

The questions are in English only; the Open Trivia Database publishes no
translations.

## The French bank

`bank.fr.json` in this folder holds 7,068 multiple-choice questions from
**OpenQuizzDB**, <https://www.openquizzdb.org>, © OpenQuizzDB and its
contributors, licensed under **CC BY-SA 4.0** as well. The questions are
the selection of 12 February 2022, kept in a copy of the site's downloads
at <https://github.com/Zeuh/OpenQuizzDB>; each quizz's category is the
one the site's listing gave it at the time. The screensaver card and
the game both read it, through the registry in `banks.ts`: it is the
bank a family gets when its trivia language is French, or when the
board's language is French and the choice is Automatic.

## Changes from the OpenQuizzDB source

- Only multiple-choice questions (one correct, three wrong answers) are kept.
- The anecdote and the Wikipedia link each question carries are dropped;
  the packed shape has no room for them.
- The "Pour adultes" category is left out: the board is a family screen,
  and its questions are adult-themed.
- The "Célébrités" category is left out as well: it is mostly gossip of
  its day about living people, which doesn't suit a family screen.
- Twelve single questions about sex, nudity, drugs or a crime are left
  out; the builder lists them by their text.
- Questions whose propositions are not four distinct answers, and
  repeats of a question already kept (quote marks aside), are dropped
  (60 in all).
- Whitespace in questions and answers is normalised (trimmed, runs
  collapsed); nothing else is edited.
- Each question is packed in the same row shape as the English bank,
  with the French category names in `cats`.

Regenerate it with `scripts/build-trivia-bank-fr.py`. The script pins
both of its sources, so a rerun reproduces the file byte for byte.

## Licence

This adaptation is licensed under **CC BY-SA 4.0**, like its source. It is a
data file shipped alongside the AGPL-3.0 code, not part of it, and carries
its own licence. Attribution: Open Trivia Database contributors,
opentdb.com. Both places that show the questions credit the source.

The French bank is an adaptation under the same licence, **CC BY-SA
4.0**, and carries its own licence the same way. Attribution:
OpenQuizzDB and its contributors, openquizzdb.org.
