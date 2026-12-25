// Changing a planned meal by hand: the person's own food and numbers, or a meal the diet model
// writes from the ingredients they have. Either can be undone, which puts the coach's meal back.
import { randomUUID } from "node:crypto";
import {
  askChecked,
  checkMealPlan,
  CONSTRAINT_TEXT,
  obj,
  SAFETY,
  str,
  strings,
  type Check,
  type Progress,
  progressOf,
} from "./agents.ts";
import { dayIntake } from "./intake.ts";
import { breaksDietRule, checkMeals, mealGuidance, mealLimits, minutesOfDay } from "./nutrition.ts";
import { dayProfile, type Planner } from "./planner.ts";
import { calendarDateProblem, isCalendarDate, Reader, ValidationError } from "./profile.ts";
import { fitMacros, limitsOf } from "./rebalance.ts";
import type { Store } from "./store.ts";
import { isoDate } from "./training.ts";
import type {
  DayIntake,
  DayPlan,
  Macros,
  Meal,
  MealLimits,
  MealRef,
  MealSwap,
  PantryMealProposal,
  Profile,
} from "./types.ts";

export const MAX_INGREDIENTS_CHARS = 2000;
export const MAX_INGREDIENTS = 40;
const MAX_INGREDIENT_CHARS = 100;
/** The slot an extra meal of the person's own gets: it isn't one of the coach's meals. */
export const EXTRA_SLOT = "Extra";
/** Prep time a pantry meal may always take, even when the day's cooking time is used up. */
const MIN_PANTRY_PREP = 10;

/** Why a meal can't be changed, in words the person can act on. */
export class SwapError extends Error {
  readonly status: number;

  constructor(message: string, status = 409) {
    super(message);
    this.name = "SwapError";
    this.status = status;
  }
}

/** Reads `{ index, title }`, the planned meal to change, or null to add an extra meal. */
export function parseMealRef(raw: unknown, problems: string[]): MealRef | null {
  if (raw === undefined || raw === null || raw === "extra") return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(
      "replaces must be the planned meal's { index, title }, or null for an extra meal",
    );
    return null;
  }
  const r = new Reader(raw as Record<string, unknown>);
  const index = r.number("index", "replaces.index", 0, 20);
  const title = r.text("title", 200);
  problems.push(...r.problems);
  if (!Number.isInteger(index)) problems.push("replaces.index must be a whole number");
  if (!title) problems.push("replaces needs the planned meal's title");
  return { index, title };
}

function parseDate(raw: unknown, problems: string[]): string {
  const date = typeof raw === "string" ? raw.trim() : "";
  if (!isCalendarDate(date)) problems.push(calendarDateProblem("date"));
  return date;
}

/** A list of ingredients from text (one a line, or split by commas) or an array, deduplicated. */
export function parseIngredients(raw: unknown, label: string, problems: string[]): string[] {
  let items: string[];
  if (raw === undefined || raw === null) items = [];
  else if (typeof raw === "string") {
    if (raw.length > MAX_INGREDIENTS_CHARS) {
      problems.push(`${label} is longer than ${MAX_INGREDIENTS_CHARS} characters`);
      return [];
    }
    items = raw.split(/[\n,;]+/);
  } else if (Array.isArray(raw) && raw.every((x) => typeof x === "string")) items = raw;
  else {
    problems.push(`${label} must be text or a list of text`);
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items.map((x) => x.replace(/^\s*[-*•]\s*/, "").trim())) {
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    if (item.length > MAX_INGREDIENT_CHARS) {
      problems.push(
        `${label}: "${item.slice(0, 30)}…" is longer than ${MAX_INGREDIENT_CHARS} characters`,
      );
      continue;
    }
    seen.add(key);
    out.push(item);
  }
  if (out.length > MAX_INGREDIENTS) problems.push(`${label}: list at most ${MAX_INGREDIENTS}`);
  return out.slice(0, MAX_INGREDIENTS);
}

export interface PantryRequest {
  date: string;
  replaces: MealRef | null;
  have: string[];
}

