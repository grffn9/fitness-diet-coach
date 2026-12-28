// Rebalancing the rest of today after a logged meal: only the coach's meals still to come are
// replanned, aimed at what's left of today's targets. A meal the person swapped in is theirs, so it
// stays. Nothing is saved until it's accepted.
import { randomUUID } from "node:crypto";
import {
  askChecked,
  checkMealPlan,
  DIET_INSTRUCTIONS,
  dietPromptFields,
  WEEKDAYS,
  type Check,
  type Progress,
  progressOf,
} from "./agents.ts";
import { drinksLeftToday } from "./dining.ts";
import { dayIntake } from "./intake.ts";
import {
  hasKidneyDisease,
  leastBesideCarbs,
  MACRO_MISS,
  MEAL_COOLDOWN_DAYS,
  mealDrinks,
  mealGuidance,
  mealLimits,
  minutesOfDay,
  plannedDietStyle,
  PREGNANCY_CARBS_G,
  weightTrend,
} from "./nutrition.ts";
import { isSnack } from "./meal-slots.ts";
import { dayProfile, type Planner, withCurrentTargets } from "./planner.ts";
import { planWarnings } from "./shopping.ts";
import type { Store, StoreReads } from "./store.ts";
import { addDays, isoDate, medicalFlags, parseDate } from "./training.ts";
import type {
  CountedMeal,
  DayIntake,
  DayPlan,
  HistoryDay,
  LoggedMeal,
  Macros,
  Meal,
  MealLimits,
  MealPlan,
  PlanPlace,
  Profile,
  RebalanceProposal,
  Targets,
  Trip,
} from "./types.ts";

/** The smallest main meal the coach plans, however big an earlier meal was. */
export const MIN_MEAL_CALORIES = 300;
/** The smallest snack the coach plans. */
export const MIN_SNACK_CALORIES = 100;
/** Sensible minimums for one meal or snack, so a big lunch never leaves a 150 kcal dinner. */
export const MINIMUMS = {
  meal: { calories: MIN_MEAL_CALORIES, proteinG: 20, carbsG: 20, fatG: 8 },
  snack: { calories: MIN_SNACK_CALORIES, proteinG: 5, carbsG: 5, fatG: 3 },
};
const MACROS = ["calories", "proteinG", "carbsG", "fatG"] as const;

/** Why today can't be rebalanced, in words the person can act on. */
export class RebalanceError extends Error {
  readonly status: number;

