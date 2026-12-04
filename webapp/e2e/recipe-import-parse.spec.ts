import { test, expect } from "@playwright/test";
import {
  getImageUrl,
  parseDuration,
  parseIngredient,
  parseInstructions,
  saveImportedRecipe,
} from "../src/lib/recipe-import";

/**
 * The parsers behind "import a recipe from a link". They used to live inside
 * the route, where nothing could test them, and read several common shapes
 * wrong: "0,5 l Milch" became an ingredient called "0" with the note
 * "5 l Milch", "P0DT1H30M" was no time at all, "2.5 kg" started a new step,
 * a single ImageObject gave no picture, and a relative picture path was
 * stored as if it were one of our own uploads.
 */

type Ing = [input: string, name: string, quantity: number | null, unit: string | null, notes: string | null];

const INGREDIENTS: Ing[] = [
  // decimal commas and points
  ["0,5 l Milch", "Milch", 0.5, "L", null],
  ["1,5 EL Zucker", "Zucker", 1.5, "EL", null],
  ["1,5 kg Kartoffeln", "Kartoffeln", 1.5, "kg", null],
  ["1.5 kg Kartoffeln", "Kartoffeln", 1.5, "kg", null],
  // fractions
  ["½ TL Salz", "Salz", 0.5, "TL", null],
  ["1/2 TL Salz", "Salz", 0.5, "TL", null],
  ["1½ Tassen Mehl", "Mehl", 1.5, "Tasse", null],
  ["1 ½ Tassen Mehl", "Mehl", 1.5, "Tasse", null],
  ["¾ l Brühe", "Brühe", 0.75, "L", null],
  ["1 1/2 cups flour", "flour", 1.5, "Tasse", null],
  // ranges: the middle, as before
  ["2-3 Zwiebeln, gewürfelt", "Zwiebeln", 2.5, null, "gewürfelt"],
  ["2 - 3 EL Öl", "Öl", 2.5, "EL", null],
  ["2–3 EL Öl", "Öl", 2.5, "EL", null],
  // the plain cases that already worked
  ["200 g Mehl", "Mehl", 200, "g", null],
  ["500g Mehl", "Mehl", 500, "g", null],
  ["250 Gramm Butter", "Butter", 250, "g", null],
  ["1 KG Mehl", "Mehl", 1, "kg", null],
  ["2 EL Öl", "Öl", 2, "EL", null],
  ["1 TL Salz", "Salz", 1, "TL", null],
  ["1 Dose Tomaten", "Tomaten", 1, "Dose", null],
  ["2 Dosen Tomaten", "Tomaten", 2, "Dose", null],
  ["1 Prise Salz", "Salz", 1, "Prise", null],
  ["1 Becher Sahne", "Sahne", 1, "Becher", null],
  ["Salz", "Salz", null, null, null],
  ["Salz und Pfeffer", "Salz und Pfeffer", null, null, null],
  ["3 Eier (Größe M)", "Eier", 3, null, "Größe M"],
  ["2 Gurken", "Gurken", 2, null, null],
  ["4 Limetten", "Limetten", 4, null, null],
  ["ca. 200 ml Sahne", "Sahne", 200, "ml", "ca."],
  ["200 ml Sahne, geschlagen", "Sahne", 200, "ml", "geschlagen"],
  // English
  ["2 tbsp olive oil", "olive oil", 2, "EL", null],
  ["1 tsp salt", "salt", 1, "TL", null],
  ["2 cups sugar", "sugar", 2, "Tasse", null],
  ["1 can tomatoes", "tomatoes", 1, "Dose", null],
  ["3 eggs", "eggs", 3, null, null],
  // unit spellings are matched literally: "stk." is not "stk" + any character
  ["2 stk. Eier", "Eier", 2, "Stück", null],
  ["2 stkx Eier", "stkx Eier", 2, null, null],
  ["200 g\\ Mehl", "g\\ Mehl", 200, null, null],
  // French and Chinese stay as they were
  ["200 g de farine", "de farine", 200, "g", null],
  ["sel", "sel", null, null, null],
  ["盐 少许", "盐 少许", null, null, null],
];

test.describe("parseIngredient", () => {
  for (const [input, name, quantity, unit, notes] of INGREDIENTS) {
    test(`"${input}"`, () => {
      expect(parseIngredient(input)).toEqual({ name, quantity, unit, notes });
    });
  }
});

test.describe("parseDuration", () => {
  const CASES: [string | undefined, number | null][] = [
    ["PT30M", 30],
    ["PT1H30M", 90],
    ["pt20m", 20],
    ["PT90S", 2],
    ["P0DT1H30M", 90],
    ["P0DT0H20M", 20],
    ["P1D", 1440],
    ["P1DT2H", 1560],
    ["PT0M", 0],
    [undefined, null],
    ["", null],
    ["30 Minuten", null],
    ["P", null],
    ["PT", null],
  ];
  for (const [input, minutes] of CASES) {
    test(`${JSON.stringify(input)} → ${minutes}`, () => {
      expect(parseDuration(input)).toBe(minutes);
    });
  }
});

