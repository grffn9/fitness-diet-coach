// Choosing or changing a meal by hand: the person's own food and numbers, or a meal the diet model
// writes, from the ingredients they have or from anything. Each can be undone, which puts the
// coach's meal back, or asks about the meal again on a day the person chooses the meals of.
import { randomUUID } from "node:crypto";
import {
  askChecked,
  checkMealPlan,
  CONSTRAINT_TEXT,
  MEDICAL_NOTES_RULE,
  medicalNotesFields,
  obj,
  SAFETY,
  str,
  strings,
  type Check,
  type Progress,
  progressOf,
} from "./agents.ts";
import { dayIntake } from "./intake.ts";
import { byTime, isSnack, slotWeight } from "./meal-slots.ts";
import {
  breaksDietRule,
  checkMealCooldown,
  checkMeals,
  MACRO_MISS,
  MEAL_COOLDOWN_DAYS,
  mealGuidance,
  mealLimits,
  minutesOfDay,
  plannedDietStyle,
} from "./nutrition.ts";
import { dietPlacePrompt } from "./places.ts";
import { dayProfile, type Planner, withCurrentTargets } from "./planner.ts";
import { calendarDateProblem, isCalendarDate, Reader, ValidationError } from "./profile.ts";
import { fitMacros, limitsOf, MINIMUMS } from "./rebalance.ts";
import { planWarnings } from "./shopping.ts";
import type { Store } from "./store.ts";
import { isoDate } from "./training.ts";
import { dietTravelPrompt } from "./travel.ts";
import type {
  DayIntake,
  DayPlan,
  HistoryDay,
  Macros,
  Meal,
  MealLimits,
  MealRef,
  MealSlot,
  MealSwap,
  MealWriteKind,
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

/** Reads the name of the slot to fill on a day that asks, or null. */
function parseSlot(raw: unknown, replaces: MealRef | null, problems: string[]): string | null {
  if (raw === undefined || raw === null) return null;
  const slot = typeof raw === "string" ? raw.trim() : "";
  if (!slot || slot.length > 40) problems.push("slot must name one of the day's meals");
  else if (replaces) problems.push("Give a slot to fill or a meal to replace, not both");
  return slot;
}

export interface PantryRequest {
  date: string;
  replaces: MealRef | null;
  /** The slot to fill on a day that asks. With neither this nor `replaces`, it's an extra. */
  slot: string | null;
  kind: MealWriteKind;
  /** What the person has. Empty when any meal will do. */
  have: string[];
}

/** Validates a request to write a meal, from the ingredients the person has or, with `any`, not. */
export function parsePantryRequest(input: unknown): PantryRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The request must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const problems: string[] = [];
  const date = parseDate(raw.date, problems);
  const replaces = parseMealRef(raw.replaces, problems);
  const slot = parseSlot(raw.slot, replaces, problems);
  const kind = raw.any === true ? "coach" : "pantry";
  const have = kind === "coach" ? [] : parseIngredients(raw.ingredients, "ingredients", problems);
  if (kind === "pantry" && !have.length && !problems.length) {
    problems.push("List the ingredients you have");
  }
  if (problems.length) throw new ValidationError(problems);
  return { date, replaces, slot, kind, have };
}

export interface OwnMealRequest {
  date: string;
  replaces: MealRef | null;
  /** The slot to fill on a day that asks. */
  slot?: string | null;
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
  const slot = parseSlot(raw.slot, replaces, r.problems);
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
  return { date, replaces, slot, title, ingredients, macros };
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

/** The slot a request names, when it's still to choose. */
function findSlot(plan: DayPlan, name: string): MealSlot {
  const slot = plan.meals.open?.find((open) => open.slot === name);
  if (!slot) {
    throw new SwapError(`${name} is already chosen, or isn't one of the day's meals. Pick again.`);
  }
  return slot;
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

/**
 * Saves the day with `meals`, recounting its warnings and guidance. `open` is the slots still to
 * choose, on a day that asks.
 */
function saveMeals(
  store: Store,
  plan: DayPlan,
  meals: Meal[],
  dropIssuesFor: string[],
  open = plan.meals.open,
): DayPlan {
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
      ...(open ? { open } : {}),
      warnings: planWarnings(profile, { ...plan.meals, meals: sorted }),
      issues,
      guidance: mealGuidance(sorted, planLimits(plan, profile)),
    },
  };
  store.savePlan(saved);
  return saved;
}