/** Validates a request to write a meal from the ingredients the person has. */
export function parsePantryRequest(input: unknown): PantryRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The request must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const problems: string[] = [];
  const date = parseDate(raw.date, problems);
  const replaces = parseMealRef(raw.replaces, problems);
  const have = parseIngredients(raw.ingredients, "ingredients", problems);
  if (!have.length && !problems.length) problems.push("List the ingredients you have");
  if (problems.length) throw new ValidationError(problems);
  return { date, replaces, have };
}

export interface OwnMealRequest {
  date: string;
  replaces: MealRef | null;
  title: string;
  ingredients: string[];
  macros: Macros;
}

/** Validates the person's own meal: a name, calories and macros, and optionally its foods. */
export function parseOwnMeal(input: unknown): OwnMealRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The meal must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const r = new Reader(raw);
  const date = parseDate(raw.date, r.problems);
  const replaces = parseMealRef(raw.replaces, r.problems);
  const title = r.text("title", 200);
  if (!title) r.problems.push("Give the meal a name");
  const calories = r.number("calories", "calories", 0, 10_000);
  const macros = {
    calories: Math.round(calories),
    proteinG: Math.round(r.number("proteinG", "protein", 0, 1000, 0)),
    carbsG: Math.round(r.number("carbsG", "carbs", 0, 2000, 0)),
    fatG: Math.round(r.number("fatG", "fat", 0, 1000, 0)),
  };
  const ingredients = parseIngredients(raw.ingredients, "ingredients", r.problems);
  if (r.problems.length) throw new ValidationError(r.problems);
  return { date, replaces, title, ingredients, macros };
}

/** A day's plan that may still change: today's or later, with nothing being built for it. */
function changeablePlan(planner: Planner, store: Store, date: string, now: Date): DayPlan {
  if (date < isoDate(now)) throw new SwapError("Only today's and later meals can be changed.");
  if (planner.isPlanning(date)) {
    throw new SwapError("That day's plan is still being written. Try again in a moment.");
  }
  const plan = store.plan(date);
  if (!plan) throw new SwapError("There's no plan for that day yet. Build it first.");
  return plan;
}

/** The planned meal a request names, checked against the plan as it is now. */
function findMeal(store: Store, plan: DayPlan, ref: MealRef): Meal {
  const meal = plan.meals.meals[ref.index];
  if (!meal || meal.title !== ref.title) {
    throw new SwapError("The day's meals have changed since you opened this. Pick the meal again.");
  }
  const logs = store.mealLogs(plan.date);
  if (logs.length && dayIntake(plan.date, plan, logs).planned[ref.index]?.replacedBy) {
    throw new SwapError(
      `You've logged what you ate instead of ${meal.title}. Edit that logged meal instead.`,
    );
  }
  return meal;
}

const at = (meal: Meal) => minutesOfDay(meal.suggestedTime) ?? Number.POSITIVE_INFINITY;
function withoutSwap(meal: Meal): Meal {
  const copy = { ...meal };
  delete copy.swap;
  return copy;
}

/** The day's limits, as the plan was made with them. */
function planLimits(plan: DayPlan, profile: Profile): MealLimits {
  return plan.meals.guidance ? limitsOf(plan.meals.guidance) : mealLimits(profile);
}

/** Saves the day with `meals`, recounting its warnings and guidance. */
function saveMeals(store: Store, plan: DayPlan, meals: Meal[], dropIssuesFor: string[]): DayPlan {
  const profile = store.profile;
  if (!profile) throw new SwapError("Fill in your profile first");
  const sorted = [...meals].sort((a, b) => at(a) - at(b));
  // The planner's issues about a meal that's gone no longer apply; the rest still do.
  const gone = dropIssuesFor.map((slot) => `${slot.toLowerCase()}:`);
  const issues = (plan.meals.issues ?? []).filter(
    (issue) => !gone.some((prefix) => issue.toLowerCase().startsWith(prefix)),
  );
  const saved: DayPlan = {
    ...plan,
    meals: {
      ...plan.meals,
      meals: sorted,
      warnings: checkMeals(profile, sorted),
      issues,
      guidance: mealGuidance(sorted, planLimits(plan, profile)),
    },
  };
  store.savePlan(saved);
  return saved;
}

/**
 * Puts `meal` in the day in place of the planned meal `ref` names, or adds it as an extra. The
 * coach's meal is kept on it, so the swap can be undone; swapping again keeps the coach's.
 */
