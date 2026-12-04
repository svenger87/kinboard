/**
 * Reading a schema.org Recipe from someone else's page into our rows.
 *
 * These lived inside app/api/recipes/import/route.ts, where nothing could
 * test them, and read several common shapes wrong: "0,5 l Milch" became an
 * ingredient called "0" (the note split happened at the decimal comma),
 * "P0DT1H30M" was no time at all, "2.5 kg" started a new step, a single
 * ImageObject gave no picture and a relative picture path was stored as-is.
 *
 * This is a different job from lib/recipe-instructions.ts, which reads back
 * what we stored (`{ step, text }` rows); here the input is schema.org
 * (HowToSection, HowToStep, a paragraph of text).
 */

// ── durations ───────────────────────────────────────────────────────────────

const ISO_DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

/** ISO 8601 duration ("PT30M", "PT1H30M", "P0DT1H30M", "P1D") to minutes. */
export function parseDuration(duration: string | undefined | null): number | null {
  if (!duration || typeof duration !== "string") return null;
  const value = duration.trim();
  const match = value.match(ISO_DURATION);
  // "P" and "PT" match the pattern with every part empty; they say nothing.
  if (!match || !/\d/.test(value)) return null;

  const days = parseInt(match[1] || "0", 10);
  const hours = parseInt(match[2] || "0", 10);
  const minutes = parseInt(match[3] || "0", 10);
  const seconds = parseFloat(match[4] || "0");

  return days * 24 * 60 + hours * 60 + minutes + Math.round(seconds / 60);
}

// ── image ───────────────────────────────────────────────────────────────────

function imageCandidate(image: unknown): string | null {
  if (typeof image === "string") return image;
  if (Array.isArray(image)) return image.length > 0 ? imageCandidate(image[0]) : null;
  if (image && typeof image === "object") {
    const record = image as Record<string, unknown>;
    for (const key of ["url", "contentUrl"]) {
      if (typeof record[key] === "string") return record[key] as string;
    }
  }
  return null;
}

/**
 * The recipe's picture as an absolute http(s) URL: a string, an array of
 * strings or ImageObjects, or a single ImageObject. A relative path is
 * resolved against the page it came from; stored as-is it would point at our
 * own server and be taken for one of our uploads.
 */
export function getImageUrl(image: unknown, pageUrl: string): string | null {
  const candidate = imageCandidate(image)?.trim();
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, pageUrl);
    return resolved.protocol === "https:" || resolved.protocol === "http:" ? resolved.toString() : null;
  } catch {
    return null;
  }
}

// ── instructions ────────────────────────────────────────────────────────────

/** Schema.org HowToStep/HowToSection, as far as we read them. */
interface HowToStep {
  "@type"?: string;
  text?: string;
  name?: string;
  description?: string;
  itemListElement?: HowToStep[];
}

/**
 * A step number: "1." or "1)" followed by a space, at the start of a line or
 * after the end of a sentence. Not any digit-and-dot — "2.5 kg" and "die
 * 1. Schicht" used to start a new step.
 */
const STEP_NUMBER = /(?:^|(?<=[.!?:])\s+)\d{1,2}[.)]\s+/;

function splitPlainText(text: string): string[] {
  return text
    .split(/(?:\r?\n)+/)
    .flatMap((line) => line.split(STEP_NUMBER))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** recipeInstructions in its various shapes, as numbered steps. */
export function parseInstructions(
  instructions: string | (string | HowToStep)[] | undefined | null,
): { step: number; text: string }[] {
  if (!instructions) return [];

  if (typeof instructions === "string") {
    return splitPlainText(instructions).map((text, i) => ({ step: i + 1, text }));
  }

  if (!Array.isArray(instructions)) return [];

  const result: { step: number; text: string }[] = [];
  let stepNumber = 1;

  const extractSteps = (items: (string | HowToStep)[]): void => {
    for (const item of items) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) result.push({ step: stepNumber++, text: trimmed });
      } else if (typeof item === "object" && item !== null) {
        if (item["@type"] === "HowToSection" && Array.isArray(item.itemListElement)) {
          extractSteps(item.itemListElement);
        } else if (item.text || item.name || item.description) {
          const text = (item.text || item.description || item.name || "").trim();
          if (text.length > 0) result.push({ step: stepNumber++, text });
        } else if (Array.isArray(item.itemListElement)) {
          // Some sites nest the steps without saying it's a section.
          extractSteps(item.itemListElement);
        }
      }
    }
  };

  extractSteps(instructions);
  return result;
}