/**
 * Puts `meal` in the day in place of the planned meal `ref` names, in the open `slot`, or as an
 * extra. The coach's meal, or the slot, is kept on it, so the swap can be undone; swapping again
 * keeps what the first one did.
 */
function putMeal(
  store: Store,
  plan: DayPlan,
  ref: MealRef | null,
  slot: MealSlot | null,
  meal: Omit<Meal, "swap">,
  swap: Omit<MealSwap, "original" | "slot">,
): DayPlan {
  const meals = [...plan.meals.meals];
  if (slot) {
    meals.push({ ...meal, swap: { ...swap, original: null, slot } });
    const open = plan.meals.open?.filter((other) => other.slot !== slot.slot);
    return saveMeals(store, plan, meals, [], open);
  }
  if (!ref) {
    meals.push({ ...meal, swap: { ...swap, original: null } });
    return saveMeals(store, plan, meals, []);
  }
  const old = findMeal(store, plan, ref);
  const original = old.swap ? old.swap.original : withoutSwap(old);
  const filled = old.swap?.slot ? { slot: old.swap.slot } : {};
  meals[ref.index] = { ...meal, swap: { ...swap, original, ...filled } };
  return saveMeals(store, plan, meals, [old.slot]);
}

/** Saves the person's own meal in a slot, in place of a planned one, or as an extra. No model. */
export function swapOwnMeal(
  planner: Planner,
  store: Store,
  req: OwnMealRequest,
  now: Date,
): DayPlan {
  const plan = changeablePlan(planner, store, req.date, now);
  const old = req.replaces ? findMeal(store, plan, req.replaces) : null;
  const slot = req.slot ? findSlot(plan, req.slot) : null;
  const meal: Omit<Meal, "swap"> = {
    slot: (old ?? slot)?.slot ?? EXTRA_SLOT,
    title: req.title,
    suggestedTime: (old ?? slot)?.suggestedTime ?? "",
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
  return putMeal(store, plan, req.replaces, slot, meal, {
    kind: "own",
    at: now.toISOString(),
    model: "",
    have: [],
    alsoNeeds: [],
  });
}

/**
 * Undoes a swap: the coach's meal goes back in its place, a meal chosen for a slot opens the slot
 * again, and an extra meal is removed.
 */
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
  const { slot } = meal.swap;
  const open = slot ? [...(plan.meals.open ?? []), slot].sort(byTime) : plan.meals.open;
  return saveMeals(store, plan, meals, [meal.slot], open);
}

// ---------- A meal the coach writes on request ----------