function putMeal(
  store: Store,
  plan: DayPlan,
  ref: MealRef | null,
  meal: Omit<Meal, "swap">,
  swap: Omit<MealSwap, "original">,
): DayPlan {
  const meals = [...plan.meals.meals];
  if (!ref) {
    meals.push({ ...meal, swap: { ...swap, original: null } });
    return saveMeals(store, plan, meals, []);
  }
  const old = findMeal(store, plan, ref);
  const original = old.swap ? old.swap.original : withoutSwap(old);
  meals[ref.index] = { ...meal, swap: { ...swap, original } };
  return saveMeals(store, plan, meals, [old.slot]);
}

/** Saves the person's own meal in place of a planned one, or as an extra. No model is asked. */
export function swapOwnMeal(
  planner: Planner,
  store: Store,
  req: OwnMealRequest,
  now: Date,
): DayPlan {
  const plan = changeablePlan(planner, store, req.date, now);
  const old = req.replaces ? findMeal(store, plan, req.replaces) : null;
  const meal: Omit<Meal, "swap"> = {
    slot: old?.slot ?? EXTRA_SLOT,
    title: req.title,
    suggestedTime: old?.suggestedTime ?? "",
    ingredients: req.ingredients,
    instructions: "",
    recipe: [],
    prepMinutes: 0,
    eatingMinutes: old?.eatingMinutes ?? 0,
    estimatedCost: null,
    drink: "",
    alcoholDrinks: 0,
    ...req.macros,
  };
  return putMeal(store, plan, req.replaces, meal, {
    kind: "own",
    at: now.toISOString(),
    model: "",
    have: [],
    alsoNeeds: [],
  });
}

/** Undoes a swap: the coach's meal goes back in its place, and an extra meal is removed. */
export function undoSwap(planner: Planner, store: Store, date: string, ref: MealRef, now: Date) {
  const plan = changeablePlan(planner, store, date, now);
  const meal = plan.meals.meals[ref.index];
  if (!meal || meal.title !== ref.title) {
    throw new SwapError("The day's meals have changed since you opened this. Try again.");
  }
  if (!meal.swap)
    throw new SwapError(`${meal.title} is the coach's meal: there's nothing to undo.`);
  const meals = [...plan.meals.meals];
  if (meal.swap.original) meals[ref.index] = meal.swap.original;
  else meals.splice(ref.index, 1);
  return saveMeals(store, plan, meals, [meal.slot]);
}

// ---------- A meal from what the person has ----------

export const PANTRY_INSTRUCTIONS = `You are a registered-dietitian-level cook writing one meal from the ingredients the user already has at home.
${SAFETY}
Every constraint, allergy and diet style is a hard rule: never include an ingredient that breaks one, including hidden sources (soy sauce has wheat, pesto has nuts, many broths have gluten). If one of the user's own ingredients breaks a rule, leave it out and say so in notes. Avoid the dislikes.
Build the meal mainly from meal.haveIngredients. You may also use basic staples most kitchens have: salt, pepper, cooking oil or butter, water, vinegar, and common dried herbs and spices. Put anything else it needs in alsoNeeds; keep that list short, and empty when you can.
Aim one serving at meal.aim: calories within about 10%, protein close to it, carbs and fat roughly as given. When the ingredients can't reach the aim with sensible portions, get as close as they allow and say so in notes.
Keep the prep time within limits.maxPrepMinutes when it is given, and the meal quick enough to eat within limits.eatingMinutesPerMeal when that is given. Use no alcohol, including in cooking.
Give a step-by-step recipe when the meal takes more than 5 minutes to make: short steps in order, with heat, times and amounts.
Name ingredients plainly with amounts, such as "150 g chicken breast" or "1 cup cooked brown rice".
Reply with one JSON object only, no prose, in this shape:
{"meal": {"slot": string, "suggestedTime": "HH:MM", "title": string, "ingredients": [string], "instructions": string, "recipe": [string], "prepMinutes": number, "eatingMinutes": number, "estimatedCost": number, "drink": string, "alcoholDrinks": 0, "calories": number, "proteinG": number, "carbsG": number, "fatG": number}, "alsoNeeds": [string], "notes": string}
Keep "slot" and "suggestedTime" as meal.slot and meal.suggestedTime when they are given; otherwise choose a slot (Breakfast, Lunch, Dinner or Snack) and a time that doesn't clash with meal.otherMeals. "instructions" is a one-line summary; "recipe" holds the steps. "estimatedCost" is what the alsoNeeds items cost, in the user's budget currency, 0 when it needs nothing new. "notes" is one or two sentences on how the meal uses what they have and anything you left out.`;

