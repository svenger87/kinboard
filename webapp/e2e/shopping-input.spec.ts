import { test, expect } from "@playwright/test";
import { parseShoppingInput } from "../src/lib/shopping-input";

/**
 * What a person types into the shopping list, as the row it becomes.
 *
 * "Rote Bohnen" used to be saved as "Rote" with the note "Bohnen": the note
 * keywords were matched inside words ("ohne" in "Bohnen", "reif" in
 * "Streifen"). "2 Gurken" and "4 Limetten" lost their quantity because the
 * check for a unit after the number took any word starting with g or l for
 * one. "500 gramm" and "1 KG" kept their spelling instead of the page's
 * unit labels.
 */

type Row = [input: string, name: string, quantity: number | null, unit: string | null, notes: string | null];

const CASES: Row[] = [
  // words that only contain a note keyword
  ["Rote Bohnen", "Rote Bohnen", null, null, null],
  ["Kidney Bohnen", "Kidney Bohnen", null, null, null],
  ["Speck Streifen", "Speck Streifen", null, null, null],
  ["Paprika Streifen", "Paprika Streifen", null, null, null],
  ["Schokolade Vollmilch", "Schokolade Vollmilch", null, null, null],
  // real note keywords still become notes
  ["3 Äpfel bio", "Äpfel", 3, "Stück", "bio"],
  ["Bananen reif", "Bananen", null, null, "reif"],
  ["Tomaten reife", "Tomaten", null, null, "reife"],
  ["Hähnchen tiefgekühlt", "Hähnchen", null, null, "tiefgekühlt"],
  ["Petersilie frisch gehackt", "Petersilie", null, null, "frisch gehackt"],
  ["reife Bananen", "reife Bananen", null, null, null],
  ["Milch (laktosefrei)", "Milch", null, null, "laktosefrei"],
  // "ohne …" / "mit …" is a note, not part of the name
  ["Milch ohne Laktose", "Milch", null, null, "ohne Laktose"],
  ["Joghurt ohne Zucker", "Joghurt", null, null, "ohne Zucker"],
  ["Brot mit Körnern", "Brot", null, null, "mit Körnern"],
  // a bare count before a word that starts like a unit
  ["2 Gurken", "Gurken", 2, "Stück", null],
  ["4 Limetten", "Limetten", 4, "Stück", null],
  ["3 Eier", "Eier", 3, "Stück", null],
  ["2 Teebeutel", "Teebeutel", 2, "Stück", null],
  ["6 Mangos", "Mangos", 6, "Stück", null],
  // units, as the page labels them
  ["2 kg Bananen", "Bananen", 2, "kg", null],
  ["2kg Kartoffeln", "Kartoffeln", 2, "kg", null],
  ["1 KG Kartoffeln", "Kartoffeln", 1, "kg", null],
  ["500 gramm Hack", "Hack", 500, "g", null],
  ["500g Mehl", "Mehl", 500, "g", null],
  ["Milch 1L", "Milch", 1, "L", null],
  ["1,5 l Milch", "Milch", 1.5, "L", null],
  ["1.5 kg Mehl", "Mehl", 1.5, "kg", null],
  ["200 ml Sahne", "Sahne", 200, "ml", null],
  ["2 EL Öl", "Öl", 2, "EL", null],
  ["1 tl Zimt", "Zimt", 1, "TL", null],
  ["1 Dose Tomaten", "Tomaten", 1, "Dose", null],
  ["2 Pack Nudeln", "Nudeln", 2, "Packung", null],
  ["Salz", "Salz", null, null, null],
  // French and Chinese input stays as it was
  ["2 kg pommes", "pommes", 2, "kg", null],
  ["lait", "lait", null, null, null],
  ["牛奶", "牛奶", null, null, null],
  ["2 苹果", "苹果", 2, "Stück", null],
];

for (const [input, name, quantity, unit, notes] of CASES) {
  test(`"${input}"`, () => {
    expect(parseShoppingInput(input)).toEqual({ name, quantity, unit, notes });
  });
}