export const PANTRY_INSTRUCTIONS = `You are a registered-dietitian-level cook writing one meal from the ingredients the user already has at home.
${SAFETY}
${MEDICAL_NOTES_RULE}
Every constraint, allergy and diet style is a hard rule: never include an ingredient that breaks one, including hidden sources (soy sauce has wheat, pesto has nuts, many broths have gluten). If one of the user's own ingredients breaks a rule, leave it out and say so in notes. Avoid the dislikes.
Build the meal mainly from meal.haveIngredients. You may also use basic staples most kitchens have: salt, pepper, cooking oil or butter, water, vinegar, and common dried herbs and spices. Put anything else it needs in alsoNeeds; keep that list short, and empty when you can.
Aim one serving at meal.aim: calories within about 10%, protein close to it, carbs and fat roughly as given. When the ingredients can't reach the aim with sensible portions, get as close as they allow and say so in notes.
Keep the prep time within limits.maxPrepMinutes when it is given, and the meal quick enough to eat within limits.eatingMinutesPerMeal when that is given. Use no alcohol, including in cooking.
Give a step-by-step recipe when the meal takes more than 5 minutes to make: short steps in order, with heat, times and amounts.
Name ingredients plainly with amounts, such as "150 g chicken breast" or "1 cup cooked brown rice".
Reply with one JSON object only, no prose, in this shape:
{"meal": {"slot": string, "suggestedTime": "HH:MM", "title": string, "ingredients": [string], "instructions": string, "recipe": [string], "prepMinutes": number, "eatingMinutes": number, "estimatedCost": number, "drink": string, "alcoholDrinks": 0, "calories": number, "proteinG": number, "carbsG": number, "fatG": number}, "alsoNeeds": [string], "notes": string}
Keep "slot" and "suggestedTime" as meal.slot and meal.suggestedTime when they are given; otherwise choose a slot (Breakfast, Lunch, Dinner or Snack) and a time that doesn't clash with meal.otherMeals. "instructions" is a one-line summary; "recipe" holds the steps. "estimatedCost" is what the alsoNeeds items cost, in the user's budget currency, 0 when it needs nothing new. "notes" is one or two sentences on how the meal uses what they have and anything you left out.`;

export const ANY_MEAL_INSTRUCTIONS = `You are a registered-dietitian-level cook writing one meal for the user, who asked you to choose it.
${SAFETY}
${MEDICAL_NOTES_RULE}
Every constraint, allergy and diet style is a hard rule: never include an ingredient that breaks one, including hidden sources (soy sauce has wheat, pesto has nuts, many broths have gluten). Avoid the dislikes. Lean on the favorite meals and cuisines, but never repeat a main meal listed in mealCooldown, and never one listed in meal.turnedDown.
Aim one serving at meal.aim: calories within about 5%, protein close to it, carbs and fat within about 10%. Make it suit its slot and go with meal.otherMeals without repeating them.
Keep the prep time within limits.maxPrepMinutes when it is given, the meal quick enough to eat within limits.eatingMinutesPerMeal when that is given, and its ingredient cost within limits.maxCost when that is given. Use no alcohol, including in cooking.
When the prompt has a travel or foodPlace section, write a meal the user can get from that food source with that kitchen, and list the dish's main ingredients.
Give a step-by-step recipe when the meal takes more than 5 minutes to make: short steps in order, with heat, times and amounts.
Name ingredients plainly with amounts, such as "150 g chicken breast" or "1 cup cooked brown rice".
Reply with one JSON object only, no prose, in this shape:
{"meal": {"slot": string, "suggestedTime": "HH:MM", "title": string, "ingredients": [string], "instructions": string, "recipe": [string], "prepMinutes": number, "eatingMinutes": number, "estimatedCost": number, "drink": string, "alcoholDrinks": 0, "calories": number, "proteinG": number, "carbsG": number, "fatG": number}, "notes": string}
Keep "slot" and "suggestedTime" as meal.slot and meal.suggestedTime when they are given; otherwise choose a slot (Breakfast, Lunch, Dinner or Snack) and a time that doesn't clash with meal.otherMeals. "instructions" is a one-line summary; "recipe" holds the steps. "estimatedCost" is the meal's ingredient cost in the user's budget currency. "notes" is one or two sentences on why it suits the day.`;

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
  /** The planned meal it would replace, with its index, or null for a slot or an extra. */
  target: { index: number; meal: Meal } | null;
  /** The slot it would fill, on a day that asks. */
  slot: MealSlot | null;
  /** Whether it's sized to what the day has left, so it's out of date once that changes. */
  fromLeft: boolean;
  kind: MealWriteKind;
  have: string[];
  /** Earlier days' main meals, which a meal of the coach's choosing doesn't repeat. */
  history: HistoryDay[];
  /** The trip's or the place's food source, for a meal of the coach's choosing. */
  source: Record<string, unknown>;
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
 * What a meal on a day that asks aims at: its share of what's left of the day's targets, next to
 * the other meals still to choose, never under a sensible minimum. `slot` is null for an extra,
 * which takes a snack's share. `replaced` is the chosen meal it would take the place of.
 */
