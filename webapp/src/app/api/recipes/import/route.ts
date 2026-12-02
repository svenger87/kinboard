import { NextRequest, NextResponse } from "next/server";
import { validateExternalUrl } from "@/lib/validate-external-url";
import { safeFetch, isBlockedAddressError } from "@/lib/safe-fetch";
import { extractRecipeFromHtml, parseRecipeYield, type SchemaOrgRecipe } from "@/lib/recipe-json-ld";
import { browserCompatibleUserAgent } from "@/lib/user-agent";
import { requireSession } from "@/lib/require-session";

// Parsed recipe result
interface ParsedRecipe {
  title: string;
  description: string | null;
  source_url: string;
  source_domain: string;
  image_url: string | null;
  servings: number;
  prep_time_minutes: number | null;
  cook_time_minutes: number | null;
  total_time_minutes: number | null;
  difficulty: "einfach" | "mittel" | "schwer" | null;
  instructions: { step: number; text: string }[];
  ingredients: {
    name: string;
    quantity: number | null;
    unit: string | null;
    notes: string | null;
    category: string | null;
    sort_order: number;
  }[];
}

// Parse ISO 8601 duration (e.g., "PT30M", "PT1H30M") to minutes
function parseDuration(duration: string | undefined): number | null {
  if (!duration) return null;

  const match = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/i);
  if (!match) return null;

  const hours = parseInt(match[1] || "0", 10);
  const minutes = parseInt(match[2] || "0", 10);
  const seconds = parseInt(match[3] || "0", 10);

  return hours * 60 + minutes + Math.round(seconds / 60);
}

// Get image URL from various formats
function getImageUrl(
  image: string | string[] | { url: string }[] | undefined
): string | null {
  if (!image) return null;
  if (typeof image === "string") return image;
  if (Array.isArray(image)) {
    const first = image[0];
    if (typeof first === "string") return first;
    if (typeof first === "object" && first.url) return first.url;
  }
  return null;
}

// Schema.org HowToStep/HowToSection types
interface HowToStep {
  "@type"?: string;
  text?: string;
  name?: string;
  description?: string;
  itemListElement?: HowToStep[];
}

