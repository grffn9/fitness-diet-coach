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
} from "./agents.ts";
import { errorMessage, isImageUnavailableError, parseImage } from "./dining.ts";
import { isInvalidImageError } from "./app.ts";
import { checkMeals, mealDrinks } from "./nutrition.ts";
import { Reader, ValidationError } from "./profile.ts";
import type { Store } from "./store.ts";
import type {
  DayIntake,
  DayPlan,
  LoggedMeal,
  Meal,
  MealEstimate,
  MealItem,
  Nutrition,
  Profile,
  ReplacedMeal,
} from "./types.ts";

export const MAX_MEAL_DESCRIPTION_CHARS = 2000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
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
  if (!DATE_RE.test(date)) problems.push("date must be YYYY-MM-DD");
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
  const photo = parseImage(raw.photo, "Meal photo", "meal-photo", r.problems);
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
        dietStyle: profile.dietStyle,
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

const amount = (v: unknown) => Math.max(0, Math.round(num(v)));

/** Reads and checks the model's estimate. Rule breaks become warnings: the meal is already eaten. */
export function checkMealEstimate(raw: unknown, profile: Profile): Check<EstimateValue> {
  const o = obj(raw);
  const items: MealItem[] = (Array.isArray(o.items) ? o.items : []).flatMap((entry) => {
    const x = obj(entry);
    const name = str(x.name);
    return name ? [{ name, portion: str(x.portion), calories: amount(x.calories) }] : [];
  });
  const itemCalories = items.reduce((sum, item) => sum + item.calories, 0);
  const calories =
    o.calories === undefined || o.calories === null ? itemCalories : amount(o.calories);
  const value = {
    title:
      str(o.title) ||
      items
        .map((item) => item.name)
        .join(", ")
        .slice(0, 200),
    items,
    calories,
    proteinG: amount(o.proteinG),
    carbsG: amount(o.carbsG),
    fatG: amount(o.fatG),
    fiberG: amount(o.fiberG),
    sugarG: amount(o.sugarG),
    sodiumMg: amount(o.sodiumMg),
    alcoholDrinks: Math.max(0, Math.round(num(o.alcoholDrinks) * 10) / 10),
    confidence: (CONFIDENCE as readonly string[]).includes(str(o.confidence))
      ? (str(o.confidence) as MealEstimate["confidence"])
      : ("low" as const),
    notes: str(o.notes),
    warnings: ruleWarnings(profile, str(o.title), items),
  };
  const problems: string[] = [];
  if (!items.length && !calories) {
    problems.push("The answer has no food in it. List every food and drink you can see.");
  } else {
    const energy =
      value.proteinG * 4 + value.carbsG * 4 + value.fatG * 9 + value.alcoholDrinks * KCAL_PER_DRINK;
    if (Math.abs(calories - energy) > Math.max(60, calories * 0.25)) {
      problems.push(
        `calories (${calories}) don't add up with the macros (${Math.round(energy)} kcal from 4/4/9 kcal per g). Fix the calories or the macros.`,
      );
    }
  }
  return { value, problems };
}

/** Foods in the meal that may break the user's allergies, constraints, diet style or dislikes. */
function ruleWarnings(profile: Profile, title: string, items: MealItem[]): string[] {
  const meal = { slot: "This meal", title, ingredients: items.map((item) => item.name) };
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
      (raw) => checkMealEstimate(raw, profile),
      (m) => progress(`meal estimate: ${m}`),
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

export { MAX_MEAL_LOGS_PER_DAY } from "./store.ts";
const MAX_ITEMS = 30;

/**
 * Validates a meal the user approved: the estimate, with any numbers they changed. Only known
 * fields are kept, so the photo and the app's warnings are never saved.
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
  const nutrition = {
    calories: r.number("calories", "calories", 0, 10_000, 0),
    proteinG: r.number("proteinG", "protein", 0, 1000, 0),
    carbsG: r.number("carbsG", "carbs", 0, 2000, 0),
    fatG: r.number("fatG", "fat", 0, 1000, 0),
    fiberG: r.number("fiberG", "fiber", 0, 500, 0),
    sugarG: r.number("sugarG", "sugar", 0, 2000, 0),
    sodiumMg: r.number("sodiumMg", "sodium", 0, 50_000, 0),
    alcoholDrinks: r.number("alcoholDrinks", "alcoholic drinks", 0, 20, 0),
  };
  const source = raw.source ?? "photo";
  if (source !== "photo" && source !== "description") {
    r.problems.push("source must be photo or description");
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
              calories: Math.min(10_000, amount(x.calories)),
            },
          ]
        : [];
    });
  if (r.problems.length) throw new ValidationError(r.problems);
  return {
    id: randomUUID(),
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

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What a day adds up to: each logged meal takes the place of the planned meal it replaced (found
 * by title, then by slot, never twice), and any other logged meal is extra.
 */
export function dayIntake(date: string, plan: DayPlan | null, logs: LoggedMeal[]): DayIntake {
  const planned = (plan?.meals.meals ?? []).map((meal) => ({
    slot: meal.slot,
    title: meal.title,
    calories: meal.calories,
    proteinG: meal.proteinG,
    carbsG: meal.carbsG,
    fatG: meal.fatG,
    alcoholDrinks: mealDrinks(meal),
    replacedBy: null as string | null,
  }));
  for (const log of logs) {
    if (!log.replaces) continue;
    const { slot, title } = log.replaces;
    const open = planned.filter((meal) => meal.replacedBy === null);
    const match =
      (title && open.find((meal) => same(meal.title, title))) ||
      (slot && open.find((meal) => same(meal.slot, slot)));
    if (match) match.replacedBy = log.id;
  }
  const loggedTotals = sumNutrition(logs);
  const kept = planned.filter((meal) => meal.replacedBy === null);
  const totals = {
    calories: loggedTotals.calories,
    proteinG: loggedTotals.proteinG,
    carbsG: loggedTotals.carbsG,
    fatG: loggedTotals.fatG,
    alcoholDrinks: loggedTotals.alcoholDrinks,
  };
  for (const meal of kept) {
    totals.calories += meal.calories;
    totals.proteinG += meal.proteinG;
    totals.carbsG += meal.carbsG;
    totals.fatG += meal.fatG;
    totals.alcoholDrinks += meal.alcoholDrinks;
  }
  return { date, planned, logged: logs, totals, loggedTotals };
}

function sumNutrition(logs: LoggedMeal[]): Nutrition {
  const total: Nutrition = {
    calories: 0,
    proteinG: 0,
    carbsG: 0,
    fatG: 0,
    fiberG: 0,
    sugarG: 0,
    sodiumMg: 0,
    alcoholDrinks: 0,
  };
  for (const log of logs) {
    for (const key of Object.keys(total) as (keyof Nutrition)[]) total[key] += log[key];
  }
  return total;
}