function slotAim(
  plan: DayPlan,
  slot: MealSlot | null,
  replaced: { index: number; meal: Meal } | null,
  { totals, planned }: DayIntake,
  toChoose: MealSlot[],
  keto: boolean,
): { aim: Macros; note: string } {
  const { targets } = plan.meals;
  const name = slot?.slot ?? "Snack";
  const own = slotWeight(name);
  const others = toChoose.filter((other) => other.slot !== slot?.slot);
  const share = own / others.reduce((sum, other) => sum + slotWeight(other.slot), own);
  const counted = replaced && !planned[replaced.index]?.replacedBy ? replaced.meal : null;
  const left = {} as Macros;
  for (const key of MACROS) {
    left[key] = Math.round((targets[key] - totals[key] + (counted?.[key] ?? 0)) * share);
  }
  const min = isSnack(name) ? MINIMUMS.snack : MINIMUMS.meal;
  const { aim, floored } = fitMacros(left, targets, keto ? { ...min, carbsG: 0 } : min, keto);
  return {
    aim,
    note: floored
      ? `The day's other meals leave this one ${Math.max(0, left.calories)} of its ${targets.calories} kcal, so it's sized to a sensible minimum of ${aim.calories} kcal and the day may end over its target.`
      : "",
  };
}

/**
 * What the meal aims at: the coach's meal it replaces (the one the plan was sized with, even if
 * it was already swapped), scaled from the targets it was sized to, `sizedTo`, when the day's have
 * changed since, or for an extra what the logged and still-planned meals leave of the
 * day, never under a small snack. Once something is logged, that can be any mix of macros, so they
 * are fitted to the calories.
 */
function pantryAim(
  plan: DayPlan,
  sizedTo: Macros,
  target: PantryDay["target"],
  { logged, totals }: DayIntake,
  keto: boolean,
): { aim: Macros; note: string } {
  const { targets } = plan.meals;
  if (target) {
    const meal = macrosOf(target.meal.swap?.original ?? target.meal);
    if (MACROS.every((key) => targets[key] === sizedTo[key])) return { aim: meal, note: "" };
    const scaled = {} as Macros;
    for (const key of MACROS) {
      scaled[key] = Math.round(meal[key] * (sizedTo[key] ? targets[key] / sizedTo[key] : 1));
    }
    const none = { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 };
    return { aim: fitMacros(scaled, targets, none, keto).aim, note: "" };
  }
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
  const saved = changeablePlan(planner, store, req.date, now);
  const today = isoDate(now);
  const { homeProfile, profile, trip, place } = dayProfile(store, req.date, today);
  const plan = withCurrentTargets(saved, store, homeProfile, today);
  const target = req.replaces
    ? { index: req.replaces.index, meal: findMeal(store, plan, req.replaces) }
    : null;
  const slot = req.slot === null ? null : findSlot(plan, req.slot);
  const intake = dayIntake(req.date, plan, store.mealLogs(req.date));
  const keto = plannedDietStyle(profile) === "keto";
  // A slot whose time has passed is one the person skipped, so nothing is set aside for it.
  const nowMinutes = req.date === isoDate(now) ? now.getHours() * 60 + now.getMinutes() : 0;
  const toChoose = (plan.meals.open ?? []).filter(
    (open) => (minutesOfDay(open.suggestedTime) ?? 0) >= nowMinutes,
  );
  const filled = slot ?? target?.meal.swap?.slot ?? null;
  const shared = Boolean(filled) || (!target && toChoose.length > 0);
  const { aim, note } = shared
    ? slotAim(plan, filled, target, intake, toChoose, keto)
    : pantryAim(plan, saved.meals.targets, target, intake, keto);
  const day = planLimits(plan, profile);
  // The meal this one replaces, and any that a logged meal replaced, are never cooked.
  const others = plan.meals.meals.filter(
    (_, i) => i !== target?.index && !intake.planned[i]?.replacedBy,
  );
  const foodPlace = place ? dietPlacePrompt(profile, place.id) : undefined;
  const foodSource = {
    ...(trip ? { travel: dietTravelPrompt(trip, profile) } : {}),
    ...(foodPlace ? { foodPlace } : {}),
  };
  const otherPrep = others.reduce((sum, meal) => sum + meal.prepMinutes, 0);
  return {
    date: req.date,
    plan,
    profile,
    target,
    slot,
    fromLeft: shared || !target,
    kind: req.kind,
    have: req.have,
    history: req.kind === "coach" ? store.history(req.date, MEAL_COOLDOWN_DAYS) : [],
    source: req.kind === "coach" ? foodSource : {},
    aim,
    note,
    limits: {
      ...day,
      // What they already have costs nothing. Any other meal gets its share of the day's budget.
      dailyBudget:
        req.kind === "coach" && day.dailyBudget !== null
          ? Math.round(((day.dailyBudget * aim.calories) / plan.meals.targets.calories) * 100) / 100
          : null,
      budgetNote: "",
      cookingMinutes:
        day.cookingMinutes === null
          ? null
          : Math.max(day.cookingMinutes - otherPrep, MIN_PANTRY_PREP),
      maxDrinks: 0,
      drinkingNote: "No alcohol in a meal the coach writes on request.",
    },
  };
}

