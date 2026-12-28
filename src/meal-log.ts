// Meal photo logging: estimate a meal from a photo or words, then log it once the user approves.
import { randomUUID } from "node:crypto";
import type { Attachment } from "model-backends";
import {
  askChecked,
  CONSTRAINT_TEXT,
  num,
  obj,
  SAFETY,
  str,
  type Asker,
  type Check,
  type Progress,
  progressOf,
} from "./agents.ts";
import { errorMessage, isImageUnavailableError, parseImage } from "./dining.ts";
import { isInvalidImageError } from "./app.ts";
import { checkMeals, plannedDietStyle } from "./nutrition.ts";
import { calendarDateProblem, isCalendarDate, Reader, ValidationError } from "./profile.ts";
import type { Store } from "./store.ts";
import type {
  LoggedMeal,
  Meal,
  MealEstimate,
  MealItem,
  MealSource,
  Nutrition,
  Profile,
  ReplacedMeal,
} from "./types.ts";

export const MAX_MEAL_DESCRIPTION_CHARS = 2000;
const CONFIDENCE = ["low", "medium", "high"] as const;
/** Calories in one standard drink's 14 g of alcohol. */
const KCAL_PER_DRINK = 98;

/** Raised when no model can read the photo, so the user should describe the meal in words. */
export class MealTextRequiredError extends Error {
  readonly status = 422;

  constructor() {
    super(
      "No model that can read photos is available (CLI backends can't). Describe the meal in words instead.",
    );
    this.name = "MealTextRequiredError";
  }
}

/** Raised when the model reads the photo itself as corrupt or invalid. */
export class InvalidMealPhotoError extends Error {
  readonly status = 400;

  constructor() {
    super(
      "The meal photo could not be read. It may be corrupt, too large or an unsupported type. " +
        "Try another photo, or describe the meal.",
    );
    this.name = "InvalidMealPhotoError";
  }
}

/** Raised when the model sees no food in the photo or description. */
export class MealNotFoundError extends Error {
  readonly status = 422;

  constructor() {
    super("The model couldn't find a meal in that. Try a clearer photo, or describe the meal.");
    this.name = "MealNotFoundError";
  }
}

export interface MealEstimateRequest {
  date: string;
  photo: Attachment | null;
  description: string;
  replaces: ReplacedMeal | null;
}

/** Reads `{ slot, title }`, the planned meal a logged one was eaten instead of, or null. */
export function parseReplaces(raw: unknown, problems: string[]): ReplacedMeal | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push("replaces must be the planned meal's { slot, title }, or null for an extra meal");
    return null;
  }
  const r = new Reader(raw as Record<string, unknown>);
  const slot = r.text("slot", 60);
  const title = r.text("title", 200);
  problems.push(...r.problems);
  if (!slot && !title) {
    problems.push("replaces needs the planned meal's slot or title");
    return null;
  }
  return { slot, title };
}

/** A logging date: "YYYY-MM-DD", today when missing, never after today. */
export function parseLogDate(raw: unknown, today: string, problems: string[]): string {
  const date = typeof raw === "string" && raw.trim() ? raw.trim() : today;
  if (!isCalendarDate(date)) problems.push(calendarDateProblem("date"));
  else if (date > today) problems.push("date can't be in the future");
  return date;
}

/** Validates a request to estimate a meal from a photo, a description or both. */
export function parseMealEstimateRequest(input: unknown, today: string): MealEstimateRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Meal estimate request must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const r = new Reader(raw);
  const date = parseLogDate(raw.date, today, r.problems);
  const description = r.text("description", MAX_MEAL_DESCRIPTION_CHARS);
  const photo = parseImage(
    raw.photo,
    "Meal photo",
    "meal-photo",
    "Try another photo, or describe the meal.",
    r.problems,
  );
  const replaces = parseReplaces(raw.replaces, r.problems);
  if (!photo && !description && !r.problems.length) {
    r.problems.push("Take a photo of the meal or describe it");
  }
  if (r.problems.length) throw new ValidationError(r.problems);
  return { date, photo, description, replaces };
}

