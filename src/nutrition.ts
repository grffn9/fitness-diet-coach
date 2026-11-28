import type { CheckIn, Constraint, DietStyle, Meal, Profile, Targets } from "./types.ts";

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
  options: { trainingDay: boolean; pregnancy?: boolean } = { trainingDay: true },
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

  if (options.trainingDay) {
    calories += 100;
    why.push("Training day: +100 kcal, mostly carbs.");
  } else {
    calories -= 100;
    why.push("Rest day: −100 kcal.");
  }

  const floor = Math.max(bmr(profile, weight), profile.sex === "male" ? 1500 : 1200);
  if (calories < floor) {
    calories = floor;
    why.push(`Held at a floor of ${Math.round(floor)} kcal.`);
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