// Parse instructions from various formats including HowToSection/HowToStep
function parseInstructions(
  instructions:
    | string
    | string[]
    | HowToStep[]
    | undefined
): { step: number; text: string }[] {
  if (!instructions) return [];

  if (typeof instructions === "string") {
    // Split by newlines or numbered steps
    const steps = instructions
      .split(/(?:\r?\n)+|(?:\d+\.\s*)/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return steps.map((text, i) => ({ step: i + 1, text }));
  }

  if (Array.isArray(instructions)) {
    const result: { step: number; text: string }[] = [];
    let stepNumber = 1;

    // Recursive function to extract steps from nested structures
    const extractSteps = (items: (string | HowToStep)[]): void => {
      for (const item of items) {
        if (typeof item === "string") {
          const trimmed = item.trim();
          if (trimmed.length > 0) {
            result.push({ step: stepNumber++, text: trimmed });
          }
        } else if (typeof item === "object" && item !== null) {
          // Handle HowToSection with nested itemListElement
          if (item["@type"] === "HowToSection" && Array.isArray(item.itemListElement)) {
            extractSteps(item.itemListElement);
          }
          // Handle HowToStep or generic objects with text/name/description
          else if (item.text || item.name || item.description) {
            const text = (item.text || item.description || item.name || "").trim();
            if (text.length > 0) {
              result.push({ step: stepNumber++, text });
            }
          }
          // Handle itemListElement at the top level (some sites nest steps this way)
          else if (Array.isArray(item.itemListElement)) {
            extractSteps(item.itemListElement);
          }
        }
      }
    };

    extractSteps(instructions);
    return result;
  }

  return [];
}

// Parse ingredient string to structured data
// Examples:
// - "200 g Mehl" -> { quantity: 200, unit: "g", name: "Mehl" }
// - "1 TL Salz" -> { quantity: 1, unit: "TL", name: "Salz" }
// - "Pfeffer" -> { quantity: null, unit: null, name: "Pfeffer" }
// - "2-3 Zwiebeln, gewürfelt" -> { quantity: 2.5, unit: null, name: "Zwiebeln", notes: "gewürfelt" }
function parseIngredient(text: string): {
  name: string;
  quantity: number | null;
  unit: string | null;
  notes: string | null;
} {
  let cleaned = text.trim();
  let notes: string | null = null;

  // Extract notes in parentheses
  const parenMatch = cleaned.match(/\(([^)]+)\)/);
  if (parenMatch) {
    notes = parenMatch[1].trim();
    cleaned = cleaned.replace(parenMatch[0], "").trim();
  }

  // Extract notes after comma
  const commaIndex = cleaned.indexOf(",");
  if (commaIndex > 0) {
    const potentialNotes = cleaned.substring(commaIndex + 1).trim();
    if (potentialNotes.length > 0 && potentialNotes.length < 50) {
      notes = notes ? `${notes}, ${potentialNotes}` : potentialNotes;
      cleaned = cleaned.substring(0, commaIndex).trim();
    }
  }

  // Common unit patterns (German)
  const unitPatterns = [
    // Weight
    { regex: /^(\d+(?:[.,]\d+)?)\s*(kg|g|gramm)\s+/i, unit: (m: string) => (m.toLowerCase() === "kg" ? "kg" : "g") },
    // Volume
    { regex: /^(\d+(?:[.,]\d+)?)\s*(l|liter|ml|milliliter)\s+/i, unit: (m: string) => (m.toLowerCase().startsWith("l") ? "L" : "ml") },
    // Spoons
    { regex: /^(\d+(?:[.,]\d+)?)\s*(el|esslöffel)\s+/i, unit: () => "EL" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(tl|teelöffel)\s+/i, unit: () => "TL" },
    // Pieces
    { regex: /^(\d+(?:[.,]\d+)?)\s*(stück|stk\.?)\s+/i, unit: () => "Stück" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(packung|pack|pkg\.?|päckchen)\s+/i, unit: () => "Packung" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(dose|dosen)\s+/i, unit: () => "Dose" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(glas|gläser)\s+/i, unit: () => "Glas" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(flasche|flaschen)\s+/i, unit: () => "Flasche" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(bund|bündel)\s+/i, unit: () => "Bund" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(scheibe|scheiben)\s+/i, unit: () => "Scheiben" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(prise|prisen)\s+/i, unit: () => "Prise" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(becher)\s+/i, unit: () => "Becher" },
    { regex: /^(\d+(?:[.,]\d+)?)\s*(tasse|tassen)\s+/i, unit: () => "Tasse" },
    // Range (e.g., "2-3")
    { regex: /^(\d+)\s*[-–]\s*(\d+)\s+/i, unit: () => null },
    // Just number
    { regex: /^(\d+(?:[.,]\d+)?)\s+/i, unit: () => null },
  ];

  for (const pattern of unitPatterns) {
    const match = cleaned.match(pattern.regex);
    if (match) {
      let quantity: number;
      if (match[2] && /^\d+$/.test(match[2])) {
        // Range: average of the two numbers
        quantity = (parseFloat(match[1]) + parseFloat(match[2])) / 2;
      } else {
        quantity = parseFloat(match[1].replace(",", "."));
      }
      const unit = match[2] && !/^\d+$/.test(match[2]) ? pattern.unit(match[2]) : null;
      const name = cleaned.replace(match[0], "").trim();

      return {
        name: name || cleaned,
        quantity,
        unit,
        notes,
      };
    }
  }

  // No quantity/unit found
  return {
    name: cleaned,
    quantity: null,
    unit: null,
    notes,
  };
}

// Estimate difficulty based on various factors
function estimateDifficulty(
  recipe: SchemaOrgRecipe
): "einfach" | "mittel" | "schwer" | null {
  const totalMinutes = parseDuration(recipe.totalTime);
  const ingredientCount = recipe.recipeIngredient?.length || 0;
  const instructionCount = Array.isArray(recipe.recipeInstructions)
    ? recipe.recipeInstructions.length
    : 1;

  // Simple heuristics
  if (totalMinutes && totalMinutes <= 30 && ingredientCount <= 6) return "einfach";
  if (totalMinutes && totalMinutes > 90) return "schwer";
  if (ingredientCount > 15 || instructionCount > 10) return "schwer";
  if (ingredientCount > 10 || instructionCount > 6) return "mittel";

  return "mittel";
}

// Get domain from URL
function getDomain(url: string): string {
  try {
    const urlObj = new URL(url);
    return urlObj.hostname.replace("www.", "");
  } catch {
    return "unknown";
  }
}

/**
 * How much of a page we will read. Recipe pages are tens to hundreds of
 * kilobytes; anything past this is not a recipe.
 */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

/**
 * Read a response body up to `limit`, then stop.
 *
 * Deliberately not `response.text()` followed by a length check: that
 * buffers the whole document before deciding, so an enormous page is
 * already in memory by the time it would be rejected.
 */