/**
 * The prompt for one meal, from the person's ingredients or of the coach's choosing, with their
 * rules and the day's limits. `turnedDown` is the last meal offered here, when they want another.
 */
export function pantryPrompt(day: PantryDay, turnedDown = ""): string {
  const { profile, target } = day;
  const coach = day.kind === "coach";
  const from = coach ? "" : " from the ingredients the user has";
  const slot = target?.meal ?? day.slot;
  return JSON.stringify(
    {
      task: target
        ? `Write a ${target.meal.slot.toLowerCase()} for ${day.date}${from}, in place of the planned ${target.meal.title}.`
        : day.slot
          ? `Write a ${day.slot.slot.toLowerCase()} for ${day.date}${from}.`
          : `Write an extra meal or snack for ${day.date}${from}.`,
      meal: {
        ...(coach ? {} : { haveIngredients: day.have }),
        ...(slot ? { slot: slot.slot, suggestedTime: slot.suggestedTime } : {}),
        ...(turnedDown ? { turnedDown: [turnedDown] } : {}),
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
        dietStyle: plannedDietStyle(profile),
        constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
        allergies: profile.allergies,
        medicalConditions: profile.conditions,
        medications: profile.medications,
        ...medicalNotesFields(profile),
      },
      limits: {
        maxPrepMinutes: day.limits.cookingMinutes,
        eatingMinutesPerMeal: day.limits.eatingMinutes,
        ...(coach ? { maxCost: day.limits.dailyBudget } : {}),
      },
      ...day.source,
      ...(coach
        ? {
            mealCooldown: {
              days: MEAL_COOLDOWN_DAYS,
              recentMainMeals: day.history.map((d) => ({ date: d.date, meals: d.mainMeals })),
            },
          }
        : {}),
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
  const slot = day.target?.meal ?? day.slot;
  const meal: Meal = slot
    ? { ...parsed, slot: slot.slot, suggestedTime: slot.suggestedTime }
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
  problems.push(...checkMealCooldown([meal], day.history, day.date));
  // A meal of the coach's choosing is bought from its ingredients, so it needs nothing besides.
  const alsoNeeds = day.kind === "coach" ? [] : strings(o.alsoNeeds);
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
  /** Whether it was sized to what the day had left. */
  fromLeft: boolean;
}

/** Each person's pantry meal waiting for an answer, held by their planner, in memory only. */
const PENDING = new WeakMap<Planner, Pending>();

/**
 * What a pantry meal depends on, with the day's targets as they are now. Only one sized to what the
 * day leaves (`PantryDay.fromLeft`) counts what the day adds up to, logged meals included.
 */
function fingerprint(store: Store, date: string, fromLeft: boolean, today: string): string {
  const saved = store.plan(date);
  const { profile } = store;
  const plan = saved && profile ? withCurrentTargets(saved, store, profile, today) : saved;
  const logs = store.mealLogs(date);
  return JSON.stringify([
    plan?.createdAt,
    plan ? macrosOf(plan.meals.targets) : null,
    plan?.meals.meals.map((meal) => meal.title),
    logs.map((log) => log.id),
    fromLeft ? macrosOf(dayIntake(date, plan, logs).totals) : null,
  ]);
}

/**
 * Asks the diet model for a meal, from the person's ingredients or any at all. Nothing is saved: they see the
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
  const asked = fingerprint(store, day.date, day.fromLeft, isoDate(now));
  const last = PENDING.get(planner)?.proposal;
  const again =
    day.kind === "coach" &&
    last?.date === day.date &&
    last.kind === day.kind &&
    last.slot === (day.slot?.slot ?? null) &&
    last.replaces?.index === day.target?.index;
  const { value, problems, model } = await askChecked(
    planner.asker,
    pantryPrompt(day, again ? last.meal.title : ""),
    day.kind === "coach"
      ? { instructions: ANY_MEAL_INSTRUCTIONS, task: "diet-meal" }
      : { instructions: PANTRY_INSTRUCTIONS, task: "diet-pantry" },
    (raw) => checkPantryMeal(raw, day),
    progressOf(day.kind === "coach" ? "meal" : "pantry meal", progress),
  );
  const proposal: PantryMealProposal = {
    id: randomUUID(),
    date: day.date,
    createdAt: now.toISOString(),
    model,
    kind: day.kind,
    slot: day.slot?.slot ?? null,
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
    // Macro misses show beside the aim in the preview, so they aren't listed as issues again.
    issues: problems.filter((p) => !MACRO_MISS.test(p) && !RULE_BREAK.test(p)),
  };
  PENDING.set(planner, { proposal, fingerprint: asked, fromLeft: day.fromLeft });
  return proposal;
}

/** Drops a pantry meal the person doesn't want. True when there was one to drop. */
export function discardPantryMeal(planner: Planner, id: string): boolean {
  if (PENDING.get(planner)?.proposal.id !== id) return false;
  PENDING.delete(planner);
  return true;
}

/** Adds an accepted meal to its day, in the slot or in place of the meal it was written for. */
export function acceptPantryMeal(planner: Planner, store: Store, id: string, now: Date): DayPlan {
  const pending = PENDING.get(planner);
  if (!pending || pending.proposal.id !== id) {
    throw new SwapError("That meal is no longer available. Ask for it again.");
  }
  const { proposal } = pending;
  if (fingerprint(store, proposal.date, pending.fromLeft, isoDate(now)) !== pending.fingerprint) {
    PENDING.delete(planner);
    throw new SwapError(
      "The day has changed since this meal was written: a meal was swapped, logged, corrected or removed, the plan was rebuilt, or your targets changed. Ask for it again.",
    );
  }
  const plan = changeablePlan(planner, store, proposal.date, now);
  const slot = proposal.slot === null ? null : findSlot(plan, proposal.slot);
  const saved = putMeal(store, plan, proposal.replaces, slot, withoutSwap(proposal.meal), {
    kind: proposal.kind,
    at: now.toISOString(),
    model: proposal.model,
    have: proposal.have,
    alsoNeeds: proposal.alsoNeeds,
  });
  PENDING.delete(planner);
  return saved;
}