/** Words in the person's ingredients that say what the food is, not how much or what state. */
const NOT_FOOD =
  /^(fresh|frozen|dried|large|small|medium|some|half|whole|cups?|cans?|tins?|bags?|packs?|jars?|bunch|pieces?|slices?|and|the|with|leftover|cooked|raw|tbsp|tsp|grams?)$/;

function foodWords(have: string[]): string[] {
  return have.flatMap((item) =>
    (item.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !NOT_FOOD.test(w)),
  );
}

export interface PantryDay {
  date: string;
  plan: DayPlan;
  profile: Profile;
  /** The planned meal it would replace, with its index, or null for an extra. */
  target: { index: number; meal: Meal } | null;
  have: string[];
  aim: Macros;
  note: string;
  /** Limits for this one meal: the day's eating time, cooking time left, and no alcohol. */
  limits: MealLimits;
}

const MACROS = ["calories", "proteinG", "carbsG", "fatG"] as const;
const macrosOf = (m: Macros): Macros => ({
  calories: m.calories,
  proteinG: m.proteinG,
  carbsG: m.carbsG,
  fatG: m.fatG,
});

/** The smallest extra meal a pantry meal is aimed at, so a full day still gets a real snack. */
const EXTRA_FLOOR: Macros = { calories: 200, proteinG: 10, carbsG: 15, fatG: 7 };

/**
 * What the meal aims at: the coach's meal it replaces (the one the plan was sized with, even if
 * it was already swapped), or for an extra what the logged and still-planned meals leave of the
 * day, never under a small snack. Once something is logged, that can be any mix of macros, so they
 * are fitted to the calories.
 */
function pantryAim(
  plan: DayPlan,
  target: PantryDay["target"],
  { logged, totals }: DayIntake,
  keto: boolean,
): { aim: Macros; note: string } {
  if (target) return { aim: macrosOf(target.meal.swap?.original ?? target.meal), note: "" };
  const { targets } = plan.meals;
  const left = {} as Macros;
  let aim = {} as Macros;
  for (const key of MACROS) {
    left[key] = Math.round(targets[key] - totals[key]);
    aim[key] = Math.max(left[key], EXTRA_FLOOR[key]);
  }
  if (logged.length) {
    const floor = keto ? { ...EXTRA_FLOOR, carbsG: 0 } : EXTRA_FLOOR;
    aim = fitMacros(left, targets, floor, keto).aim;
  }
  if (left.calories >= EXTRA_FLOOR.calories) return { aim, note: "" };
  if (!logged.length) {
    return {
      aim,
      note: `The day's meals already reach ${targets.calories - Math.max(0, left.calories)} of its ${targets.calories} kcal, so this extra is aimed at a ${aim.calories} kcal snack and puts the day over its target.`,
    };
  }
  return {
    aim,
    note: `What you've logged and the meals still planned come to ${targets.calories - left.calories} of the day's ${targets.calories} kcal, so this extra is aimed at a ${aim.calories} kcal snack and puts the day ${left.calories < 0 ? "further " : ""}over its target.`,
  };
}

/** The day, the meal to replace and what to aim at, ready to ask for a pantry meal. */
export function pantryDay(
  planner: Planner,
  store: Store,
  req: PantryRequest,
  now: Date,
): PantryDay {
  const plan = changeablePlan(planner, store, req.date, now);
  const { profile } = dayProfile(store, req.date, isoDate(now));
  const target = req.replaces
    ? { index: req.replaces.index, meal: findMeal(store, plan, req.replaces) }
    : null;
  const intake = dayIntake(req.date, plan, store.mealLogs(req.date));
  const { aim, note } = pantryAim(plan, target, intake, profile.dietStyle === "keto");
  const day = planLimits(plan, profile);
  // The meal this one replaces, and any that a logged meal replaced, are never cooked.
  const others = plan.meals.meals.filter(
    (_, i) => i !== target?.index && !intake.planned[i]?.replacedBy,
  );
  const otherPrep = others.reduce((sum, meal) => sum + meal.prepMinutes, 0);
  return {
    date: req.date,
    plan,
    profile,
    target,
    have: req.have,
    aim,
    note,
    limits: {
      ...day,
      // They already have the food, so the day's budget isn't asked of it.
      dailyBudget: null,
      budgetNote: "",
      cookingMinutes:
        day.cookingMinutes === null
          ? null
          : Math.max(day.cookingMinutes - otherPrep, MIN_PANTRY_PREP),
      maxDrinks: 0,
      drinkingNote: "No alcohol in a meal cooked from what you have.",
    },
  };
}