async function readCapped(response: Response, limit: number): Promise<string> {
  if (!response.body) return response.text();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      // stream: true so a multi-byte character split across chunks isn't
      // mangled into a replacement character.
      text += decoder.decode(value, { stream: true });
      if (bytes >= limit) break;
    }
    text += decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text;
}

export async function POST(request: NextRequest) {
  // A signed-in device only. This route fetches whatever URL it is given, so
  // without a session it would fetch on behalf of anyone who can reach the
  // server (e2e/api-route-auth.spec.ts holds every such route to this).
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  try {
    const body = await request.json();
    const { url } = body;

    if (!url || typeof url !== "string") {
      return NextResponse.json(
        { error: "URL is required" },
        { status: 400 }
      );
    }

    // Shape check first, so a typo gets a clear 400 rather than a
    // network error. The real SSRF work happens in safeFetch below.
    const validated = validateExternalUrl(url);
    if (!validated.ok) {
      return NextResponse.json(
        { error: "Invalid URL format", reason: validated.reason },
        { status: 400 }
      );
    }
    const parsedUrl = validated.url;

    // safeFetch, not fetch. validate-external-url documents in its own
    // header what it does NOT cover — DNS rebinding and redirects — and
    // this route pastes in a URL from the user and fetches it
    // immediately, which makes both reachable. `fetch` defaults to
    // redirect: "follow", so a public host answering
    // `302 Location: http://10.0.0.1/admin` was fetched with no
    // re-check at all, and a hostname whose A record points at
    // 169.254.169.254 passed the check outright.
    //
    // Every other route that fetches a user-supplied URL already moved
    // to safeFetch; this one was missed.
    let response: Response;
    try {
      response = await safeFetch(parsedUrl.toString(), {
        headers: {
          "User-Agent": browserCompatibleUserAgent("recipe import"),
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      // Also a refusal at connection time, which arrives wrapped.
      if (isBlockedAddressError(err)) {
        return NextResponse.json(
          { error: "That address is not reachable on the public internet." },
          { status: 400 }
        );
      }
      throw err;
    }

    if (!response.ok) {
      return NextResponse.json(
        { error: `Failed to fetch URL: ${response.status}` },
        { status: 400 }
      );
    }

    // Read with a cap rather than response.text(). The timeout bounds
    // how long a page may take, not how large it may be — a hostile or
    // merely enormous page was buffered whole before anything looked at
    // it, which is an OOM for the entire household. Same reasoning as
    // readCapped in api/news/discover.
    const html = await readCapped(response, MAX_PAGE_BYTES);

    // Extract recipe from JSON-LD
    const schemaRecipe = extractRecipeFromHtml(html);

    if (!schemaRecipe) {
      return NextResponse.json(
        { error: "No recipe found on this page. The site may not support structured recipe data." },
        { status: 404 }
      );
    }

    // Parse the recipe
    const parsedRecipe: ParsedRecipe = {
      title: schemaRecipe.name || "Unbenanntes Rezept",
      description: schemaRecipe.description || null,
      source_url: url,
      source_domain: getDomain(url),
      image_url: getImageUrl(schemaRecipe.image),
      servings: parseRecipeYield(schemaRecipe.recipeYield),
      prep_time_minutes: parseDuration(schemaRecipe.prepTime),
      cook_time_minutes: parseDuration(schemaRecipe.cookTime),
      total_time_minutes: parseDuration(schemaRecipe.totalTime),
      difficulty: estimateDifficulty(schemaRecipe),
      instructions: parseInstructions(schemaRecipe.recipeInstructions),
      ingredients: (schemaRecipe.recipeIngredient || []).map((ing, index) => ({
        ...parseIngredient(ing),
        category: null, // Could be enhanced with category detection
        sort_order: index,
      })),
    };

    // Calculate total time if not provided
    if (!parsedRecipe.total_time_minutes && (parsedRecipe.prep_time_minutes || parsedRecipe.cook_time_minutes)) {
      parsedRecipe.total_time_minutes =
        (parsedRecipe.prep_time_minutes || 0) + (parsedRecipe.cook_time_minutes || 0);
    }

    return NextResponse.json(parsedRecipe);
  } catch (error) {
    console.error("Error importing recipe:", error);
    if (isBlockedAddressError(error)) {
      return NextResponse.json(
        { error: "That address is not reachable on the public internet." },
        { status: 400 }
      );
    }
    // The cause stays in the server log; the reply says only that it failed.
    return NextResponse.json({ error: "Failed to import recipe" }, { status: 500 });
  }
}
