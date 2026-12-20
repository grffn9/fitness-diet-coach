import type {
  BudgetPeriod,
  CheckIn,
  Constraint,
  DietStyle,
  DrinkingLevel,
  ExternalWorkout,
  HistoryDay,
  Meal,
  MealGuidance,
  MealLimits,
  Profile,
  Targets,
} from "./types.ts";
import { addDays } from "./training.ts";
import { COACH_DECIDES } from "./types.ts";

const ACTIVITY: Record<Profile["activityLevel"], number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
};

const GOAL_ADJUST: Record<Profile["goal"], number> = {
  lose_fat: -0.2,
  build_muscle: 0.1,
  strength: 0.05,
  recomposition: -0.05,
  endurance: 0,
  general_health: 0,
};

const PROTEIN_PER_KG: Record<Profile["goal"], number> = {
  lose_fat: 2.0,
  build_muscle: 1.8,
  strength: 1.8,
  recomposition: 2.0,
  endurance: 1.4,
  general_health: 1.2,
};

// Approximate gross METs within the light, moderate and vigorous bands of the Adult Compendium.
// Subtract resting energy because the baseline target already includes it.
const WORKOUT_METS: Record<ExternalWorkout["intensity"], number> = {
  low: 2.5,
  moderate: 4,
  high: 7,
};

function externalWorkoutCalories(date: string, checkIns: CheckIn[], weightKg: number): number {
  const yesterday = addDays(date, -1);
  return checkIns.reduce((total, checkIn) => {
    if (checkIn.date !== date && checkIn.date !== yesterday) return total;
    const netCalories = (checkIn.externalWorkouts ?? []).reduce(
      (sum, workout) =>
        sum + (WORKOUT_METS[workout.intensity] - 1) * weightKg * (workout.durationMinutes / 60),
      0,
    );
    // Leave a share for next-day refuelling, including plans built after an evening workout.
    return total + netCalories * (checkIn.date === date ? 0.75 : 0.25);
  }, 0);
}

/** Mifflin-St Jeor resting energy, kcal per day. "other" uses the midpoint of the two. */
export function bmr(profile: Pick<Profile, "sex" | "age" | "heightCm">, weightKg: number): number {
  const base = 10 * weightKg + 6.25 * profile.heightCm - 5 * profile.age;
  const offset = profile.sex === "male" ? 5 : profile.sex === "female" ? -161 : -78;
  return base + offset;
}

export interface WeightTrend {
  /** kg per week, negative when losing. null when there is too little data. */
  kgPerWeek: number | null;
  latestKg: number;
  points: { date: string; kg: number }[];
}

/** Least-squares slope of the weigh-ins, needing 3+ of them over 7+ days. */
export function weightTrend(profile: Profile, checkIns: CheckIn[]): WeightTrend {
  const points = checkIns
    .flatMap((c) => (c.weightKg ? [{ date: c.date, kg: c.weightKg }] : []))
    .sort((a, b) => a.date.localeCompare(b.date));
  const latestKg = points.at(-1)?.kg ?? profile.weightKg;
  if (points.length < 3) return { kgPerWeek: null, latestKg, points };
  const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
  const xs = points.map((p) => day(p.date));
  const span = (xs.at(-1) ?? 0) - (xs[0] ?? 0);
  if (span < 7) return { kgPerWeek: null, latestKg, points };
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = points.reduce((a, p) => a + p.kg, 0) / points.length;
  let num = 0;
  let den = 0;
  points.forEach((p, i) => {
    const dx = (xs[i] ?? 0) - mx;
    num += dx * (p.kg - my);
    den += dx * dx;
  });
  return { kgPerWeek: den ? Math.round((num / den) * 7 * 100) / 100 : null, latestKg, points };
}

/**
 * Daily calorie and macro targets from the profile, adjusted by the recent weight trend:
 * a stalled cut or bulk moves 150 kcal, and losing or gaining too fast moves it back.
 */