/** The prompt for one meal from the person's ingredients, with their rules and the day's limits. */
export function pantryPrompt(day: PantryDay): string {
  const { profile, target } = day;
  return JSON.stringify(
    {
      task: target
        ? `Write a ${target.meal.slot.toLowerCase()} for ${day.date} from the ingredients the user has, in place of the planned ${target.meal.title}.`
        : `Write an extra meal or snack for ${day.date} from the ingredients the user has.`,
      meal: {
        haveIngredients: day.have,
        ...(target ? { slot: target.meal.slot, suggestedTime: target.meal.suggestedTime } : {}),
        aim: day.aim,
        ...(day.note ? { note: day.note } : {}),
        otherMeals: day.plan.meals.meals
          .filter((_, i) => i !== target?.index)
          .map((meal) => ({
            slot: meal.slot,
            suggestedTime: meal.suggestedTime,
            title: meal.title,
          })),
      },
      hardRules: {
        dietStyle: profile.dietStyle,
        constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
        allergies: profile.allergies,
        medicalConditions: profile.conditions,
        medications: profile.medications,
      },
      limits: {
        maxPrepMinutes: day.limits.cookingMinutes,
        eatingMinutesPerMeal: day.limits.eatingMinutes,
      },
      preferences: {
        favoriteMeals: profile.favoriteMeals,
        dislikes: profile.dislikes,
        notes: profile.dietNotes,
      },
    },
    null,
    2,
  );
}

interface PantryValue {
  meal: Meal;
  alsoNeeds: string[];
  notes: string;
}

/** Macro misses show beside the aim in the preview, so they aren't listed as issues again. */
const MACRO_MISS = /^meals (add up to \d+ kcal|have \d+ g )/;
const RULE_BREAK = /^breaks the user's rules: /;

/** What a proposed meal also needs, as a meal of its own, so the same diet rules can check it. */
const needsOf = (meal: Meal, alsoNeeds: string[]): Meal => ({
  ...meal,
  title: "",
  ingredients: alsoNeeds,
  drink: "",
});

/**
 * Reads and checks the model's meal: the day's checks on one meal aimed at `day.aim`, in the
 * planned meal's slot and time, using what the person has, with no alcohol. What it also needs
 * goes on the shopping list, so that follows the diet rules too.
 */
export function checkPantryMeal(raw: unknown, day: PantryDay): Check<PantryValue> {
  const o = obj(raw);
  const inner = obj(o.meal ?? (Array.isArray(o.meals) ? o.meals[0] : undefined));
  const result = checkMealPlan(
    { meals: [inner] },
    day.profile,
    { ...day.aim, why: [] },
    day.limits,
    undefined,
    { count: 1 },
  );
  const parsed = result.value?.meals[0];
  if (!parsed) return { value: null, problems: ['Reply with one meal in "meal"'] };
  const meal: Meal = day.target
    ? { ...parsed, slot: day.target.meal.slot, suggestedTime: day.target.meal.suggestedTime }
    : parsed;
  const problems = [...result.problems];
  const words = foodWords(day.have);
  const text = meal.ingredients.join(" ").toLowerCase();
  if (words.length && !words.some((word) => text.includes(word))) {
    problems.push(
      `The meal uses none of the user's ingredients (${day.have.join(", ")}). Build it from them.`,
    );
  }
  if (meal.alcoholDrinks > 0) problems.push("Use no alcohol in this meal.");
  const alsoNeeds = strings(o.alsoNeeds);
  const needs = [needsOf(meal, alsoNeeds)];
  problems.push(
    ...checkMeals(day.profile, needs).map(
      (p) => `breaks the user's rules: ${p}. Replace it in alsoNeeds.`,
    ),
  );
  return {
    value: { meal, alsoNeeds, notes: str(o.notes) },
    problems,
    unsafe: result.unsafe || meal.alcoholDrinks > 0 || breaksDietRule(day.profile, needs),
  };
}