  constructor(message: string, status = 409) {
    super(message);
    this.name = "RebalanceError";
    this.status = status;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

interface TodaysMeals {
  date: string;
  /** "HH:MM", local time. */
  now: string;
  plan: DayPlan;
  intake: DayIntake;
  /**
   * Planned meals kept as they are: replaced by a logged meal, past and eaten as planned, or still
   * to come but swapped in by the person.
   */
  kept: { index: number; why: "logged" | "eaten" | "chosen" }[];
  /** Indexes of the planned meals still to come, which a rebalance replans. */
  open: number[];
}

/** Today's plan, with its targets as they are now. */
function planNow(store: StoreReads, date: string): DayPlan | null {
  const { profile } = store;
  const plan = store.plan(date);
  return plan && profile ? withCurrentTargets(plan, store, profile, date) : plan;
}

/** Which of today's planned meals are settled and which are still to come. */
function todaysMeals(store: StoreReads, now: Date): TodaysMeals {
  const date = isoDate(now);
  const time = clock(now);
  const plan = planNow(store, date);
  if (!plan) throw new RebalanceError("There's no plan for today to rebalance.");
  if (plan.meals.open) {
    throw new RebalanceError(
      "You choose each of today's meals, and the ones still to choose are already sized to what's left.",
    );
  }
  const logs = store.mealLogs(date);
  if (!logs.length) {
    throw new RebalanceError("Log a meal first: with nothing logged, today's plan already fits.");
  }
  const intake = dayIntake(date, plan, logs);
  const nowMinutes = minutesOfDay(time) ?? 0;
  const kept: TodaysMeals["kept"] = [];
  const open: number[] = [];
  plan.meals.meals.forEach((meal, index) => {
    const at = minutesOfDay(meal.suggestedTime);
    if (intake.planned[index]?.replacedBy) kept.push({ index, why: "logged" });
    // A meal with no eating time, on plans made before eating times, counts as still to come.
    else if (at !== null && at < nowMinutes) kept.push({ index, why: "eaten" });
    // The person's own choice, even one with no eating time, such as an extra.
    else if (meal.swap) kept.push({ index, why: "chosen" });
    else open.push(index);
  });
  if (!open.length) {
    throw new RebalanceError(
      kept.some((k) => k.why === "chosen")
        ? "The meals left today are ones you chose, so they're kept and there's nothing to rebalance. Change or undo one to have the coach plan it."
        : "There are no meals left to rebalance today.",
    );
  }
  return { date, now: time, plan, intake, kept, open };
}

export interface RebalanceDay extends TodaysMeals {
  profile: Profile;
  trip: Trip | null;
  place: PlanPlace | undefined;
  /** Today's targets less the logged, eaten and chosen meals. Can be negative. */
  left: Macros;
  /** What the meals still to come aim at: what's left, never under the sensible minimums. */
  aim: Macros;
  /**
   * Says when the minimums won, or the meals the person chose keep the day off its targets, and
   * what that does to the day. Empty otherwise.
   */
  note: string;
  /** Today's limits less what the meals already eaten or chosen use. */
  limits: MealLimits;
}

/** Today, ready to rebalance: what's settled, what's left and what the rest of the day aims at. */
export function rebalanceDay(store: Store, now: Date): RebalanceDay {
  const today = todaysMeals(store, now);
  const { date, plan, intake, open } = today;
  const { profile, trip, place } = dayProfile(store, date, date);
  const eaten = keptMeals(today, "eaten");
  const chosen = keptMeals(today, "chosen");
  const settled = [...eaten, ...chosen];
  const targets = plan.meals.targets;
  const used = {} as Macros;
  const left = {} as Macros;
  for (const key of MACROS) {
    used[key] = intake.loggedTotals[key] + settled.reduce((sum, meal) => sum + meal[key], 0);
    left[key] = Math.round(targets[key] - used[key]);
  }
  const toCome = open.map((i) => plan.meals.meals[i]!);
  const keto = plannedDietStyle(profile) === "keto";
  const fitted = aimFor(left, targets, toCome, keto);
  const { floored } = fitted;
  let { aim } = fitted;
  let carbNote = "";
  if (medicalFlags(profile).includes("pregnancy")) {
    const weightKg =
      store.checkInsUpTo(date).findLast((c) => c.weightKg)?.weightKg ?? profile.weightKg;
    const day = leastBesideCarbs(profile, weightKg, targets);
    const meals = leastFor(toCome, keto);
    aim = raiseCarbs(aim, PREGNANCY_CARBS_G - used.carbsG, {
      proteinG: Math.max(meals.proteinG, day.proteinG - used.proteinG),
      fatG: Math.max(meals.fatG, day.fatG - used.fatG),
    });
    const short = Math.round(PREGNANCY_CARBS_G - used.carbsG - aim.carbsG);
    if (short >= 10) {
      carbNote = `Today ends about ${short} g short of ${PREGNANCY_CARBS_G} g of carbs, the least a day during pregnancy. If your clinician gave you a number, follow that one.`;
    }
  }
  const names = toCome.map((meal) => meal.slot.toLowerCase()).join(" and ");
  const yours = chosen.map((meal) => meal.title).join(" and ");
  const had = yours
    ? `What you've eaten and the ${chosen.length === 1 ? "meal" : "meals"} you chose (${yours})`
    : "What you've eaten";
  const sizeNote = floored
    ? `${
        left.calories > 0
          ? `${had} ${yours ? "leave" : "leaves"} ${left.calories} kcal of today's ${targets.calories} kcal for ${names}`
          : `${had} ${yours ? "are" : "is"} already ${-left.calories} kcal over today's ${targets.calories} kcal`
      }. That's under a sensible minimum of ${aim.calories} kcal, so the rest of today is planned at that minimum and the day ends about ${Math.round(used.calories + aim.calories - targets.calories)} kcal over target. The targets aren't cut to make up for a big meal: your weight trend already sets them.`
    : "";
  const misses = yours ? macroMisses(used, aim, targets, keto, hasKidneyDisease(profile)) : [];
  const missNote = misses.length
    ? `With ${yours} kept, today ends about ${misses.join(" and ")}.`
    : "";
  return {
    ...today,
    profile,
    trip,
    place,
    left,
    aim,
    note: [sizeNote, missNote, carbNote].filter(Boolean).join(" "),
    limits: limitsLeft(store, profile, date, intake.logged, eaten, chosen),
  };
}

/** The planned meals kept for one reason. */
const keptMeals = ({ plan, kept }: TodaysMeals, why: "eaten" | "chosen"): Meal[] =>
  kept.filter((k) => k.why === why).map((k) => plan.meals.meals[k.index]!);

/**
 * The macros the day would miss even with the replanned meals right on their aim, by the same
 * margins a day's plan is checked with. Calories over the target are said with the minimums.
 */
function macroMisses(
  used: Macros,
  aim: Macros,
  targets: Macros,
  keto: boolean,
  kidneyDisease: boolean,
): string[] {
  const over = (key: (typeof MACROS)[number]) => Math.round(used[key] + aim[key] - targets[key]);
  const misses: string[] = [];
  // With kidney disease the protein target is a level to stay near, never one to make up.
  if (kidneyDisease) {
    if (over("proteinG") > Math.max(targets.proteinG * 0.5, 15)) {
      misses.push(`${over("proteinG")} g over its protein target`);
    }
  } else if (over("proteinG") < targets.proteinG * -0.1) {
    misses.push(`${-over("proteinG")} g short of its protein target`);
  }
  if (over("carbsG") > targets.carbsG * 0.2 + (keto ? 10 : 0)) {
    misses.push(`${over("carbsG")} g over its carb target`);
  }
  if (over("fatG") > targets.fatG * 0.2) misses.push(`${over("fatG")} g over its fat target`);
  return misses;
}

/**
 * What the meals still to come aim at: what's left of the targets, held at the meals' sensible
 * minimums.
 */
function aimFor(
  left: Macros,
  targets: Targets,
  meals: Meal[],
  keto: boolean,
): { aim: Macros; floored: boolean } {
  return fitMacros(left, targets, leastFor(meals, keto), keto);
}

/** The sensible minimums of some meals together. */
function leastFor(meals: Meal[], keto: boolean): Macros {
  const floor = { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 };
  for (const meal of meals) {
    const min = isSnack(meal.slot) ? MINIMUMS.snack : MINIMUMS.meal;
    for (const key of MACROS) floor[key] += key === "carbsG" && keto ? 0 : min[key];
  }
  return floor;
}

/**
 * The aim with carbs brought up towards `carbsG` for the same calories: fat makes room first, then
 * protein, neither going under `least`.
 */
function raiseCarbs(aim: Macros, carbsG: number, least: Pick<Macros, "proteinG" | "fatG">): Macros {
  const need = 4 * (carbsG - aim.carbsG);
  if (need <= 0) return aim;
  const fromFat = Math.min(need, Math.max(0, 9 * (aim.fatG - least.fatG)));
  const fromProtein = Math.min(need - fromFat, Math.max(0, 4 * (aim.proteinG - least.proteinG)));
  return {
    calories: aim.calories,
    proteinG: Math.round(aim.proteinG - fromProtein / 4),
    carbsG: Math.round(aim.carbsG + (fromFat + fromProtein) / 4),
    fatG: Math.round(aim.fatG - fromFat / 9),
  };
}

/**
 * An aim of what's `left` of the day's `targets`, held at `floor`. The macros always add up to the
 * calories, so the model is never asked for the impossible, such as no fat at all after a greasy
 * lunch. On keto the carbs never go over what's left, so `floor` should ask for none.
 */
export function fitMacros(
  left: Macros,
  targets: Macros,
  floor: Macros,
  keto: boolean,
): { aim: Macros; floored: boolean } {
  const floored = left.calories < floor.calories;
  const calories = Math.max(left.calories, floor.calories);
  // Protein as left, but leaving room for the carb and fat minimums.
  const proteinRoom = Math.max(floor.proteinG, (calories - 4 * floor.carbsG - 9 * floor.fatG) / 4);
  const proteinG = Math.round(Math.min(Math.max(left.proteinG, floor.proteinG), proteinRoom));
  const rest = calories - 4 * proteinG;
  // Carbs and fat share the rest as what's left of them does. At the minimums, or with neither
  // left, they share it as the day's targets do.
  const fromTargets = floored || (left.carbsG <= 0 && left.fatG <= 0);
  const carbWeight = 4 * (fromTargets ? targets.carbsG : Math.max(0, left.carbsG));
  const fatWeight = 9 * (fromTargets ? targets.fatG : Math.max(0, left.fatG));
  const share = carbWeight + fatWeight > 0 ? fatWeight / (carbWeight + fatWeight) : 0.5;
  let fatEnergy = Math.min(
    Math.max(rest * share, 9 * floor.fatG),
    Math.max(9 * floor.fatG, rest - 4 * floor.carbsG),
  );
  let carbEnergy = rest - fatEnergy;
  if (keto) {
    const cap = 4 * Math.max(0, left.carbsG);
    if (carbEnergy > cap) {
      fatEnergy += carbEnergy - cap;
      carbEnergy = cap;
    }
  }
  return {
    aim: {
      calories,
      proteinG,
      carbsG: Math.max(0, Math.round(carbEnergy / 4)),
      fatG: Math.max(0, Math.round(fatEnergy / 9)),
    },
    floored,
  };
}

/** Today's budget, cooking time and drinks, less what the logged, eaten and chosen meals use. */
function limitsLeft(
  store: Store,
  profile: Profile,
  date: string,
  logs: LoggedMeal[],
  eaten: Meal[],
  chosen: Meal[],
): MealLimits {
  const settled = [...eaten, ...chosen];
  const pregnancy = medicalFlags(profile).includes("pregnancy");
  const day = mealLimits(profile, { pregnancy });
  const drinksHad =
    logs.reduce((sum, log) => sum + log.alcoholDrinks, 0) +
    settled.reduce((sum, meal) => sum + mealDrinks(meal), 0);
  const drinks = drinksLeftToday(profile, store, date, drinksHad, pregnancy);
  // A logged meal's cost isn't known, so only the planned meals come off the budget.
  const spent = settled.reduce((sum, meal) => sum + (meal.estimatedCost ?? 0), 0);
  const prep = settled.reduce((sum, meal) => sum + meal.prepMinutes, 0);
  const budget =
    day.dailyBudget === null ? null : Math.round(Math.max(0, day.dailyBudget - spent) * 100) / 100;
  return {
    ...day,
    dailyBudget: budget,
    budgetNote:
      budget !== null && spent > 0
        ? `${money(budget)} left of ${day.budgetNote} after the meals already eaten${chosen.length ? " or chosen" : ""}`
        : day.budgetNote,
    cookingMinutes: day.cookingMinutes === null ? null : Math.max(0, day.cookingMinutes - prep),
    maxDrinks: drinks.maxDrinks,
    drinkingNote: drinks.note,
  };
}

export const REBALANCE_INSTRUCTIONS = `${DIET_INSTRUCTIONS}
This time you are rebalancing a day already under way, not planning a new one. Plan only the meals in today.mealsToReplan: exactly that many, keeping their slots, each with a suggestedTime at or after today.now. The rest of the day is fixed: today.alreadyEaten lists the logged meals and the planned meals already past, and today.chosenByUser, when present, lists meals the user picked for today themselves. Never replan, replace or repeat one of those: plan round them, clear of their times.
targets is what is left of today's targets once today.alreadyEaten and today.chosenByUser are counted: aim the replanned meals together at it. The day's own targets, today.dayTargets, are not changed.
Never plan a main meal under today.minimums.mainMealCalories or a snack under today.minimums.snackCalories to make up for a big meal. Plan sensible meals and say so in the rationale; today.note, when present, explains why the day misses its targets.
The limits are what is left of today's: the cooking time, budget and drinks the eaten and chosen meals use are already taken off. Every allergy, constraint, diet style and medical rule still applies.
Reply in the same JSON shape, with only the replanned meals in "meals".`;

const macrosOf = (m: Macros) => ({
  calories: m.calories,
  proteinG: m.proteinG,
  carbsG: m.carbsG,
  fatG: m.fatG,
});

/** The diet agent's prompt for the rest of today: the usual day, rules and limits, and today so far. */
export function rebalancePrompt(day: RebalanceDay, store: Store): string {
  const { date, plan, profile } = day;
  const weekday = WEEKDAYS[parseDate(date).getDay()] ?? "";
  const from = addDays(date, -7);
  const yesterday = addDays(date, -1);
  const plans = new Map(store.plans(from, yesterday).map((p) => [p.date, p]));
  const reports = new Map(store.checkIns(from, yesterday).map((c) => [c.date, c]));
  const recent = [...new Set([...plans.keys(), ...reports.keys()])].sort().map((d) => ({
    date: d,
    plan: plans.get(d),
    checkIn: reports.get(d),
    logs: store.mealLogs(d),
  }));
  const checkIns = store.checkIns(addDays(date, -profile.historyDays), date);
  const fields = dietPromptFields(profile, {
    date,
    weekday,
    trainingDay: !plan.workout.rest,
    sessionType: plan.workout.sessionType,
    targets: { ...day.aim, why: [] },
    weightKgPerWeek: weightTrend(profile, checkIns).kgPerWeek,
    recent,
    limits: day.limits,
    history: store.history(date, MEAL_COOLDOWN_DAYS),
    ...(day.trip ? { trip: day.trip } : {}),
    ...(day.place ? { place: day.place } : {}),
  });
  const replaced = new Map(
    day.intake.planned.filter((m) => m.replacedBy).map((m) => [m.replacedBy, m.title]),
  );
  const chosen = keptMeals(day, "chosen");
  return JSON.stringify(
    {
      ...fields,
      task: `Rebalance the rest of ${weekday} ${date}: replan only the ${day.open.length} meal${day.open.length === 1 ? "" : "s"} in today.mealsToReplan, each at or after ${day.now}.`,
      targets: macrosOf(day.aim),
      today: {
        now: day.now,
        dayTargets: macrosOf(plan.meals.targets),
        alreadyEaten: [
          ...keptMeals(day, "eaten").map((meal) => ({
            title: meal.title,
            slot: meal.slot,
            at: meal.suggestedTime,
            eaten: "as planned",
            ...macrosOf(meal),
          })),
          ...day.intake.logged.map((log) => ({
            title: log.title,
            eaten: `logged, instead of ${replaced.get(log.id) ?? "nothing (an extra meal)"}`,
            ...macrosOf(log),
          })),
        ],
        ...(chosen.length
          ? {
              chosenByUser: chosen.map((meal) => ({
                title: meal.title,
                slot: meal.slot,
                ...(meal.suggestedTime ? { at: meal.suggestedTime } : {}),
                ...macrosOf(meal),
              })),
            }
          : {}),
        mealsToReplan: day.open.map((i) => {
          const meal = plan.meals.meals[i]!;
          return { slot: meal.slot, suggestedTime: meal.suggestedTime, title: meal.title };
        }),
        minimums: {
          mainMealCalories: MIN_MEAL_CALORIES,
          snackCalories: MIN_SNACK_CALORIES,
          rule: "No meal goes under these to make up for a big one.",
        },
        ...(day.note ? { note: day.note } : {}),
      },
    },
    null,
    2,
  );
}

type Replanned = Omit<MealPlan, "warnings">;

/** Checks the replanned meals like a day's plan, aimed at what's left, plus times and minimums. */
export function checkRebalance(
  raw: unknown,
  day: RebalanceDay,
  history: HistoryDay[],
): Check<Replanned> {
  const result = checkMealPlan(
    raw,
    day.profile,
    { ...day.aim, why: [] },
    day.limits,
    { date: day.date, history },
    { count: day.open.length },
  );
  if (!result.value) return result;
  const problems = [...result.problems];
  const now = minutesOfDay(day.now) ?? 0;
  const chosen = keptMeals(day, "chosen");
  for (const meal of result.value.meals) {
    const at = minutesOfDay(meal.suggestedTime);
    if (at !== null && at < now) {
      problems.push(
        `${meal.slot}: ${meal.suggestedTime} has already passed; it's ${day.now} now, so plan it for later`,
      );
    }
    for (const other of chosen) {
      const otherAt = minutesOfDay(other.suggestedTime);
      if (at === null || otherAt === null) continue;
      const gap = Math.max((at < otherAt ? meal : other).eatingMinutes, 15);
      if (Math.abs(at - otherAt) < gap) {
        problems.push(
          `${meal.slot} at ${meal.suggestedTime} overlaps ${other.title} at ${other.suggestedTime}, which the user chose; space them at least ${gap} minutes apart`,
        );
      }
    }
    const snack = isSnack(meal.slot);
    const min = snack ? MIN_SNACK_CALORIES : MIN_MEAL_CALORIES;
    if (meal.calories < min) {
      problems.push(
        `${meal.slot}: ${meal.calories} kcal is too small for a ${snack ? "snack" : "meal"}; plan at least ${min} kcal, even after a big meal`,
      );
    }
  }
  return { ...result, problems };
}