export function dailyTargets(
  profile: Profile,
  checkIns: CheckIn[],
  options: {
    trainingDay: boolean;
    deferredRecovery?: boolean;
    pregnancy?: boolean;
    date?: string;
  } = { trainingDay: true },
): Targets {
  const trend = weightTrend(profile, checkIns);
  const weight = trend.latestKg;
  const why: string[] = [];
  const tdee = bmr(profile, weight) * ACTIVITY[profile.activityLevel];
  let adjust = GOAL_ADJUST[profile.goal];
  if (options.pregnancy && adjust < 0) {
    adjust = 0;
    why.push("No calorie deficit during pregnancy.");
  }
  let calories = tdee * (1 + adjust);
  why.push(
    `Maintenance about ${Math.round(tdee)} kcal (Mifflin-St Jeor × ${profile.activityLevel} activity), ${
      adjust === 0 ? "no adjustment" : `${adjust > 0 ? "+" : ""}${Math.round(adjust * 100)}%`
    } for your goal.`,
  );

  const rate = trend.kgPerWeek;
  if (rate !== null) {
    const pct = (rate / weight) * 100;
    if (profile.goal === "lose_fat" || profile.goal === "recomposition") {
      if (rate > -0.1 && profile.goal === "lose_fat") {
        calories -= 150;
        why.push(`Weight is flat (${rate} kg/week) over recent weeks: −150 kcal.`);
      } else if (pct < -1) {
        calories += 150;
        why.push(`Losing over 1% a week (${rate} kg/week): +150 kcal to protect muscle.`);
      }
    } else if (profile.goal === "build_muscle" || profile.goal === "strength") {
      if (rate < 0.05) {
        calories += 150;
        why.push(`Weight isn't rising (${rate} kg/week): +150 kcal.`);
      } else if (pct > 0.5) {
        calories -= 100;
        why.push(`Gaining over 0.5% a week (${rate} kg/week): −100 kcal to limit fat gain.`);
      }
    }
  }

  const estimate = options.date
    ? Math.round(externalWorkoutCalories(options.date, checkIns, weight))
    : 0;

  if (options.trainingDay) {
    calories += 100;
    why.push("Training day: +100 kcal, mostly carbs.");
  } else if (options.deferredRecovery && estimate > 0) {
    why.push(
      "Recovery day after logged external workouts: holding baseline calories to support recovery.",
    );
  } else {
    calories -= 100;
    why.push("Rest day: −100 kcal.");
  }

  const floor = Math.max(bmr(profile, weight), profile.sex === "male" ? 1500 : 1200);
  if (calories < floor) {
    calories = floor;
    why.push(`Held at a floor of ${Math.round(floor)} kcal.`);
  }

  if (estimate > 0) {
    const extra = Math.min(estimate, Math.round(tdee / 2));
    calories += extra;
    why.push(
      `Logged external workouts: +${extra} kcal of estimated extra energy (75% on the activity day, 25% the next day)${extra < estimate ? ", limited to half your estimated maintenance calories" : ""}.`,
    );
  }

  const heightM = profile.heightCm / 100;
  const bmi = weight / (heightM * heightM);
  const proteinBasis = bmi > 30 ? 25 * heightM * heightM : weight;
  const proteinG = Math.round(PROTEIN_PER_KG[profile.goal] * proteinBasis);
  const fatShare = profile.dietStyle === "keto" ? 0.7 : 0.28;
  const fatG = Math.round((calories * fatShare) / 9);
  const carbsG =
    profile.dietStyle === "keto"
      ? 25
      : Math.max(0, Math.round((calories - proteinG * 4 - fatG * 9) / 4));
  calories = Math.round(calories / 10) * 10;
  return { calories, proteinG, carbsG, fatG, why };
}

interface Rule {
  label: string;
  /** Phrases that look forbidden but aren't, removed before forbid is tested. */
  allow?: RegExp;
  forbid: RegExp;
}

const MEAT =
  /\b(chicken|beef|pork|lamb|turkey|veal|duck|venison|bison|goat|bacon|ham|prosciutto|pancetta|salami|pepperoni|chorizo|sausages?|meatballs?|steak|mince|jerky|gelatin|lard)\b/;
const FISH =
  /\b(fish|salmon|tuna|cod|tilapia|sardines?|anchov(y|ies)|trout|mackerel|halibut|haddock|snapper|bass|fish sauce)\b/;
const SHELLFISH =
  /\b(shrimp|prawns?|crab|lobster|scallops?|clams?|mussels?|oysters?|crawfish|crayfish)\b/;