export const MEAL_ESTIMATE_INSTRUCTIONS = `You are a registered-dietitian-level nutrition estimator. The user ate a meal and wants its calories and nutrients logged.
${SAFETY}
When a photo is attached, identify every food and drink in it and judge each portion from the plate, bowl, packaging or hand for scale. Use the user's description for anything the photo can't show, such as hidden oil, sauces or what's inside a wrap; when the description and the photo disagree, trust the description.
Estimate realistically, not optimistically: restaurant and takeaway portions are usually large and cooked with more oil and sugar than home cooking.
Make calories agree with the macros (about 4 kcal per g of protein and carbs, 9 per g of fat, about 98 per standard alcoholic drink) and with the items' calories.
If you can see no food or drink at all, return an empty items list.
Reply with one JSON object only, no prose, in this shape:
{"title": string, "items": [{"name": string, "portion": string, "calories": number}], "calories": number, "proteinG": number, "carbsG": number, "fatG": number, "fiberG": number, "sugarG": number, "sodiumMg": number, "alcoholDrinks": number, "confidence": "low" | "medium" | "high", "notes": string}
"title" is a short name for the meal, such as "Chicken burrito bowl". "portion" is an amount, such as "150 g" or "1 cup". "notes" says in one or two sentences what drove the estimate and what is uncertain.`;

/** The prompt that asks the model to estimate one eaten meal. */
export function mealEstimatePrompt(profile: Profile, req: MealEstimateRequest): string {
  return JSON.stringify(
    {
      task: req.photo
        ? "Estimate the calories and nutrients of the meal in the attached photo."
        : "Estimate the calories and nutrients of the meal described below.",
      ...(req.description ? { userDescription: req.description } : {}),
      // So the model names foods the user must avoid plainly enough for the app to flag them.
      userRules: {
        dietStyle: plannedDietStyle(profile),
        constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
        allergies: profile.allergies,
      },
    },
    null,
    2,
  );
}

/** What the model's answer gives; the request and the model's name complete a MealEstimate. */
type EstimateValue = Omit<MealEstimate, "date" | "replaces" | "source" | "model">;

/** The most of each number one logged meal may have, and what it's called. */
const LOG_LIMITS: Record<keyof Nutrition, { label: string; max: number; unit: string }> = {
  calories: { label: "calories", max: 10_000, unit: "kcal" },
  proteinG: { label: "protein", max: 1000, unit: "g" },
  carbsG: { label: "carbs", max: 2000, unit: "g" },
  fatG: { label: "fat", max: 1000, unit: "g" },
  fiberG: { label: "fiber", max: 500, unit: "g" },
  sugarG: { label: "sugar", max: 2000, unit: "g" },
  sodiumMg: { label: "sodium", max: 50_000, unit: "mg" },
  alcoholDrinks: { label: "alcoholic drinks", max: 20, unit: "standard drinks" },
};

const amount = (v: unknown) => Math.max(0, Math.round(num(v)));

/**
 * What's wrong with an estimate's numbers: `warning` for the person, `fix` for the model.
 * `allItemsCounted` is false when a food came without calories, so their sum may be short.
 */
function numberProblems(
  meal: Nutrition,
  itemCalories: number,
  allItemsCounted: boolean,
): { warning: string; fix: string }[] {
  const { calories } = meal;
  const tolerance = Math.max(60, calories * 0.25);
  const found: { warning: string; fix: string }[] = [];
  const energy =
    meal.proteinG * 4 + meal.carbsG * 4 + meal.fatG * 9 + meal.alcoholDrinks * KCAL_PER_DRINK;
  if (Math.abs(calories - energy) > tolerance) {
    found.push({
      warning: `The calories (${calories}) don't add up with the macros (${Math.round(energy)} kcal from 4/4/9 kcal per g).`,
      fix: "Fix the calories or the macros.",
    });
  }
  const itemsOff = itemCalories - calories;
  if (itemsOff > tolerance || (allItemsCounted && -itemsOff > tolerance)) {
    found.push({
      warning: `The calories (${calories}) are far from what the foods add up to (${itemCalories} kcal).`,
      fix: "Fix the total or the items' calories.",
    });
  }
  for (const key of Object.keys(LOG_LIMITS) as (keyof Nutrition)[]) {
    const { label, max, unit } = LOG_LIMITS[key];
    if (meal[key] > max) {
      found.push({
        warning: `The ${label} (${meal[key]}) can't be right: one meal can have at most ${max} ${unit}.`,
        fix: "Estimate it again.",
      });
    }
  }
  return found;
}