const RULE_BREAK = /^breaks the user's rules: /;

interface Pending {
  proposal: RebalanceProposal;
  /** The day as it was when the meals were rebalanced: accepting needs it unchanged. */
  fingerprint: string;
  open: number[];
  groceryList: string[];
}

/**
 * Each person's rebalance waiting for an answer, held by their planner, which the server keeps
 * for them across requests (a signed-in person's store is read afresh from disk each time). In
 * memory only: nothing is saved until it's accepted.
 */
const PENDING = new WeakMap<Planner, Pending>();

/** The parts of a logged meal a rebalance counts. A new name or sodium figure changes none. */
const countedMeal = (log: LoggedMeal): CountedMeal => ({
  id: log.id,
  ...macrosOf(log),
  alcoholDrinks: log.alcoholDrinks,
});

function fingerprint(store: Store, date: string): string {
  const plan = planNow(store, date);
  return JSON.stringify([
    plan?.createdAt,
    plan ? macrosOf(plan.meals.targets) : null,
    // When a meal was swapped in tells it from one of the same name.
    plan?.meals.meals.map((meal) => [meal.title, meal.swap?.at]),
    store.mealLogs(date).map(countedMeal),
  ]);
}

/**
 * Asks the diet agent to replan the meals still to come today. Nothing is saved: the person sees
 * the rebalanced meals and accepts or discards them.
 */