const DAIRY =
  /\b(milk|cheese|butter|cream|yogh?urt|whey|casein|ghee|kefir|parmesan|mozzarella|feta|ricotta|paneer|cheddar|brie|halloumi|custard|ice cream)\b/;
const EGG = /\b(eggs?|egg whites?|mayo|mayonnaise|meringue|aioli)\b/;
const PLANT_ALLOW =
  /\b(vegan|plant[- ]based|meatless|vegetarian|beyond|impossible|veggie|mushroom|jackfruit|cauliflower|tofu)[- ]\w+|\b(vegetable|veggie|mushroom) (broth|stock)\b/g;
const DAIRY_ALLOW =
  /\b(dairy[- ]free|vegan|plant[- ]based|lactose[- ]free|oat|almond|soy|coconut|cashew|rice|hemp|pea) (milk|cheese|butter|cream|yogh?urt|ice cream)\b|\b(peanut|almond|cashew|nut|sunflower|seed|apple|cocoa|shea|pumpkin seed) butter\b|\bbutter (beans?|lettuce|squash)\b|\bcoconut cream\b|\bcream of tartar\b/g;

const CONSTRAINT_RULES: Record<Constraint, Rule> = {
  gluten_free: {
    label: "gluten",
    allow:
      /\b(gluten[- ]free|gf|rice|almond|coconut|corn|chickpea|lentil|buckwheat|tapioca|cassava|oat|potato|soba \(100% buckwheat\)) (flour|pasta|noodles|tortillas?|bread|wraps?|crackers|breadcrumbs|panko)\b|\bcorn tortillas?\b|\btamari\b|\bgluten[- ]free [\w-]+/g,
    forbid:
      /\b(wheat|barley|rye|spelt|farro|bulgur|couscous|seitan|semolina|durum|flour|bread|breadcrumbs|panko|pasta|spaghetti|penne|macaroni|lasagna|noodles|ramen|udon|orzo|tortillas?|pita|bagels?|croissants?|muffins?|crackers|beer|malt|soy sauce|wraps?|naan|brioche|pastry|pancakes?|waffles?)\b/,
  },
  dairy_free: { label: "dairy", allow: DAIRY_ALLOW, forbid: DAIRY },
  nut_free: {
    label: "tree nuts",
    allow: /\b(nut[- ]free|coconut|nutmeg|butternut|water chestnuts?|nutritional yeast)\b/g,
    forbid:
      /\b(almonds?|walnuts?|cashews?|pecans?|pistachios?|hazelnuts?|macadamias?|brazil nuts?|pine nuts?|nuts|nut butter|pesto|marzipan|praline|nutella)\b/,
  },
  peanut_free: {
    label: "peanuts",
    allow: /\bpeanut[- ]free\b/g,
    forbid: /\b(peanuts?|peanut butter|satay|groundnuts?)\b/,
  },
  egg_free: {
    label: "egg",
    allow: /\b(egg[- ]free|vegan (mayo|mayonnaise|aioli)|flax eggs?|chia eggs?)\b/g,
    forbid: EGG,
  },
  soy_free: {
    label: "soy",
    allow: /\bsoy[- ]free\b|\bcoconut aminos\b/g,
    forbid: /\b(soy|soya|tofu|tempeh|edamame|miso|tamari|soy sauce|soybeans?|soy milk)\b/,
  },
  shellfish_free: { label: "shellfish", forbid: SHELLFISH },
  fish_free: { label: "fish", forbid: FISH },
  pork_free: {
    label: "pork",
    allow: /\b(turkey|chicken|beef|veggie|vegan|plant[- ]based) (bacon|ham|sausages?|pepperoni)\b/g,
    forbid: /\b(pork|bacon|ham|prosciutto|pancetta|salami|pepperoni|chorizo|lard)\b/,
  },
  low_sodium: {
    label: "high sodium",
    allow: /\b(low[- ]sodium|reduced[- ]sodium|no[- ]salt[- ]added) [\w ]+/g,
    forbid:
      /\b(soy sauce|bacon|ham|salami|pepperoni|prosciutto|bouillon|stock cubes?|instant noodles|pickles?|feta|anchov(y|ies)|deli meat)\b/,
  },
  low_fodmap: {
    label: "high FODMAP",
    allow: /\b(garlic[- ]infused oil|green beans|lactose[- ]free \w+|green onion tops|chives)\b/g,
    forbid:
      /\b(garlic|onions?|shallots?|apples?|pears?|mango|watermelon|honey|beans|lentils|chickpeas|cauliflower|mushrooms?|cashews?|pistachios?|inulin|agave)\b/,
  },
  halal: {
    label: "not halal",
    allow: /\b(turkey|chicken|beef|veggie|vegan) (bacon|ham|sausages?)\b|\bhalal [\w ]+/g,
    forbid:
      /\b(pork|bacon|ham|prosciutto|pancetta|salami|pepperoni|lard|gelatin|wine|beer|rum|bourbon|sake|mirin)\b/,
  },
  kosher: {
    label: "not kosher",
    allow: /\b(turkey|chicken|beef|veggie|vegan) (bacon|ham|sausages?)\b|\bkosher [\w ]+/g,
    forbid:
      /\b(pork|bacon|ham|prosciutto|pancetta|salami|lard|shrimp|prawns?|crab|lobster|scallops?|clams?|mussels?|oysters?)\b/,
  },
};