/**
 * Reads and checks the model's estimate. Rule breaks become warnings: the meal is already eaten.
 * Numbers that don't hold together are problems for the model to fix; the value carries them as
 * `numberWarnings` with low confidence, in case it never does.
 * `description` is what the person said they ate.
 */
export function checkMealEstimate(
  raw: unknown,
  profile: Profile,
  description = "",
): Check<EstimateValue> {
  const o = obj(raw);
  let allItemsCounted = true;
  const items: MealItem[] = (Array.isArray(o.items) ? o.items : []).flatMap((entry) => {
    const x = obj(entry);
    const name = str(x.name);
    if (!name) return [];
    if (!Number.isFinite(num(x.calories, Number.NaN))) allItemsCounted = false;
    return [{ name, portion: str(x.portion), calories: amount(x.calories) }];
  });
  const itemCalories = items.reduce((sum, item) => sum + item.calories, 0);
  const calories =
    o.calories === undefined || o.calories === null ? itemCalories : amount(o.calories);
  const nutrition: Nutrition = {
    calories,
    proteinG: amount(o.proteinG),
    carbsG: amount(o.carbsG),
    fatG: amount(o.fatG),
    fiberG: amount(o.fiberG),
    sugarG: amount(o.sugarG),
    sodiumMg: amount(o.sodiumMg),
    alcoholDrinks: Math.max(0, Math.round(num(o.alcoholDrinks) * 10) / 10),
  };
  const noFood = !items.length && !calories;
  const wrong = noFood
    ? []
    : numberProblems(nutrition, itemCalories, items.length > 0 && allItemsCounted);
  const value: EstimateValue = {
    title:
      str(o.title) ||
      items
        .map((item) => item.name)
        .join(", ")
        .slice(0, 200),
    items,
    ...nutrition,
    confidence:
      !wrong.length && (CONFIDENCE as readonly string[]).includes(str(o.confidence))
        ? (str(o.confidence) as MealEstimate["confidence"])
        : "low",
    notes: str(o.notes),
    warnings: ruleWarnings(profile, str(o.title), items, description, str(o.notes)),
    numberWarnings: wrong.map(({ warning }) => warning),
  };
  const problems = noFood
    ? ["The answer has no food in it. List every food and drink you can see."]
    : wrong.map(({ warning, fix }) => `${warning} ${fix}`);
  return { value, problems };
}

/** Foods in the meal that may break the user's allergies, constraints, diet style or dislikes. */
function ruleWarnings(
  profile: Profile,
  title: string,
  items: MealItem[],
  description: string,
  notes: string,
): string[] {
  const meal = {
    slot: "This meal",
    title,
    ingredients: items.map((item) => item.name),
    // An allergen may be named only in the person's own words, a portion or the notes. They're
    // checked as a planned meal's instructions and recipe are.
    instructions: description,
    recipe: [...items.map((item) => item.portion), notes],
  };
  return checkMeals(profile, [meal as Meal]);
}

/**
 * Asks the model to estimate a meal from its photo or description. Nothing is saved: the user
 * checks the estimate and approves it, possibly edited, through the meal log.
 */
export async function estimateMeal(
  asker: Asker,
  store: Store,
  req: MealEstimateRequest,
  options: { progress?: Progress } = {},
): Promise<MealEstimate> {
  const profile = store.profile;
  if (!profile) throw new Error("Fill in your profile first");
  const progress = options.progress ?? (() => {});
  const attachments = req.photo ? [req.photo] : [];
  let result: { value: EstimateValue; model: string };
  try {
    result = await askChecked(
      asker,
      mealEstimatePrompt(profile, req),
      {
        instructions: MEAL_ESTIMATE_INSTRUCTIONS,
        task: "meal-estimate",
        ...(attachments.length ? { attachments } : {}),
      },
      (raw) => checkMealEstimate(raw, profile, req.description),
      progressOf("meal estimate", progress),
    );
  } catch (error) {
    if (attachments.length && isImageUnavailableError(error)) throw new MealTextRequiredError();
    if (attachments.length && isInvalidImageError(errorMessage(error))) {
      throw new InvalidMealPhotoError();
    }
    throw error;
  }
  const { value, model } = result;
  if (!value.items.length && !value.calories) throw new MealNotFoundError();
  return {
    ...value,
    date: req.date,
    replaces: req.replaces,
    source: req.photo ? "photo" : "description",
    model,
  };
}