// ── ingredients ─────────────────────────────────────────────────────────────

export interface ParsedIngredient {
  name: string;
  quantity: number | null;
  unit: string | null;
  notes: string | null;
}

const VULGAR_FRACTIONS: Record<string, number> = {
  "½": 1 / 2, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 1 / 4, "¾": 3 / 4,
  "⅕": 1 / 5, "⅖": 2 / 5, "⅗": 3 / 5, "⅘": 4 / 5, "⅙": 1 / 6, "⅚": 5 / 6,
  "⅛": 1 / 8, "⅜": 3 / 8, "⅝": 5 / 8, "⅞": 7 / 8,
};
const VULGAR = `[${Object.keys(VULGAR_FRACTIONS).join("")}]`;

/**
 * One amount: "1 1/2", "1½", "1 ½", "½", "1/2", "0,5", "1.5", "200".
 * Order matters — the mixed forms before the bare number.
 */
const AMOUNT = `(?:\\d+\\s+\\d+\\s*[/⁄]\\s*\\d+|\\d*\\s*${VULGAR}|\\d+\\s*[/⁄]\\s*\\d+|\\d+(?:[.,]\\d+)?)`;

function amountValue(text: string): number {
  const t = text.trim();
  const mixed = t.match(/^(\d+)\s+(\d+)\s*[/⁄]\s*(\d+)$/);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const vulgar = t.match(new RegExp(`^(\\d*)\\s*(${VULGAR})$`));
  if (vulgar) return Number(vulgar[1] || 0) + VULGAR_FRACTIONS[vulgar[2]];
  const fraction = t.match(/^(\d+)\s*[/⁄]\s*(\d+)$/);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return parseFloat(t.replace(",", "."));
}

/** Spellings → the labels the app uses. German first, English mapped across. */
const INGREDIENT_UNITS: Record<string, string> = {
  g: "g", gr: "g", "gr.": "g", gramm: "g", gram: "g", grams: "g",
  kg: "kg", kilo: "kg", kilogramm: "kg", kilogram: "kg",
  l: "L", liter: "L", litre: "L", liters: "L", litres: "L",
  ml: "ml", milliliter: "ml", millilitre: "ml",
  el: "EL", "esslöffel": "EL", tbsp: "EL", tablespoon: "EL", tablespoons: "EL",
  tl: "TL", "teelöffel": "TL", tsp: "TL", teaspoon: "TL", teaspoons: "TL",
  "stück": "Stück", stk: "Stück", "stk.": "Stück",
  packung: "Packung", pack: "Packung", pkg: "Packung", "pkg.": "Packung", "päckchen": "Packung",
  dose: "Dose", dosen: "Dose", can: "Dose", cans: "Dose",
  glas: "Glas", "gläser": "Glas",
  flasche: "Flasche", flaschen: "Flasche",
  bund: "Bund", "bündel": "Bund",
  scheibe: "Scheiben", scheiben: "Scheiben",
  prise: "Prise", prisen: "Prise", pinch: "Prise",
  becher: "Becher",
  tasse: "Tasse", tassen: "Tasse", cup: "Tasse", cups: "Tasse",
};