const VEG_FORBID = new RegExp(`${MEAT.source}|${FISH.source}|${SHELLFISH.source}`);

const STYLE_RULES: Partial<Record<DietStyle, Rule[]>> = {
  vegetarian: [{ label: "not vegetarian", allow: PLANT_ALLOW, forbid: VEG_FORBID }],
  vegan: [
    { label: "not vegan", allow: PLANT_ALLOW, forbid: VEG_FORBID },
    { label: "not vegan", allow: DAIRY_ALLOW, forbid: DAIRY },
    { label: "not vegan", allow: /\b(vegan|flax|chia) (mayo|mayonnaise|eggs?)\b/g, forbid: EGG },
    { label: "not vegan", forbid: /\b(honey)\b/ },
  ],
  pescatarian: [{ label: "not pescatarian", allow: PLANT_ALLOW, forbid: MEAT }],
  keto: [
    {
      label: "not keto",
      allow:
        /\b(cauliflower|broccoli|konjac|shirataki) (rice|pasta|noodles)\b|\b(almond|coconut) flour\b|\bsugar[- ]free [\w ]+|\bzucchini noodles\b/g,
      forbid:
        /\b(rice|pasta|bread|potato(es)?|oats|oatmeal|sugar|flour|tortillas?|quinoa|beans|lentils|banana|honey|maple syrup|noodles|cereal)\b/,
    },
  ],
  paleo: [
    {
      label: "not paleo",
      allow: DAIRY_ALLOW,
      forbid:
        /\b(wheat|rice|oats|bread|pasta|quinoa|beans|lentils|chickpeas|peanuts?|tofu|soy|sugar|milk|cheese|yogh?urt)\b/,
    },
  ],
};