export async function proposeRebalance(
  planner: Planner,
  store: Store,
  now: Date,
  options: { progress?: Progress } = {},
): Promise<RebalanceProposal> {
  const progress = options.progress ?? (() => {});
  const day = rebalanceDay(store, now);
  // Taken before asking: a meal corrected while the coach is writing makes the answer out of date.
  const asked = fingerprint(store, day.date);
  const history = store.history(day.date, MEAL_COOLDOWN_DAYS);
  const { value, problems, model } = await askChecked(
    planner.asker,
    rebalancePrompt(day, store),
    { instructions: REBALANCE_INSTRUCTIONS, task: "diet-rebalance" },
    (raw) => checkRebalance(raw, day, history),
    progressOf("rebalance", progress),
  );
  if (value.meals.length !== day.open.length) {
    throw new RebalanceError("The coach couldn't replan the meals still to come. Try again.", 502);
  }
  const proposal: RebalanceProposal = {
    id: randomUUID(),
    date: day.date,
    createdAt: now.toISOString(),
    model,
    now: day.now,
    replaces: day.open.map((i) => {
      const meal = day.plan.meals.meals[i]!;
      return { slot: meal.slot, title: meal.title };
    }),
    keeps: keptMeals(day, "chosen").map(({ slot, title }) => ({ slot, title })),
    left: day.left,
    aim: day.aim,
    note: day.note,
    meals: value.meals,
    rationale: value.rationale,
    warnings: planWarnings(day.profile, value),
    // Macro misses show in the preview's totals and the day's bars, so they aren't listed again.
    issues: problems.filter((p) => !MACRO_MISS.test(p) && !RULE_BREAK.test(p)),
  };
  PENDING.set(planner, {
    proposal,
    fingerprint: asked,
    open: day.open,
    groceryList: value.groceryList,
  });
  return proposal;
}