// Longest spellings first so "ml" is not read as "m" + "l", nor "kg" as "k".
const UNIT_WORDS = Object.keys(INGREDIENT_UNITS)
  .sort((a, b) => b.length - a.length)
  .map((u) => u.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"))
  .join("|");

/**
 * Amount (or range), then optionally a unit, then the name. The unit must end
 * at a space — "2 Gurken" is two Gurken, not 2 g of "urken".
 */
const LEADING_QUANTITY = new RegExp(
  `^(${AMOUNT})(?:\\s*[-–]\\s*(${AMOUNT}))?\\s*(?:(${UNIT_WORDS})(?=\\s))?\\s+`,
  "iu",
);

/** "ca. 200 ml" — kept as a note, the amount read as given. */
const APPROXIMATELY = /^(ca\.|circa|etwa|approx\.|about)\s+/i;

/**
 * An ingredient line to structured data.
 * - "200 g Mehl" → 200 g Mehl
 * - "0,5 l Milch" → 0.5 L Milch
 * - "½ TL Salz", "1/2 TL Salz" → 0.5 TL Salz
 * - "2-3 Zwiebeln, gewürfelt" → 2.5 Zwiebeln, note "gewürfelt" (a range reads as its middle)
 * - "Pfeffer" → just the name
 */
export function parseIngredient(text: string): ParsedIngredient {
  let cleaned = text.trim();
  const notes: string[] = [];

  const parenMatch = cleaned.match(/\(([^)]+)\)/);
  if (parenMatch) {
    notes.push(parenMatch[1].trim());
    cleaned = cleaned.replace(parenMatch[0], "").replace(/\s+/g, " ").trim();
  }

  const approx = cleaned.match(APPROXIMATELY);
  const afterApprox = approx ? cleaned.slice(approx[0].length) : cleaned;

  // Amount and unit first: the comma in "0,5 l" is a decimal comma, and the
  // note split below would otherwise cut the line there.
  let quantity: number | null = null;
  let unit: string | null = null;
  let rest = cleaned;
  const match = afterApprox.match(LEADING_QUANTITY);
  if (match) {
    const low = amountValue(match[1]);
    const high = match[2] ? amountValue(match[2]) : null;
    const value = high === null ? low : (low + high) / 2;
    if (Number.isFinite(value)) {
      quantity = value;
      unit = match[3] ? INGREDIENT_UNITS[match[3].toLowerCase()] ?? null : null;
      rest = afterApprox.slice(match[0].length).trim();
      if (approx) notes.unshift(approx[1]);
    }
  }

  // Notes after a comma, but never a comma between two digits.
  const comma = rest.search(/,(?!\d)/);
  if (comma > 0) {
    const tail = rest.substring(comma + 1).trim();
    if (tail.length > 0 && tail.length < 50) {
      notes.push(tail);
      rest = rest.substring(0, comma).trim();
    }
  }

  if (!rest) {
    // Only an amount ("1,5 kg"): keep the line as the name, as before.
    return { name: cleaned, quantity: null, unit: null, notes: notes.length ? notes.join(", ") : null };
  }

  return { name: rest, quantity, unit, notes: notes.length ? notes.join(", ") : null };
}

// ── saving ──────────────────────────────────────────────────────────────────

export interface SaveImportedRecipeDeps<R extends { id: string }, I> {
  insertRecipe: () => Promise<R>;
  insertIngredients: (recipeId: string, rows: I[]) => Promise<void>;
  /** Remove the recipe for good — not into the recycle bin. */
  discardRecipe: (recipeId: string) => Promise<void>;
}

/**
 * The recipe row, then its ingredients. They are two inserts; when the second
 * fails the recipe is removed again, so a failed import leaves nothing behind
 * and a retry doesn't make a duplicate. The original error is what surfaces.
 */
export async function saveImportedRecipe<R extends { id: string }, I>(
  ingredients: I[],
  deps: SaveImportedRecipeDeps<R, I>,
): Promise<R> {
  const recipe = await deps.insertRecipe();
  if (ingredients.length === 0) return recipe;
  try {
    await deps.insertIngredients(recipe.id, ingredients);
  } catch (error) {
    try {
      await deps.discardRecipe(recipe.id);
    } catch (discardError) {
      console.error("Could not remove the half-imported recipe:", discardError);
    }
    throw error;
  }
  return recipe;
}