export { dayIntake } from "./intake.ts";
export { MAX_MEAL_LOGS_PER_DAY } from "./store.ts";
const MAX_ITEMS = 30;
const MEAL_SOURCES: readonly MealSource[] = ["photo", "description", "menu"];

const NO_NUTRITION: Nutrition = {
  calories: 0,
  proteinG: 0,
  carbsG: 0,
  fatG: 0,
  fiberG: 0,
  sugarG: 0,
  sodiumMg: 0,
  alcoholDrinks: 0,
};

/** Reads a meal's calories and nutrients, each in range; a missing one keeps its `fallback`. */
function readNutrition(r: Reader, fallback: Nutrition = NO_NUTRITION): Nutrition {
  const read = (key: keyof Nutrition) =>
    r.number(key, LOG_LIMITS[key].label, 0, LOG_LIMITS[key].max, fallback[key]);
  return {
    calories: read("calories"),
    proteinG: read("proteinG"),
    carbsG: read("carbsG"),
    fatG: read("fatG"),
    fiberG: read("fiberG"),
    sugarG: read("sugarG"),
    sodiumMg: read("sodiumMg"),
    alcoholDrinks: read("alcoholDrinks"),
  };
}

/**
 * Validates a change to a logged meal: its title and numbers, as on the review step. Everything
 * else (id, date, what it replaced, the foods and the model) stays as it was, and it's marked
 * edited. A missing field keeps its saved value.
 */
export function parseMealEdit(input: unknown, meal: LoggedMeal): LoggedMeal {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The change must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const r = new Reader(raw);
  const title = raw.title === undefined ? meal.title : r.text("title", 200);
  if (!title) r.problems.push("title is required");
  const nutrition = readNutrition(r, meal);
  if (r.problems.length) throw new ValidationError(r.problems);
  return { ...meal, title, ...nutrition, edited: true };
}

/** What a page may send as `requestId`: long enough not to repeat by chance, and safe in a URL. */
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Validates a meal the user approved: the estimate, with any numbers they changed. Only known
 * fields are kept, so the photo and the app's warnings are never saved.
 * An optional `requestId`, the same each time one meal is sent, becomes the meal's id, so sending
 * it again after a lost reply doesn't log it twice.
 */
export function parseLoggedMeal(input: unknown, today: string, now: Date): LoggedMeal {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The meal must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const r = new Reader(raw);
  const date = parseLogDate(raw.date, today, r.problems);
  const title = r.text("title", 200);
  if (!title) r.problems.push("title is required");
  const nutrition = readNutrition(r);
  const source = raw.source ?? "photo";
  if (!(MEAL_SOURCES as readonly unknown[]).includes(source)) {
    r.problems.push("source must be photo, description or menu");
  }
  const requestId = raw.requestId ?? randomUUID();
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
    r.problems.push("requestId must be 8 to 64 letters, digits, - or _");
  }
  const replaces = parseReplaces(raw.replaces, r.problems);
  const items: MealItem[] = (Array.isArray(raw.items) ? raw.items : [])
    .slice(0, MAX_ITEMS)
    .flatMap((entry) => {
      const x = obj(entry);
      const name = str(x.name).slice(0, 120);
      return name
        ? [
            {
              name,
              portion: str(x.portion).slice(0, 60),
              calories: Math.min(LOG_LIMITS.calories.max, amount(x.calories)),
            },
          ]
        : [];
    });
  if (r.problems.length) throw new ValidationError(r.problems);
  return {
    id: requestId as string,
    date,
    createdAt: now.toISOString(),
    replaces,
    title,
    items,
    ...nutrition,
    source: source as LoggedMeal["source"],
    model: str(raw.model).slice(0, 120),
    edited: raw.edited === true,
  };
}