/** Drops a rebalance the person doesn't want. True when there was one to drop. */
export function discardRebalance(planner: Planner, id: string): boolean {
  if (PENDING.get(planner)?.proposal.id !== id) return false;
  PENDING.delete(planner);
  return true;
}

export const limitsOf = (g: MealLimits): MealLimits => ({
  dailyBudget: g.dailyBudget,
  budgetNote: g.budgetNote,
  cookingMinutes: g.cookingMinutes,
  eatingMinutes: g.eatingMinutes,
  maxDrinks: g.maxDrinks,
  drinkingNote: g.drinkingNote,
});

/**
 * Saves an accepted rebalance: the rebalanced meals take the place of the meals still to come.
 * The logged and eaten meals and the ones the person chose stay as they were, and so do the day's
 * targets, unless the profile has changed them: then the day keeps the ones these meals were aimed at.
 */
export function acceptRebalance(planner: Planner, store: Store, id: string, now: Date): DayPlan {
  const pending = PENDING.get(planner);
  if (!pending || pending.proposal.id !== id) {
    throw new RebalanceError("Those rebalanced meals are no longer available. Rebalance again.");
  }
  const { proposal } = pending;
  const plan = planNow(store, proposal.date);
  const profile = store.profile;
  if (
    !plan ||
    !profile ||
    proposal.date !== isoDate(now) ||
    fingerprint(store, proposal.date) !== pending.fingerprint
  ) {
    PENDING.delete(planner);
    throw new RebalanceError(
      "Today has changed since these meals were rebalanced: a meal was logged, corrected or removed, a planned meal was changed, the plan was rebuilt, your targets changed, or the day is over. Rebalance again.",
    );
  }
  const open = new Set(pending.open);
  const at = (meal: Meal) => minutesOfDay(meal.suggestedTime) ?? Number.POSITIVE_INFINITY;
  const meals = [...plan.meals.meals.filter((_, i) => !open.has(i)), ...proposal.meals].sort(
    (a, b) => at(a) - at(b),
  );
  const groceryList = [...new Set([...plan.meals.groceryList, ...pending.groceryList])];
  const limits = plan.meals.guidance ? limitsOf(plan.meals.guidance) : mealLimits(profile);
  const logs = store.mealLogs(proposal.date);
  const saved: DayPlan = {
    ...plan,
    meals: {
      ...plan.meals,
      meals,
      groceryList,
      warnings: planWarnings(profile, { meals, groceryList }),
      issues: proposal.issues,
      guidance: mealGuidance(meals, limits),
      rebalanced: {
        at: now.toISOString(),
        model: proposal.model,
        forLogs: logs.map((log) => log.id),
        forNumbers: logs.map(countedMeal),
        replaced: proposal.replaces.map((meal) => meal.title),
        note: proposal.note,
        rationale: proposal.rationale,
      },
    },
  };
  delete saved.meals.targetsNote;
  store.savePlan(saved);
  PENDING.delete(planner);
  return saved;
}

/**
 * The meals a rebalance would replan, when today has a logged meal that no accepted rebalance
 * took into account, or whose numbers were corrected since. Null when there's nothing to offer.
 */
export function rebalanceOffer(
  store: StoreReads,
  now: Date,
): { mealsToCome: { slot: string; title: string }[] } | null {
  let today: TodaysMeals;
  try {
    today = todaysMeals(store, now);
  } catch (error) {
    if (error instanceof RebalanceError) return null;
    throw error;
  }
  const { forLogs = [], forNumbers = [] } = today.plan.meals.rebalanced ?? {};
  const settled = (log: LoggedMeal) => {
    if (!forLogs.includes(log.id)) return false;
    // Plans rebalanced before the numbers were saved have none to compare.
    const then = forNumbers.find((meal) => meal.id === log.id);
    return (
      !then ||
      (then.alcoholDrinks === log.alcoholDrinks && MACROS.every((key) => then[key] === log[key]))
    );
  };
  if (today.intake.logged.every(settled)) return null;
  return {
    mealsToCome: today.open.map((i) => {
      const meal = today.plan.meals.meals[i]!;
      return { slot: meal.slot, title: meal.title };
    }),
  };
}