interface Pending {
  proposal: PantryMealProposal;
  /** The day as it was when the meal was asked for: adding it needs it unchanged. */
  fingerprint: string;
}

/** Each person's pantry meal waiting for an answer, held by their planner, in memory only. */
const PENDING = new WeakMap<Planner, Pending>();

/**
 * What a pantry meal depends on. Only an extra is aimed at what the day leaves (see `pantryAim`),
 * so only an extra counts what the day adds up to, logged meals included.
 */
function fingerprint(store: Store, date: string, extra: boolean): string {
  const plan = store.plan(date);
  const logs = store.mealLogs(date);
  return JSON.stringify([
    plan?.createdAt,
    plan?.meals.meals.map((meal) => meal.title),
    logs.map((log) => log.id),
    extra ? macrosOf(dayIntake(date, plan, logs).totals) : null,
  ]);
}

/**
 * Asks the diet model for a meal from the person's ingredients. Nothing is saved: they see the
 * meal and add it to the day or discard it.
 */
export async function proposePantryMeal(
  planner: Planner,
  store: Store,
  req: PantryRequest,
  now: Date,
  options: { progress?: Progress } = {},
): Promise<PantryMealProposal> {
  const progress = options.progress ?? (() => {});
  const day = pantryDay(planner, store, req, now);
  // Taken before asking: a day changed while the model is writing makes the meal out of date.
  const asked = fingerprint(store, day.date, !day.target);
  const { value, problems, model } = await askChecked(
    planner.asker,
    pantryPrompt(day),
    { instructions: PANTRY_INSTRUCTIONS, task: "diet-pantry" },
    (raw) => checkPantryMeal(raw, day),
    progressOf("pantry meal", progress),
  );
  const proposal: PantryMealProposal = {
    id: randomUUID(),
    date: day.date,
    createdAt: now.toISOString(),
    model,
    replaces: day.target
      ? { index: day.target.index, title: day.target.meal.title, slot: day.target.meal.slot }
      : null,
    have: day.have,
    aim: day.aim,
    note: day.note,
    meal: value.meal,
    alsoNeeds: value.alsoNeeds,
    notes: value.notes,
    warnings: checkMeals(day.profile, [value.meal, needsOf(value.meal, value.alsoNeeds)]),
    issues: problems.filter((p) => !MACRO_MISS.test(p) && !RULE_BREAK.test(p)),
  };
  PENDING.set(planner, { proposal, fingerprint: asked });
  return proposal;
}

/** Drops a pantry meal the person doesn't want. True when there was one to drop. */
export function discardPantryMeal(planner: Planner, id: string): boolean {
  if (PENDING.get(planner)?.proposal.id !== id) return false;
  PENDING.delete(planner);
  return true;
}

/** Adds an accepted pantry meal to its day, in place of the meal it was written for. */
export function acceptPantryMeal(planner: Planner, store: Store, id: string, now: Date): DayPlan {
  const pending = PENDING.get(planner);
  if (!pending || pending.proposal.id !== id) {
    throw new SwapError("That meal is no longer available. Ask for it again.");
  }
  const { proposal } = pending;
  if (fingerprint(store, proposal.date, !proposal.replaces) !== pending.fingerprint) {
    PENDING.delete(planner);
    throw new SwapError(
      "The day has changed since this meal was written: a meal was swapped, logged, corrected or removed, or the plan was rebuilt. Ask for it again.",
    );
  }
  const plan = changeablePlan(planner, store, proposal.date, now);
  const saved = putMeal(store, plan, proposal.replaces, withoutSwap(proposal.meal), {
    kind: "pantry",
    at: now.toISOString(),
    model: proposal.model,
    have: proposal.have,
    alsoNeeds: proposal.alsoNeeds,
  });
  PENDING.delete(planner);
  return saved;
}