test.describe("parseInstructions — plain text", () => {
  test("a number with a decimal point is not a step", () => {
    expect(parseInstructions("Ofen auf 180 Grad vorheizen. 2.5 kg Kartoffeln schälen.").map((s) => s.text)).toEqual([
      "Ofen auf 180 Grad vorheizen. 2.5 kg Kartoffeln schälen.",
    ]);
  });

  test("an ordinal inside a sentence is not a step", () => {
    expect(parseInstructions("Dann die 1. Schicht legen und backen.").map((s) => s.text)).toEqual([
      "Dann die 1. Schicht legen und backen.",
    ]);
  });

  test("lines are steps, and their leading numbers go", () => {
    expect(parseInstructions("1. Wasser kochen\n2. Nudeln dazu\n\n3. Abgießen")).toEqual([
      { step: 1, text: "Wasser kochen" },
      { step: 2, text: "Nudeln dazu" },
      { step: 3, text: "Abgießen" },
    ]);
  });

  test("numbered steps run together in one paragraph still split", () => {
    expect(parseInstructions("1. Wasser kochen. 2. Nudeln 8 Min. garen. 3. Abgießen.").map((s) => s.text)).toEqual([
      "Wasser kochen.",
      "Nudeln 8 Min. garen.",
      "Abgießen.",
    ]);
  });
});

test.describe("parseInstructions — schema.org", () => {
  test("HowToSection steps are flattened in order", () => {
    expect(
      parseInstructions([
        { "@type": "HowToSection", name: "Teig", itemListElement: [{ "@type": "HowToStep", text: "Mehl sieben" }] },
        { "@type": "HowToStep", text: "Backen" },
        "Servieren",
      ]),
    ).toEqual([
      { step: 1, text: "Mehl sieben" },
      { step: 2, text: "Backen" },
      { step: 3, text: "Servieren" },
    ]);
  });
});

test.describe("getImageUrl", () => {
  const PAGE = "https://www.example.org/rezepte/kuchen.html";
  test("a plain string", () => {
    expect(getImageUrl("https://img.example.org/a.jpg", PAGE)).toBe("https://img.example.org/a.jpg");
  });
  test("an array of strings or of ImageObjects", () => {
    expect(getImageUrl(["https://img.example.org/a.jpg", "https://img.example.org/b.jpg"], PAGE)).toBe("https://img.example.org/a.jpg");
    expect(getImageUrl([{ "@type": "ImageObject", url: "https://img.example.org/a.jpg" }], PAGE)).toBe("https://img.example.org/a.jpg");
  });
  test("a single ImageObject", () => {
    expect(getImageUrl({ "@type": "ImageObject", url: "https://img.example.org/a.jpg" }, PAGE)).toBe("https://img.example.org/a.jpg");
    expect(getImageUrl({ "@type": "ImageObject", contentUrl: "https://img.example.org/c.jpg" }, PAGE)).toBe("https://img.example.org/c.jpg");
  });
  test("relative and protocol-relative paths resolve against the page", () => {
    expect(getImageUrl("/uploads/kuchen.jpg", PAGE)).toBe("https://www.example.org/uploads/kuchen.jpg");
    expect(getImageUrl("bilder/kuchen.jpg", PAGE)).toBe("https://www.example.org/rezepte/bilder/kuchen.jpg");
    expect(getImageUrl("//cdn.example.org/k.jpg", PAGE)).toBe("https://cdn.example.org/k.jpg");
  });
  test("nothing usable gives no picture", () => {
    for (const value of [undefined, null, "", [], {}, [{}], "javascript:alert(1)", "data:image/png;base64,AAAA"]) {
      expect(getImageUrl(value, PAGE), JSON.stringify(value)).toBeNull();
    }
  });
});

test.describe("saveImportedRecipe", () => {
  function deps(failIngredients: boolean) {
    const log: string[] = [];
    return {
      log,
      deps: {
        insertRecipe: async () => {
          log.push("insert recipe");
          return { id: "r1", title: "Kuchen" };
        },
        insertIngredients: async (recipeId: string, rows: unknown[]) => {
          log.push(`insert ${rows.length} ingredients for ${recipeId}`);
          if (failIngredients) throw new Error("ingredients failed");
        },
        discardRecipe: async (recipeId: string) => {
          log.push(`discard ${recipeId}`);
        },
      },
    };
  }

  test("both inserts succeed: the recipe comes back, nothing is discarded", async () => {
    const { deps: d, log } = deps(false);
    expect(await saveImportedRecipe([{ name: "Mehl" }], d)).toEqual({ id: "r1", title: "Kuchen" });
    expect(log).toEqual(["insert recipe", "insert 1 ingredients for r1"]);
  });

  test("the ingredient insert fails: the recipe is removed and the error still surfaces", async () => {
    const { deps: d, log } = deps(true);
    await expect(saveImportedRecipe([{ name: "Mehl" }], d)).rejects.toThrow("ingredients failed");
    expect(log).toEqual(["insert recipe", "insert 1 ingredients for r1", "discard r1"]);
  });

  test("removing the recipe failing too still reports the original error", async () => {
    const { deps: d } = deps(true);
    d.discardRecipe = async () => {
      throw new Error("discard failed");
    };
    await expect(saveImportedRecipe([{ name: "Mehl" }], d)).rejects.toThrow("ingredients failed");
  });

  test("no ingredients: no second insert", async () => {
    const { deps: d, log } = deps(true);
    await saveImportedRecipe([], d);
    expect(log).toEqual(["insert recipe"]);
  });
});