/** Splits a free-text list like "shellfish, kiwi; sesame" into terms. */
export function terms(text: string): string[] {
  return text
    .split(/[,;\n]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Rules for the user's constraints, diet style, allergies and dislikes. */
export function dietRules(profile: Profile): Rule[] {
  const rules: Rule[] = profile.constraints.map((c) => CONSTRAINT_RULES[c]);
  rules.push(...(STYLE_RULES[profile.dietStyle] ?? []));
  for (const allergy of terms(profile.allergies)) {
    rules.push({
      label: `allergy: ${allergy}`,
      allow: new RegExp(`\\b${escape(allergy)}[- ]free\\b`, "g"),
      forbid: new RegExp(`\\b${escape(allergy)}`),
    });
  }
  for (const dislike of terms(profile.dislikes)) {
    rules.push({ label: `dislike: ${dislike}`, forbid: new RegExp(`\\b${escape(dislike)}`) });
  }
  return rules;
}

/**
 * Checks each meal's title and ingredients against the user's rules. Returns one line per
 * problem, such as "Lunch: 'whole wheat wrap' (gluten)". Empty means nothing was found.
 */
export function checkMeals(profile: Profile, meals: Meal[]): string[] {
  const rules = dietRules(profile);
  const problems: string[] = [];
  for (const meal of meals) {
    for (const item of [meal.title, ...meal.ingredients]) {
      const text = item.toLowerCase();
      const hits = rules.filter((rule) => {
        const cleaned = rule.allow ? text.replace(rule.allow, " ") : text;
        return rule.forbid.test(cleaned);
      });
      const labels = [...new Set(hits.map((rule) => rule.label))];
      if (labels.length) problems.push(`${meal.slot}: '${item}' (${labels.join(", ")})`);
    }
  }
  return [...new Set(problems)];
}

const BUDGET_DAYS: Record<BudgetPeriod, number> = { daily: 1, weekly: 7, monthly: 365 / 12 };

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** The profile's food budget as a daily amount, with how it was worked out. Null when unset. */
export function dailyFoodBudget(profile: Pick<Profile, "foodBudgetAmount" | "foodBudgetPeriod">): {
  amount: number | null;
  note: string;
} {
  const amount = profile.foodBudgetAmount;
  if (amount === null || amount === undefined || !(amount > 0)) return { amount: null, note: "" };
  const period = profile.foodBudgetPeriod ?? "weekly";
  const daily = Math.round((amount / BUDGET_DAYS[period]) * 100) / 100;
  const note =
    period === "daily"
      ? `${money(amount)} a day`
      : `${money(amount)} ${period} ÷ ${period === "weekly" ? "7" : "30.4"} days`;
  return { amount: daily, note };
}

/** Weekly drinks assumed for a drinking level when the user gave no number of their own. */
const LEVEL_DRINKS_PER_WEEK: Record<DrinkingLevel, number> = {
  none: 0,
  occasional: 2,
  moderate: 7,
  regular: 14,
};

/**
 * Most standard alcoholic drinks today's meals may include: none for non-drinkers and during
 * pregnancy, otherwise what is left of the weekly amount after the last six days' plans, capped
 * at the usual daily guideline (2 for men, 1 otherwise).
 */
export function drinkingAllowance(
  profile: Pick<Profile, "drinkingLevel" | "drinksPerWeek" | "sex">,
  options: { pregnancy?: boolean; recentDrinks?: number } = {},
): { maxDrinks: number; note: string } {
  const level = profile.drinkingLevel ?? "none";
  if (level === "none") return { maxDrinks: 0, note: "No alcohol: you don't drink." };
  if (options.pregnancy) return { maxDrinks: 0, note: "No alcohol during pregnancy." };
  const weekly = profile.drinksPerWeek ?? LEVEL_DRINKS_PER_WEEK[level];
  const source =
    profile.drinksPerWeek === null || profile.drinksPerWeek === undefined
      ? `about ${weekly} a week for ${level} drinking`
      : `your ${weekly} a week`;
  if (weekly <= 0) return { maxDrinks: 0, note: `No alcohol: ${source}.` };
  const dailyCap = profile.sex === "male" ? 2 : 1;
  const recent = Math.max(0, options.recentDrinks ?? 0);
  const left = Math.max(0, weekly - recent);
  const maxDrinks = Math.min(dailyCap, Math.floor(left));
  const used = recent ? `, ${recent} already planned in the last 6 days` : "";
  return {
    maxDrinks,
    note:
      maxDrinks === 0
        ? `No alcohol today: ${source}${used}.`
        : `Up to ${maxDrinks} standard drink${maxDrinks === 1 ? "" : "s"} today (${source}${used}, at most ${dailyCap} a day), counted in the calories.`,
  };
}

/** The day's food budget, cooking and eating time, and drinking limits from the profile. */
export function mealLimits(
  profile: Profile,
  options: { pregnancy?: boolean; recentDrinks?: number } = {},
): MealLimits {
  const budget = dailyFoodBudget(profile);
  const drinking = drinkingAllowance(profile, options);
  return {
    dailyBudget: budget.amount,
    budgetNote: budget.note,
    cookingMinutes: profile.cookingMinutes === COACH_DECIDES ? null : profile.cookingMinutes,
    eatingMinutes: profile.eatingMinutes === COACH_DECIDES ? null : profile.eatingMinutes,
    maxDrinks: drinking.maxDrinks,
    drinkingNote: drinking.note,
  };
}

const ALCOHOL =
  /\b(alcohol|alcoholic|beers?|wines?|ales?|lagers?|stouts?|ipas?|ciders?|vodka|gin|rum|whiske?y|bourbon|scotch|tequila|mezcal|brandy|cognac|sake|soju|mirin|liqueurs?|prosecco|champagne|cava|cocktails?|margaritas?|sangria|spritz|mimosas?|hard seltzers?|sherry|vermouth|marsala)\b/;
const ALCOHOL_ALLOW =
  /(\b(non[- ]?alcoholic|alcohol[- ]free|zero[- ]proof|de-?alcoholi[sz]ed)|\b0\.0%?)[\w ]*|\b(no|without|skip|avoid) (alcohol|beer|wine)\b|\b(red wine|white wine|rice wine|wine|cider|sherry|malt|beer) vinegar\b|\bginger (ale|beer)\b|\broot beer\b|\bvanilla extract\b/g;

/** True when the text names an alcoholic drink or ingredient, ignoring alcohol-free swaps. */
export function mentionsAlcohol(text: string): boolean {
  return ALCOHOL.test(text.toLowerCase().replace(ALCOHOL_ALLOW, " "));
}

/** Standard drinks a meal counts for: its own count, or 1 when its drink is alcoholic. */
export function mealDrinks(meal: Pick<Meal, "alcoholDrinks" | "drink">): number {
  const counted = Number.isFinite(meal.alcoholDrinks) ? Math.max(0, meal.alcoholDrinks) : 0;
  return Math.max(counted, meal.drink && mentionsAlcohol(meal.drink) ? 1 : 0);
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Minutes after midnight for an "HH:MM" time, or null when it isn't one. */
export function minutesOfDay(time: string): number | null {
  const match = TIME.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** A meal needs a step-by-step recipe when it takes more than a few minutes to make. */
export function needsRecipe(meal: Pick<Meal, "prepMinutes">): boolean {
  return meal.prepMinutes > 5;
}

/** The meals' totals against the day's limits. */
export function mealGuidance(meals: Meal[], limits: MealLimits): MealGuidance {
  const costs = meals.map((m) => m.estimatedCost);
  const estimatedCost =
    meals.length && costs.every((c): c is number => typeof c === "number")
      ? Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100
      : null;
  return {
    ...limits,
    estimatedCost,
    totalPrepMinutes: meals.reduce((sum, m) => sum + m.prepMinutes, 0),
    drinks: meals.reduce((sum, m) => sum + mealDrinks(m), 0),
  };
}

/**
 * Checks a day's meals against the calorie and macro targets and the user's budget, cooking and
 * eating time, drinking limit, eating times and recipes. Returns one line per problem, worded
 * for the model to fix. Empty means the plan fits.
 */
export function checkMealLimits(
  profile: Pick<Profile, "dietStyle">,
  meals: Meal[],
  targets: Targets,
  limits: MealLimits,
): string[] {
  const problems: string[] = [];
  if (!meals.length) return problems;
  const total = (key: "calories" | "proteinG" | "carbsG" | "fatG") =>
    meals.reduce((sum, m) => sum + m[key], 0);

  const calories = total("calories");
  if (Math.abs(calories - targets.calories) / targets.calories > 0.1) {
    problems.push(`meals add up to ${calories} kcal but the target is ${targets.calories} kcal`);
  }
  const protein = total("proteinG");
  if (protein < targets.proteinG * 0.9) {
    problems.push(`meals have ${protein} g protein but the target is ${targets.proteinG} g`);
  }
  const carbs = total("carbsG");
  const keto = profile.dietStyle === "keto";
  if (carbs > targets.carbsG * 1.2 + (keto ? 10 : 0) || (!keto && carbs < targets.carbsG * 0.8)) {
    problems.push(`meals have ${carbs} g carbs but the target is ${targets.carbsG} g`);
  }
  const fat = total("fatG");
  if (targets.fatG && Math.abs(fat - targets.fatG) / targets.fatG > 0.2) {
    problems.push(`meals have ${fat} g fat but the target is ${targets.fatG} g`);
  }

  // Eating times: valid, and far enough apart that no meal runs into the next.
  const timed: { meal: Meal; at: number }[] = [];
  for (const meal of meals) {
    const at = minutesOfDay(meal.suggestedTime);
    if (at === null) {
      problems.push(
        `${meal.slot}: suggestedTime ${meal.suggestedTime ? `'${meal.suggestedTime}' ` : ""}must be a 24-hour time like "07:30"`,
      );
    } else timed.push({ meal, at });
  }
  timed.sort((a, b) => a.at - b.at);
  for (let i = 1; i < timed.length; i++) {
    const prev = timed[i - 1];
    const next = timed[i];
    if (!prev || !next) continue;
    const gap = Math.max(prev.meal.eatingMinutes, 15);
    if (next.at - prev.at < gap) {
      problems.push(
        `${prev.meal.slot} at ${prev.meal.suggestedTime} and ${next.meal.slot} at ${next.meal.suggestedTime} overlap; space them at least ${gap} minutes apart`,
      );
    }
  }

  // Recipes for anything that takes real preparation.
  for (const meal of meals) {
    if (needsRecipe(meal) && meal.recipe.length < 2) {
      problems.push(
        `${meal.slot}: '${meal.title}' takes ${meal.prepMinutes} min to make but has no step-by-step recipe; add the steps`,
      );
    }
  }

  // Cooking and eating time.
  const prep = meals.reduce((sum, m) => sum + m.prepMinutes, 0);
  if (limits.cookingMinutes !== null && prep > limits.cookingMinutes) {
    problems.push(
      `meals take ${prep} min to prepare but the cooking limit is ${limits.cookingMinutes} min a day`,
    );
  }
  for (const meal of meals) {
    if (limits.eatingMinutes !== null && meal.eatingMinutes > limits.eatingMinutes) {
      problems.push(
        `${meal.slot}: takes ${meal.eatingMinutes} min to eat but the limit is ${limits.eatingMinutes} min a meal`,
      );
    }
  }

  // Food budget.
  if (limits.dailyBudget !== null) {
    const missing = meals.filter((m) => m.estimatedCost === null);
    for (const meal of missing) {
      problems.push(`${meal.slot}: estimatedCost is missing; estimate the ingredients' cost`);
    }
    if (!missing.length) {
      const cost = meals.reduce((sum, m) => sum + (m.estimatedCost ?? 0), 0);
      if (cost > limits.dailyBudget * 1.05) {
        problems.push(
          `meals cost about ${money(cost)} but the food budget is ${money(limits.dailyBudget)} a day`,
        );
      }
    }
  }

  // Drinking.
  if (limits.maxDrinks === 0) {
    for (const meal of meals) {
      for (const item of [meal.title, ...meal.ingredients, meal.drink]) {
        if (item && mentionsAlcohol(item)) {
          problems.push(`${meal.slot}: '${item}' has alcohol. ${limits.drinkingNote}`);
        }
      }
      if (meal.alcoholDrinks > 0 && !(meal.drink && mentionsAlcohol(meal.drink))) {
        problems.push(`${meal.slot}: alcoholDrinks must be 0. ${limits.drinkingNote}`);
      }
    }
  } else {
    const drinks = meals.reduce((sum, m) => sum + mealDrinks(m), 0);
    if (drinks > limits.maxDrinks) {
      problems.push(
        `meals have ${drinks} alcoholic drinks but the limit today is ${limits.maxDrinks}`,
      );
    }
  }
  return [...new Set(problems)];
}

/** Days an identical main meal must stay off the plan after it was last planned. */
export const MEAL_COOLDOWN_DAYS = 3;

/** A meal title reduced to letters and digits, so "Chicken & Rice Bowl" matches "chicken rice bowl". */
export function mealKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Problems for main meals (everything but snacks) that match one planned in the previous
 * MEAL_COOLDOWN_DAYS days, worded for the model to fix. `history` is oldest first.
 */
export function checkMealCooldown(
  meals: Pick<Meal, "slot" | "title">[],
  history: Pick<HistoryDay, "date" | "mainMeals">[],
  date: string,
): string[] {
  const recent = new Map<string, string>();
  for (const day of history) {
    if (day.date >= date || daysBetween(day.date, date) > MEAL_COOLDOWN_DAYS) continue;
    for (const title of day.mainMeals) recent.set(mealKey(title), day.date);
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const meal of meals) {
    if (/snack/i.test(meal.slot)) continue;
    const key = mealKey(meal.title);
    const last = recent.get(key);
    if (key && last && !seen.has(key)) {
      seen.add(key);
      problems.push(
        `"${meal.title}" was already planned on ${last}; no identical main meal within ${MEAL_COOLDOWN_DAYS} days. Replace it with a different meal.`,
      );
    }
  }
  return problems;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
