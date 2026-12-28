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
import { type MealWords, PREGNANCY_RULES, uncookedRules } from "./pregnancy-food.ts";
import { pregnancyCalories } from "./pregnancy-calories.ts";
import { addDays, medicalFlags } from "./training.ts";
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

/**
 * With kidney disease the goal doesn't set protein: this general adult intake does, as a careful
 * figure until the person's clinician gives one.
 */
const KIDNEY_PROTEIN_PER_KG = 0.8;

export const hasKidneyDisease = (profile: Profile): boolean =>
  medicalFlags(profile).includes("kidney_disease");

const isPregnant = (profile: Profile): boolean => medicalFlags(profile).includes("pregnancy");

/** Grams of carbs a day on keto. */
const KETO_CARBS_G = 25;

/** The least grams of carbs in any day's target during pregnancy, whatever the diet or goal. */
export const PREGNANCY_CARBS_G = 175;

/**
 * The least protein and fat a day in pregnancy that make room for the least carbs: the general
 * health amount of protein, or the day's own when that's lower, as with kidney disease, and a
 * fifth of the calories from fat.
 */
export function leastBesideCarbs(
  profile: Profile,
  weightKg: number,
  targets: { calories: number; proteinG: number },
): { proteinG: number; fatG: number } {
  const general = Math.round(PROTEIN_PER_KG.general_health * proteinBasisKg(profile, weightKg));
  return {
    proteinG: Math.min(targets.proteinG, general),
    fatG: (targets.calories * 0.2) / 9,
  };
}

/** Weight above BMI 25 adds no protein, so the target levels off there instead of dropping later. */
function proteinBasisKg(profile: Profile, weightKg: number): number {
  const heightM = profile.heightCm / 100;
  return Math.min(weightKg, 25 * heightM * heightM);
}

/**
 * The diet style meals are planned and checked by: the one on the profile, except that keto is off
 * during pregnancy. Targets, prompts and meal checks all go by this, so they agree.
 */
export function plannedDietStyle(profile: Profile): DietStyle {
  const { dietStyle } = profile;
  return dietStyle === "keto" && medicalFlags(profile).includes("pregnancy")
    ? "omnivore"
    : dietStyle;
}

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

/**
 * Least-squares slope of the weigh-ins, needing 3+ of them over 7+ days. With none in `checkIns`,
 * the latest weight is `lastWeightKg`, from an older weigh-in, or else the profile's.
 */
export function weightTrend(
  profile: Profile,
  checkIns: CheckIn[],
  lastWeightKg: number = profile.weightKg,
): WeightTrend {
  const points = checkIns
    .flatMap((c) => (c.weightKg ? [{ date: c.date, kg: c.weightKg }] : []))
    .sort((a, b) => a.date.localeCompare(b.date));
  const latestKg = points.at(-1)?.kg ?? lastWeightKg;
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
 * Wordings for an eating disorder, in anything the user wrote about their health, goal or diet. As
 * with the medical flags, a missed mention is worse than a false one.
 */
const EATING_DISORDER =
  /\b(eating[- ]disorder|disordered[- ]eating|(preg|an{1,2})orexi[ac]|(dia)?bul+[ie]mi|bing(e|e?ing)[- /]?(eat|(and |& ?)?purg)|orthorexi|arfid\b|ednos\b|osfed\b)/i;

function mentionsEatingDisorder(profile: Profile): boolean {
  return [
    profile.goalNotes,
    profile.injuries,
    profile.medications,
    profile.medicalNotes,
    profile.dietNotes,
    // A finished program still counts: it says nothing about dieting being safe again.
    ...profile.therapies.flatMap((t) => [t.condition, t.clinicianRestrictions]),
  ].some((text) => EATING_DISORDER.test(text));
}

const bmiOf = (profile: Pick<Profile, "heightCm">, weightKg: number): number =>
  weightKg / (profile.heightCm / 100) ** 2;

/** Why this person's calories are never cut, whatever their goal, or null when they may be. */
function neverCutReason(profile: Profile, weightKg: number): string | null {
  if (profile.age < 18) {
    return "No calorie deficit before age 18, while your body is still growing.";
  }
  if (mentionsEatingDisorder(profile)) {
    return "No calorie deficit, because your notes mention an eating disorder.";
  }
  if (bmiOf(profile, weightKg) < 18.5) {
    return "No calorie deficit, because your weight is under the usual range for your height (BMI 18.5 or more).";
  }
  return null;
}

const TRAINING_DAY_CARBS = "Training day: +100 kcal, mostly carbs.";

/**
 * Daily calorie and macro targets from the profile, adjusted by the recent weight trend:
 * a stalled cut or bulk moves 150 kcal, and losing or gaining too fast moves it back.
 * During pregnancy the trend can only raise calories, since weight gain is expected, and a rest
 * day takes nothing off. The same goes for anyone under 18, underweight or with an eating disorder
 * in their notes, and for anyone at or below their target weight who isn't trying to gain. Someone
 * trying to gain is kept at maintenance or above until they pass their target weight. With kidney
 * disease the goal doesn't set the protein. Keto during pregnancy gets the usual split instead, and
 * every pregnancy target has at least PREGNANCY_CARBS_G of carbs. A trimester's extra comes from
 * pregnancyCalories.
 */
export function dailyTargets(
  profile: Profile,
  checkIns: CheckIn[],
  options: {
    trainingDay: boolean;
    deferredRecovery?: boolean;
    pregnancy?: boolean;
    date?: string;
    /** The last weigh-in, for when it is older than every one of `checkIns`. */
    lastWeightKg?: number;
  } = { trainingDay: true },
): Targets {
  const trend = weightTrend(profile, checkIns, options.lastWeightKg);
  const weight = trend.latestKg;
  const why: string[] = [];
  const keto = plannedDietStyle(profile) === "keto";
  const tdee = bmr(profile, weight) * ACTIVITY[profile.activityLevel];
  let adjust = GOAL_ADJUST[profile.goal];
  const atTargetReason =
    profile.targetWeightKg && weight <= profile.targetWeightKg
      ? "No calorie deficit, because you're at or below your target weight."
      : null;
  let noCut: string | null = null;
  if (!options.pregnancy) noCut = neverCutReason(profile, weight);
  if (!options.pregnancy && adjust <= 0) noCut ??= atTargetReason;
  const mayCut = !options.pregnancy && !noCut;
  if (options.pregnancy && adjust < 0) {
    adjust = 0;
    why.push("No weight-loss calorie deficit during pregnancy.");
  } else if (noCut && (adjust < 0 || !options.trainingDay)) {
    // Said only on a day it changes something, so it isn't a daily reminder for its own sake.
    adjust = Math.max(0, adjust);
    why.push(noCut);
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
      if (rate > -0.1 && profile.goal === "lose_fat" && mayCut) {
        calories -= 150;
        why.push(
          `Weight is ${rate > 0 ? "rising" : "flat"} (${rate} kg/week) over recent weeks: −150 kcal.`,
        );
      } else if (pct < -1) {
        calories += 150;
        why.push(`Losing over 1% a week (${rate} kg/week): +150 kcal to protect muscle.`);
      }
    } else if (profile.goal === "build_muscle" || profile.goal === "strength") {
      if (rate < 0.05) {
        calories += 150;
        why.push(`Weight ${rate > 0 ? "is barely" : "isn't"} rising (${rate} kg/week): +150 kcal.`);
      } else if (pct > 0.5 && mayCut) {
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
    why.push(
      keto
        ? `Training day: +100 kcal, added as fat (keto carbs stay at ${KETO_CARBS_G} g).`
        : TRAINING_DAY_CARBS,
    );
  } else if (options.deferredRecovery && estimate > 0) {
    why.push(
      "Recovery day after logged external workouts: holding baseline calories to support recovery.",
    );
  } else if (options.pregnancy) {
    why.push("Rest day: no calorie cut during pregnancy.");
  } else if (noCut) {
    why.push("Rest day: no calorie cut.");
  } else {
    calories -= 100;
    why.push("Rest day: −100 kcal.");
  }

  // A rest day and a fast gain can outweigh the small surplus of a goal to gain.
  if (mayCut && atTargetReason && calories < tdee) {
    calories = tdee;
    why.push(`${atTargetReason} Held at maintenance.`);
  }

  const floor = Math.max(bmr(profile, weight), profile.sex === "male" ? 1500 : 1200);
  if (calories < floor) {
    calories = floor;
    why.push(`Held at a floor of ${Math.round(floor)} kcal.`);
  }

  if (options.pregnancy) {
    const { extra, reason } = pregnancyCalories(profile, weight, options.date);
    calories += extra;
    why.push(reason);
  }

  if (estimate > 0) {
    const extra = Math.min(estimate, Math.round(tdee / 2));
    calories += extra;
    why.push(
      `Logged external workouts: +${extra} kcal of estimated extra energy (75% on the activity day, 25% the next day)${extra < estimate ? ", limited to half your estimated maintenance calories" : ""}.`,
    );
  }

  const proteinBasis = proteinBasisKg(profile, weight);
  const kidneyDisease = hasKidneyDisease(profile);
  const proteinPerKg = kidneyDisease ? KIDNEY_PROTEIN_PER_KG : PROTEIN_PER_KG[profile.goal];
  let proteinG = Math.round(proteinPerKg * proteinBasis);
  if (kidneyDisease) {
    why.push(
      `Kidney disease: protein is kept to a careful ${proteinG} g instead of a goal-based target. If your clinician gave you a number, follow that one.`,
    );
  }
  const target = Math.round(calories / 10) * 10;
  if (keto) {
    // Carbs are capped and protein is already set, so fat takes the rest of the calories.
    const carbsG = KETO_CARBS_G;
    const fatG = Math.round((target - proteinG * 4 - carbsG * 4) / 9);
    if (!medicalFlags(profile).includes("diabetes")) {
      return { calories: target, proteinG, carbsG, fatG, why };
    }
    const caution = `Keto with diabetes: check with your clinician first, before eating as little as ${carbsG} g of carbs a day, especially if you take insulin or other diabetes medicine.`;
    return { calories: target, proteinG, carbsG, fatG, why: [...why, caution], caution };
  }
  let fatG = Math.round((calories * 0.28) / 9);
  let carbsG = Math.max(0, Math.round((calories - proteinG * 4 - fatG * 9) / 4));
  if (!options.pregnancy) return { calories: target, proteinG, carbsG, fatG, why };

  const raised = carbsG < PREGNANCY_CARBS_G;
  let trimmed = "";
  if (raised) {
    carbsG = PREGNANCY_CARBS_G;
    const rest = target - carbsG * 4;
    // Fat makes room first, then protein.
    const least = leastBesideCarbs(profile, weight, { calories: target, proteinG });
    const room = Math.max(least.proteinG, Math.floor((rest - least.fatG * 9) / 4));
    if (room < proteinG) {
      proteinG = room;
      trimmed = ` Protein is ${proteinG} g to leave room for them.`;
    }
    fatG = Math.max(0, Math.round((rest - proteinG * 4) / 9));
    // With carbs at the minimum either way, a training day's extra doesn't go to them.
    const training = why.indexOf(TRAINING_DAY_CARBS);
    if (training >= 0) why[training] = "Training day: +100 kcal.";
  }
  if (profile.dietStyle === "keto") {
    const caution = `Keto is off during pregnancy: carbs are ${carbsG} g, and never under ${PREGNANCY_CARBS_G} g, instead of ${KETO_CARBS_G} g.${trimmed} Check with your clinician before eating low-carb.`;
    return { calories: target, proteinG, carbsG, fatG, why: [...why, caution], caution };
  }
  if (raised) {
    why.push(
      `Carbs are raised to ${carbsG} g, the least a day during pregnancy, and protein and fat share the other calories.${trimmed} If your clinician gave you a number, follow that one.`,
    );
  }
  return { calories: target, proteinG, carbsG, fatG, why };
}

interface Rule {
  label: string;
  /** Phrases that look forbidden but aren't, removed before forbid is tested. */
  allow?: RegExp;
  forbid: RegExp;
  /** Used in place of `allow` and `forbid`, for a check with its own way of reading a food. */
  isBroken?: (food: string) => boolean;
}

const MEAT =
  /\b(chicken|beef|pork|lamb|turkey|veal|duck|venison|bison|goat|bacon|ham|prosciutto|pancetta|salami|pepperoni|chorizo|sausages?|meatballs?|steak|mince|jerky|gelatin|lard)\b/;
const FISH =
  /\b((?!(?:shell|craw|cray|cuttle|jelly)fish)\w*fish(?!less)\w*|seafood|salmon|lox|tuna|cod|tilapia|sardines?|anchov(y|ies)|trout|mackerel|halibut|haddock|snapper|bass|herrings?|pollock|sole|flounder|grouper|mahi|perch|eel|caviar|roe|surimi|imitation crab(?:meat)?|hakes?|basas?|branzinos?|bonitos?|worcester(?:shire)?(?: sauce)?)\b/;
const CRUSTACEANS =
  /\b(crustaceans?|shrimps?|prawns?|crabs?|crab(?:meat|cakes?)|lobsters?|langoustines?|langostinos?|scampi|crawfish|crayfish|krill)\b/;
const MOLLUSCS =
  /\b(mollus[ck]s?|scallops?|clams?|mussels?|oysters?(?: sauces?)?|cockles?|squid|calamari|octopus|cuttlefish|escargots?|abalones?(?! mushrooms?)|conch(?:e?s)?|whelks?)\b/;
const SHELLFISH = new RegExp(`\\b(shellfish|seafood)\\b|${CRUSTACEANS.source}|${MOLLUSCS.source}`);
const CHEESE =
  /\b(cheese\w*|parmesan|mozzarella|feta|ricotta|paneer|cheddar|brie|halloumi|gouda|provolone|gruy[eè]re|camembert|mascarpone|pecorino|manchego|burrata|havarti|emmental|queso|asiago|quark|lab[ae]?neh?)\b/;
// "cream cheese" and the like come before "cream", so "no cream cheese" is read as one food.
const DAIRY = new RegExp(
  `\\b(dairy|lactose|(?:ice |sour |whipped )?cream(?: cheese)?|cr[eè]me|milk|buttermilk|milkshakes?|butter|yogh?urts?|whey|casein|ghee|kefir|custard|gelato|eggnog|lattes?|cappuccinos?|skyr|half(?:[- ](?:and|&|n)[- ]|&)half|dulce de leche|(?<!(?:bean|soya?|tofu)[- ])curds?|buttercreams?|panna cottas?|t[sz]at?[sz]iki|b[eé]chamels?)\\b|${CHEESE.source}`,
);
/** Dishes made with egg, though the name doesn't say so. */
const EGG_DISHES = "ome?let(?:te)?s?|frittatas?|quiches?|hollandaise|carbonara|french toasts?";
const EGG = new RegExp(
  `\\b(eggs?|egg whites?|mayo|mayonnaise|meringues?|aioli|eggnog|${EGG_DISHES})\\b`,
);
const WHEAT =
  "wheat\\w*|spelt|farro|bulgur|couscous|seitan|semolina|durum|flours?|(?:flat|short|ginger)?breads?|breadcrumbs?|sourdough|buns?|ciabatta|focaccia|baguettes?|toast|panko|pastas?|spaghetti|penne|macaroni|lasagn[ae]|noodles?|ramen|udon|orzo|tortillas?|pitas?|bagels?|croissants?|muffins?|crackers?|soy sauce|wraps?|naan|brioche|pastry|pastries|pancakes?|waffles?|fettuccin[ei]|linguin[ei]|rigatoni|pizza doughs?|pretzels?|teriyaki(?: sauces?)?|shoyu|kamut|(?:ph|f)yllo|fil+o|mat[zs]o(?:h|th?)?s?|mat[zs]ah?s?|gyozas?|cookies?|(?:cup)?cakes?|triticale|einkorn|farina|freekeh";
/**
 * Oats are gluten-free only when the label says so, since they usually pick up wheat or barley.
 * Oat milk and the like still pass.
 */
const OATS =
  "oats|oatmeals?|oatcakes?|oat(?: flour)?(?![- ](?:milk|based|drinks?|half|skyr|quark|(?:ice |sour |whipped )?cream|creamers?|butter|buttermilk|cheese|yogh?urts?|lattes?|cappuccinos?)\\b)";

/**
 * Matches a label and up to `words` words it describes, as in "gluten-free hamburger bun".
 * It stops at "with", "and" and the like, so what comes next is still checked.
 */
const labelled = (label: string, words = 3) =>
  `\\b${label}\\b(?:[- ](?!(?:with|and|or|but|for|instead|on|in|over|plus|topped|served|has|contains)\\b)[\\w-]+){0,${words}}`;
const freeOf = (names: string) => labelled(`(?:${names})[- ]free`);

const PLANT_BASES = "oat|almond|soy|coconut|cashew|rice|hemp|pea|plant|non[- ]dairy";
// Almond milk chocolate is milk chocolate with almonds, so it isn't taken for a plant milk. The
// extra nuts here count only as milks: pistachio ice cream is made with dairy.
const PLANT_MILK = `\\b(?:${PLANT_BASES}|hazelnut|macadamia|walnut|pistachio|flax|nut)[- ]milk\\b(?! chocolate)`;
/** "GF cookies", and oats described at length or labelled afterwards: "oats (gluten-free)". */
const LABELLED_GLUTEN_FREE = [
  "\\b(?:gf|gluten[- ]free)(?:[- ](?:certified|organic|whole|grain|rolled|old|fashioned|quick|cook|cooking|steel|cut|instant|jumbo|dry|cooked|uncooked)){3,}[- ]oats\\b",
  "\\b(?:oats|oatmeal|oat flour)(?: \\(|, )(?:certified |labell?ed )?(?:gf|gluten[- ]free)(?=[),;]|$)",
  labelled("gf"),
].join("|");

/** Plant versions of dairy foods, and foods whose names only sound like dairy. */
const DAIRY_SWAPS = [
  // Any dairy word after "vegan"; "coconut cheesecake" is still cheesecake.
  `\\b(?:vegan|plant[- ]based) (?:${DAIRY.source})(?: (?:${DAIRY.source}))*`,
  `${PLANT_MILK}(?: (?:lattes?|cappuccinos?|yogh?urt)\\b)?`,
  `\\b(?:${PLANT_BASES})[- ](?:buttermilk|cream cheese|(?:sour |ice |whipped )?cream|cheese|butter|yogh?urt)\\b`,
  `\\b(?:${PLANT_BASES})[- ](?:skyr|quark|half[- ]and[- ]half|labneh)\\b`,
  "\\b(?:oat|soy) (?:lattes?|cappuccinos?)\\b",
  `\\b(?:lattes?|cappuccinos?)\\b(?=.*${PLANT_MILK})`,
  "\\b(?:peanut|almond|cashew|hazelnut|pistachio|macadamia|nut|sunflower|seed|apple|cocoa|shea|pumpkin seed) butter\\b",
  "\\bbutter (?:beans?|lettuce|squash)\\b|\\bcream of (?:tartar|coconut)\\b|\\bcream soda\\b|\\bmilk thistle\\b",
].join("|");
/** For avoiding dairy, where lactose-free milk is fine. */
const DAIRY_ALLOW = new RegExp(`${freeOf("dairy|milk|lactose")}|${DAIRY_SWAPS}`, "g");
/** For a milk allergy: lactose-free milk still has milk protein. */
const MILK_ALLERGY_ALLOW = new RegExp(`${freeOf("dairy|milk")}|${DAIRY_SWAPS}`, "g");
// Zucchini counts only in "zucchini noodles": zucchini pasta, bread or noodle soup may be wheat.
const GLUTEN_SWAPS =
  "\\b(?:gf|rice|almond|coconut|corn|chickpea|lentil|buckwheat|tapioca|cassava|potato|soba \\(100% buckwheat\\)) (?:flour|pasta|noodles?|tortillas?|bread|wraps?|crackers?|breadcrumbs|panko)\\b|\\b(?:zucchini noodles|(?:shirataki|konjac) noodles?)\\b|\\b(?:gf|lettuce) (?:buns?|wraps?)\\b|\\btamari\\b|\\b(?:ginger|root) (?:beer|ale)\\b|\\brice[- ]cakes?\\b|\\bflourless (?:chocolate )?(?:cakes?|cookies?)\\b|\\b(?:rice|corn|chickpea|lentil|buckwheat|shirataki|konjac|palm) (?:fettuccin[ei]|linguin[ei]|rigatoni)\\b";
/** Safe for a wheat allergy, though not for avoiding gluten. */
const OAT_SWAPS =
  "\\boat (?:flour|pasta|noodles?|tortillas?|bread|wraps?|crackers?|breadcrumbs|panko)\\b";
const VEGAN_EGG_DISHES = `\\b(?:vegan|plant[- ]based|chickpea flour) (?:${EGG_DISHES})\\b`;
const PLANT_ALLOW =
  /\b(vegan|plant[- ]based|meatless|vegetarian|beyond|impossible|veggie|mushroom|jackfruit|cauliflower|tofu)[- ]\w+|\b(vegetable|veggie|mushroom) (broth|stock)\b/g;

const PORK = /\b(pork|bacon|hams?|prosciuttos?|pancettas?|salamis?|pepperonis?|chorizos?|lard)\b/;
const CURED = "bacon|hams?|sausages?|pepperonis?|salamis?|chorizos?|prosciuttos?|pancettas?";
/** A plant version of one of `foods`, as in "vegan smoked ham". "Vegan cheese and ham" isn't one. */
const plantVersion = (foods: string) =>
  "\\b(?:vegan|plant[- ]based|meatless|meat[- ]free|vegetarian|beyond|impossible|mock|faux)[- ]" +
  `(?:(?:smoked|smoky|crispy|streaky|spicy|italian|breakfast|ground|minced|pulled|shredded|grilled|fried) ){0,2}(?:${foods})`;
/** Cured meats made from another animal or from plants. */
const NOT_PORK = [
  plantVersion(PORK.source),
  `\\b(?:beef|lamb|duck|soy|seitan|tempeh|coconut|rice paper|veggie)[- ](?:${CURED})\\b`,
  // A turkey club, and a chicken dish such as "chicken bacon ranch", usually has pork bacon.
  `\\bturkey[- ](?:${CURED})\\b(?! club)|\\bchicken[- ](?:hams?|sausages?|pepperonis?)\\b`,
  "\\bchicken[- ](?:bacon|salamis?|chorizos?)\\b(?=\\s*(?:$|[^\\w\\s]|(?:slices?|strips?|rashers?|links?|sausages?|crumbles?|bits|and|or|with|in|on|for)\\b))",
  freeOf("pork"),
].join("|");

/**
 * A food labelled halal or kosher, up to a "with" or "and": "halal beef pepperoni", "chorizo
 * (halal)", but not "non-halal chorizo". No label makes pork either one, and kosher salt says nothing about what it's put on.
 */
const certified = (label: string) =>
  `(?<!\\b(?:non|not|never)[- ])\\b${label}\\b(?!(?: [\\w-]+)? salt\\b|[- ]style\\b)(?:[- ](?!(?:with|and|or|but|for|instead|on|in|over|plus|topped|served|has|contains|pork)\\b)[\\w-]+){0,5}|` +
  `\\b(?!pork\\b)[\\w-]+(?: (?!pork\\b)[\\w-]+){0,2}${labelAfter(label)}`;
const labelAfter = (label: string) =>
  `(?:, | ?\\()(?:certified )?${label}(?:[- ]certified)?(?=\\s*(?:$|[),.;]))`;

/**
 * Mushrooms, crackers and apples named after shellfish, and oyster sauce made from mushrooms. What
 * could be read either way is left out, since allergies use this too: "crab apple salad" may have
 * crab in it, and "beef and mushroom oyster sauce" is usually made with oysters.
 */
const NOT_SHELLFISH = [
  "\\boyster (?:mushrooms?|crackers?)\\b",
  "\\b(?:lobster mushroom|crab apple)(?:s\\b|(?=\\s*(?:$|[,;.()])))",
  "\\bcrab apple (?:jelly|jam|butter)\\b",
  "(?<!\\b(?:non|not)[- ])\\b(?:vegetarian|vegan|plant[- ]based) oyster sauces?\\b",
  "(?<=^|\\d ?|\\b(?:of|with|in|the|tbsps?|tsps?|tablespoons?|teaspoons?|g|ml|vegetarian|vegan) )mushroom oyster sauces?\\b",
].join("|");
const SHELLFISH_ALLOW = `${freeOf("shellfish")}|${NOT_SHELLFISH}`;
/** Fish without fins and scales, and animals that are never kosher. */
const NEVER_KOSHER =
  /\b(catfish|eels?|unagi|sharks?|swordfish|monkfish|sturgeons?|rabbits?|hares?|wild boars?|kangaroo|frogs?['’]? legs?)\b/;

/** What counts as meat, poultry included, when it's eaten with dairy. Fish doesn't. */
const KOSHER_MEAT: Rule = {
  label: "meat",
  forbid: new RegExp(
    `${MEAT.source}|\\b(?:(?:ham|cheese)?burgers?|cheesesteaks?|steaks|meatloaf|brisket|pastrami|sirloin|rib[- ]?eye|(?:short|spare) ?ribs?|hot dogs?|mutton|poultry|cold cuts|(?<!\\b(?:coconut|crab|lobster|clam|nut) )meats?)\\b`,
  ),
};
KOSHER_MEAT.allow = new RegExp(
  [
    plantVersion(KOSHER_MEAT.forbid.source),
    freeOf("meat"),
    `\\b(?:soy|seitan|tempeh|coconut|rice paper|veggie)[- ](?:${CURED}|jerky|mince|hot dogs?)\\b`,
    "\\b(?:veggie|garden|black bean|bean) cheeseburgers?\\b",
    "\\b(?:veggie|garden|bean|lentil|chickpea|falafel|quinoa|beet|jackfruit|tofu|tempeh|mushroom|portobello|halloumi|salmon|tuna|cod|fish) (?:burgers?|meatballs?|meatloaf|jerky|sausages?(?! (?:soup|stew|pasta)))\\b",
    "\\b(?:cauliflower|mushroom|portobello|cabbage|eggplant|aubergine|tofu|salmon|tuna|halibut|cod|fish) steaks?\\b",
    "\\b\\w+[- ]style (?:seitan|tofu|tempeh|soya?|vegan|plant)\\b",
    // Foods with an animal in their name, and gelatin, which counts as neither when it's kosher.
    "\\bgoat(?:['’]?s)?[- ](?:cheese|milk|butter|yogh?urt|feta|gouda|cheddar|kefir)\\b",
    "\\bduck (?:eggs?|sauce)\\b|\\bbeef tomato(?:es)?\\b|\\blamb['’]?s lettuce\\b|\\bsteak (?:seasoning|spice|rub)\\b|\\bgelatin\\b",
  ].join("|"),
  "g",
);
/** Lactose-free milk is still dairy here. "Pareve" means without meat or dairy. */
const KOSHER_DAIRY: Rule = {
  label: "dairy",
  allow: new RegExp(`${MILK_ALLERGY_ALLOW.source}|\\bnon[- ]dairy\\b|${certified("pare?ve")}`, "g"),
  forbid: DAIRY,
};

/** Up to three words with a label after them, as in "chicken noodle soup (low sodium)". */
const labelledAfter = (label: string) => {
  const word = "(?!(?:with|and|or|in|on)\\b)[\\w-]+";
  return `\\b${word}(?: ${word}){0,2}${labelAfter(`(?:${label})`)}`;
};
const LOW_SODIUM =
  "(?:low|lower|reduced|less)[- ](?:sodium|salt)|(?:sodium|salt)[- ]free|no[- ](?:added[- ]salt|salt[- ]added)|unsalted";

const WHEAT_FREE_GRAINS =
  "rice|corn|quinoa|buckwheat|potato|sweet potato|oat|millet|sorghum|teff|tapioca|cassava|arrowroot|(?:almond|coconut)(?: flour)?";
/** Grain foods low in FODMAPs. Spelt counts only as sourdough. */
const FODMAP_GRAIN_ALLOW = [
  LABELLED_GLUTEN_FREE,
  freeOf("gluten"),
  labelled("wheat[- ]free(?![- ](?:rye|barley)\\b)"),
  labelledAfter("gluten[- ]free|gf|wheat[- ]free"),
  "\\bspelt[- ]sourdough(?: (?:breads?|toast|buns?))*\\b|\\bsourdough spelt(?: (?:breads?|toast|buns?))*\\b",
  "\\bsourdough(?: bread)?(?:, | \\()spelt\\b",
  `\\b(?:${WHEAT_FREE_GRAINS})[- ](?:(?:stick|vermicelli|paper)[- ])?(?:flour|pastas?|spaghetti|penne|macaroni|lasagn[ae]|fettuccin[ei]|linguin[ei]|rigatoni|noodles?|ramen|tortillas?|breads?|breadcrumbs|panko|wraps?|crackers?|cakes?|pancakes?|waffles?)\\b`,
  "\\b(?:zucchini|courgette|shirataki|konjac|glass|cellophane|kelp) noodles?\\b|\\bsoba \\(100% buckwheat\\)",
  // Egg muffins are baked egg, but an "egg muffin" may be a sandwich.
  "\\blettuce (?:buns?|wraps?)\\b|\\begg muffins\\b(?! sandwich)|\\begg muffin cups?\\b|\\bflourless\\b(?: chocolate)? (?:cakes?|cookies?)\\b",
  // Made with wheat, but with next to none of its FODMAPs, or not a grain food at all.
  "\\b(?:soy sauce|shoyu|teriyaki(?: sauces?)?|seitan)\\b|\\brye whisk(?:e?y|ies)\\b",
].join("|");
/** Dairy high in lactose. Butter and most cheeses have little. */
const LACTOSE =
  /\b(milk|buttermilk|milkshakes?|yogh?urts?|kefir|skyr|t[sz]at?[sz]iki|ice cream|gelato|custard|eggnog|lattes?|cappuccinos?|dulce de leche)\b/;
/**
 * More of the low FODMAP diet. Each group has its own swaps, so that "gluten-free garlic bread"
 * still shows its garlic and "lactose-free mango yogurt" its mango.
 */
const MORE_FODMAPS: Rule[] = [
  {
    label: "high FODMAP",
    allow: new RegExp(FODMAP_GRAIN_ALLOW, "g"),
    forbid: new RegExp(`\\b(rye|barley|${WHEAT})\\b`),
  },
  {
    label: "high FODMAP",
    allow: new RegExp(
      `${PLANT_MILK} (?:ice cream|custard|kefir)\\b|\\b(?:coconut|water) kefir\\b|` +
        "\\b(?:lattes?|cappuccinos?)\\b(?=.*\\blactose[- ]free\\b)|" +
        `${labelledAfter("(?:lactose|dairy)[- ]free")}|${DAIRY_ALLOW.source}`,
      "g",
    ),
    forbid: LACTOSE,
  },
];

const CONSTRAINT_RULES: Record<Constraint, Rule> = {
  gluten_free: {
    label: "gluten",
    allow: new RegExp(`${LABELLED_GLUTEN_FREE}|${freeOf("gluten")}|${GLUTEN_SWAPS}`, "g"),
    forbid: new RegExp(
      `\\b(gluten|barley|rye|malt|beers?|lagers?|ales?|stouts?|brewer(?:['’]?s|s['’])? yeast|${OATS}|${WHEAT})\\b`,
    ),
  },
  dairy_free: { label: "dairy", allow: DAIRY_ALLOW, forbid: DAIRY },
  nut_free: {
    label: "tree nuts",
    allow: new RegExp(`${freeOf("nut")}|\\bwater chestnuts?\\b|\\bchestnut mushrooms?\\b`, "g"),
    forbid:
      /\b(almonds?|walnuts?|cashews?|pecans?|pistachios?|hazelnuts?|macadamias?|chestnuts?|nuts?|pesto|marzipan|pralines?|nutella|filberts?|frangipane|giandu[ij]a|baklavas?)\b/,
  },
  peanut_free: {
    label: "peanuts",
    allow: new RegExp(freeOf("peanut"), "g"),
    forbid:
      /\b(peanuts?|satay|groundnuts?|ground nuts?|monkey nuts?|mixed nuts?(?![ ,(]+(?:no|without) peanuts\b)|arachis|pb ?(?:&|\+|and|n)? ?js?)\b/,
  },
  egg_free: {
    label: "egg",
    allow: new RegExp(
      `${freeOf("egg")}|\\b(?:vegan|plant[- ]based|flax|chia) (?:mayo|mayonnaise|aioli|eggs?)\\b|${VEGAN_EGG_DISHES}`,
      "g",
    ),
    forbid: EGG,
  },
  soy_free: {
    label: "soy",
    allow: new RegExp(freeOf("soy"), "g"),
    forbid:
      /\b(soy|soya|tofu|tempeh|edamame|miso|tamari|natto|soybeans?|soymilk|shoyu|bean curds?|tvp|textured vegetable protein|hoisin(?: sauce)?|teriyaki(?: sauces?)?)\b/,
  },
  shellfish_free: {
    label: "shellfish",
    allow: new RegExp(SHELLFISH_ALLOW, "g"),
    forbid: SHELLFISH,
  },
  fish_free: {
    label: "fish",
    allow: new RegExp(
      `${freeOf("fish")}|\\b(?:vegan|vegetarian|plant[- ]based) worcester(?:shire)?\\b`,
      "g",
    ),
    forbid: FISH,
  },
  pork_free: {
    label: "pork",
    allow: new RegExp(NOT_PORK, "g"),
    forbid: PORK,
  },
  low_sodium: {
    label: "high sodium",
    allow: new RegExp(`${labelled(`(?:${LOW_SODIUM})`, 5)}|${labelledAfter(LOW_SODIUM)}`, "g"),
    forbid: new RegExp(
      "\\b(" +
        [
          "soy sauce|shoyu|tamari|(?:fish|oyster|hoisin|teriyaki) sauce|miso|bouillon|stock cubes?",
          "bacon|hams?|salamis?|pepperonis?|prosciuttos?|pancettas?|chorizos?|sausages?|bratwursts?|kielbasa|bologna|mortadella|pastrami|corned beef|jerky",
          "hot dogs?(?! (?:buns?|rolls?)\\b)|cold cuts|(?:deli|lunch|luncheon|cured) meats?|deli (?:turkey|chicken|beef)|smoked salmon|lox|anchov(?:y|ies)",
          "(?:(?:canned|tinned|instant|condensed)|cans? of|tins? of) (?:(?!(?:for|with|and|or|in|to)\\b)[\\w-]+ ){0,4}soups?|soups?(?:, | \\()(?:canned|tinned|instant)",
          "ramen|(?:instant|cup) noodles?|pickles?|olives|tapenades?|sauerkraut|kimchi",
          "cheddar|feta|parmesan|pecorino|halloumi|asiago|provolone|gouda|(?:blue|american|processed|cottage) cheese",
        ].join("|") +
        ")\\b",
    ),
  },
  // Wheat, rye, barley and lactose are MORE_FODMAPS, which dietRules adds.
  low_fodmap: {
    label: "high FODMAP",
    allow:
      /\b(garlic[- ]infused (?:(?:extra|virgin|light|olive|avocado|canola|rapeseed|sunflower|vegetable)[- ])*oil|green beans|green onion tops|leek (?:tops|greens|leaves)|chives)\b/g,
    forbid:
      /\b(peach(?:es)?|nectarines?|cherries|plums?(?!.{0,12}\btomato)|dried fruits?|asparagus|artichokes?|leeks?|high[- ]fructose corn syrup|garlic|onions?|shallots?|apples?|pears?|mango|watermelon|honey|beans|lentils|chickpeas|cauliflower|mushrooms?|cashews?|pistachios?|inulin|agave)\b/,
  },
  // Alcohol is HALAL_ALCOHOL, which dietRules adds.
  halal: {
    label: "not halal",
    allow: new RegExp(
      `${certified("halal")}|${NOT_PORK}|${freeOf("gelatine?")}|\\b(?:fish|vegan|plant[- ]based) gelatine?\\b`,
      "g",
    ),
    forbid: new RegExp(`${PORK.source}|\\bgelatine?\\b`),
  },
  // Meat with dairy takes the whole meal to see: `meatWithDairy`.
  kosher: {
    label: "not kosher",
    allow: new RegExp(
      `${certified("kosher")}|${NOT_PORK}|${SHELLFISH_ALLOW}|${plantVersion(`${SHELLFISH.source}|${NEVER_KOSHER.source}`)}|` +
        "\\bmushroom oyster sauce\\b|\\blobster mushrooms?\\b|\\bcrab ?apples?\\b|\\bseafood seasoning\\b|\\bwelsh rabbit\\b",
      "g",
    ),
    forbid: new RegExp(`${PORK.source}|${SHELLFISH.source}|${NEVER_KOSHER.source}`),
  },
};

const VEG_FORBID = new RegExp(`${MEAT.source}|${FISH.source}|${SHELLFISH.source}`);
const VEG_ALLOW = new RegExp(`${NOT_SHELLFISH}|${PLANT_ALLOW.source}`, "g");

const STYLE_RULES: Partial<Record<DietStyle, Rule[]>> = {
  vegetarian: [{ label: "not vegetarian", allow: VEG_ALLOW, forbid: VEG_FORBID }],
  vegan: [
    { label: "not vegan", allow: VEG_ALLOW, forbid: VEG_FORBID },
    { label: "not vegan", allow: DAIRY_ALLOW, forbid: DAIRY },
    {
      label: "not vegan",
      allow: new RegExp(
        `\\b(vegan|flax|chia) (mayo|mayonnaise|eggs?)\\b|${freeOf("egg")}|${VEGAN_EGG_DISHES}`,
        "g",
      ),
      forbid: EGG,
    },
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

/**
 * Pregnancy rules on top of `dietRules` for foods that are fine once cooked, such as deli meat:
 * those the meal's own words don't show are met. None without a pregnancy.
 */
export function cookingRules(profile: Profile, meal: MealWords): Rule[] {
  return isPregnant(profile) ? uncookedRules(meal) : [];
}

/** Splits a free-text list like "shellfish, kiwi; sesame" into terms. */
export function terms(text: string, separator = /[,;\n]+/): string[] {
  return text
    .split(separator)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);
}

// A full stop counts only after a longer word, so "St. John's wort" stays whole, and so
// does "half-and-half".
const ALLERGY_SEPARATOR =
  /[,;:\n&/+|•·()[\]{}!?=>–—]+|(?<=\p{L}{3})\.(?=\s|$)|\s-+\s|\b(?:(?<!\bhalf-)and|or|nor|plus)\b/iu;

/**
 * Words people write around a food in an allergy, none of them part of a food's name. Taking one
 * out leaves a shorter food, which matches more, so a missing word here is a gap and a needless
 * one only checks too much. Words like "protein" that would leave a shorter, different food stay.
 */
const NOT_ALLERGEN = [
  // The allergy and how bad it is.
  "all?erg\\w*|anap\\w+|intoleran\\w*|(?:low )?tolerance|tolerate|(?:hyper)?sensitiv\\w*|react\\w*",
  "severe(?:ly)?|serious(?:ly)?|mild(?:ly)?|moderate(?:ly)?|slight(?:ly)?|extreme(?:ly)?|acute(?:ly)?",
  "bad(?:ly)?|terribl[ey]|deathly|deadly|fatal(?:ly)?|lethal|life[- ]threatening|strong(?:ly)?",
  "highly|very|really|quite|strict(?:ly)?|airborne|chronic|critical|major|minor|risk|severity",
  // What it does.
  "disease|syndrome|condition|symptoms?|issues?|problems?|trouble|shock|asthma|eczema|hives?",
  "(?:skin )?(?:rash\\w*|reactions?)|swell\\w*|swollen|itch\\w*|tingl\\w*|throat|mouth|lips|face",
  "nausea|vomit\\w*|diarrh\\w*|bloat\\w*|cramps?|migraines?|headaches?|breath\\w*|sick|ill",
  "(?:upset )?stomach (?:upset|aches?|pains?|cramps?)|upset stomach|epi[- ]?pens?|epinephrine",
  "hospital\\w*|doctor|allergist|trigger\\w*|caus(?:e[sd]?|ing)|oral|dietary|restrictions?|diet",
  // How sure it is, and since when.
  "known|unknown|suspect(?:ed)?|possibl[ey]|potential(?:ly)?|probabl[ey]|likely|maybe|might|may",
  "confirmed|diagnosed|tested|positive|negative|sure|unsure|aware|think|believe|know|history",
  "current(?:ly)?|previous(?:ly)?|since|childhood|child|kid|birth|years?|months?|old|ago|age|now",
  "today|time|so far|always|sometimes|ever|yet|still|again|seasonal|environmental",
  // No allergy at all.
  "no(?!\\.? ?#?\\d)|none|nope|nothing|nil|zero|n\\.?a|nk\\w?a|not|never|without|applicable|denies",
  // What about the food, short of naming one.
  "(?<!\\bsea[- ])foods?|products?|items?|ingredients?|dish(?:es)?|meals?|drugs?|medications?",
  "(?<=\\b(?:kiwi|mango|papaya|avocado|guava|lychee) )fruits?",
  "medicines?|medical|anything|everything|something|whatever|contain\\w*|based|derived|made|traces?",
  "types?|kinds?|forms?|sorts?|variet(?:y|ies)|raw|uncooked|cooked|fresh|contact|exposure",
  "cross[- ](?:contamination|contact|reactiv\\w*)|eat(?:s|ing|en)?|ate|consum\\w*|touch\\w*",
  "avoid\\w*|stay away|keep away|free (?:of|from)|please|must|should|except|excluding",
  // The rest of the sentence.
  "i(?:['’]?[md]|['’]?ve)?|me|my|we|our|you|your|he|she|they|them|their|it(?:['’]?s)?|his|her",
  "(?:do|does|did|is|are|was|has|have|had|can|could|wo|would|should)n['’]?t|can['’]?t|cannot",
  "do|does|did|be|been|being|is|are|was|were|am|ha(?:s|ve|d|ving)|can|could|will|would",
  "gets?|got|getting|gives?|gave|giving|makes?|making|feel|just|only|also|even|too|both|either",
  "the|this|that|these|those|which|what|some|any|every|each|all|others?|etc|such|as|like|well",
  "especially|particularly|mainly|mostly|includ\\w*|incl|e\\.?g|i\\.e|for|by|on|in|at|to|from|with",
  "if|when(?:ever)?|while|then|than|because|due|after|before|during|about|but|so|out|up|there",
].join("|");
const AROUND_FOOD = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${NOT_ALLERGEN})(?![\\p{L}\\p{N}]|['’]\\p{L})`,
  "gu",
);

/**
 * The foods in one allergy as the person wrote it: "allergic to kiwi" is "kiwi". A word that isn't
 * known to be filler is kept as part of a food, so only text like "no known allergies" has none.
 */
function allergyFoods(written: string): string[] {
  return written
    .replace(AROUND_FOOD, "\n")
    .split("\n")
    .map((part) =>
      part
        .replace(/^\s*\d+\.\s/, "")
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
        // "Of" stays inside a name such as "cream of tartar".
        .replace(/^(?:(?:an?|of)(?:\s+|$))+|\s+of$/g, ""),
    )
    .filter((food) => food.length >= 2 && /\p{L}/u.test(food));
}

/** Allergens that begin the names of unrelated foods, such as beef, catfish and sunflower. */
const WHOLE_WORD_ONLY = /^(?:ants?|bees?|cats?|dogs?|dust|pets?|sun)$/;

type Matcher = Omit<Rule, "label">;

/**
 * Allergy words that stand for a group of foods. `names` is looked for anywhere in what the
 * person wrote, after `allow` is taken out, so "severe peanut allergy" is read as peanuts and
 * "coconut milk" isn't read as milk.
 */
const ALLERGY_GROUPS: (Matcher & { names: RegExp })[] = [
  { ...CONSTRAINT_RULES.peanut_free, names: /\b(peanuts?|(ground|monkey)[- ]?nuts?)\b/ },
  // "Nuts" on its own may mean peanuts too, so it covers both.
  {
    ...CONSTRAINT_RULES.peanut_free,
    names: /(?<!\b(tree|pine|brazil|ground|monkey)[- ])\bnuts?\b/,
  },
  { ...CONSTRAINT_RULES.nut_free, names: /(?<!\b(pine|brazil|ground|monkey)[- ])\b(tree)?nuts?\b/ },
  { ...CONSTRAINT_RULES.egg_free, names: /\beggs?\b/ },
  { ...CONSTRAINT_RULES.soy_free, names: /\b(soy|soya|soybeans?)\b/ },
  { ...CONSTRAINT_RULES.shellfish_free, names: /\b(shell[- ]?fish|seafood)\b/ },
  { ...CONSTRAINT_RULES.shellfish_free, forbid: CRUSTACEANS, names: /\bcrustaceans?\b/ },
  { ...CONSTRAINT_RULES.shellfish_free, forbid: MOLLUSCS, names: /\bmollus[ck]s?\b/ },
  { ...CONSTRAINT_RULES.fish_free, names: /(?<!\bshell[- ])\bfish\b|\bseafood\b/ },
  { ...CONSTRAINT_RULES.pork_free, names: /\bpork\b/ },
  { ...CONSTRAINT_RULES.gluten_free, names: /\b(gluten|coeliac|celiac)\b/ },
  {
    names: /\bwheat\b/,
    allow: new RegExp(
      `${LABELLED_GLUTEN_FREE}|${freeOf("gluten|wheat")}|${GLUTEN_SWAPS}|${OAT_SWAPS}`,
      "g",
    ),
    forbid: new RegExp(`\\b(${WHEAT})\\b`),
  },
  { names: /\b(dairy|milk|whey|casein)\b/, allow: MILK_ALLERGY_ALLOW, forbid: DAIRY },
  { names: /\blactose\b/, allow: DAIRY_ALLOW, forbid: DAIRY },
  { names: /\bcheeses?\b/, allow: MILK_ALLERGY_ALLOW, forbid: CHEESE },
  {
    names: /\b(sesame|tahini)\b/,
    allow: new RegExp(freeOf("sesame"), "g"),
    forbid:
      /\b(sesame|tahini|h(?:u|ou?)mm?(?:u|ou?)s|halvah?s?|baba gh?an(?:ou|oo|u)(?:sh|j)|gomash?io|benne)\b/,
  },
  // One shellfish on its own, whose name mushrooms, crackers or apples share.
  {
    names: /^oysters?$/,
    allow: new RegExp(`${freeOf("oyster")}|${NOT_SHELLFISH}`, "g"),
    forbid: /\b(oyster\w*(?: sauces?)?)\b/,
  },
  {
    names: /^crabs?$/,
    allow: new RegExp(`${freeOf("crab")}|${NOT_SHELLFISH}`, "g"),
    forbid: /\b(crab(?!apple)\w*)\b/,
  },
  {
    names: /^lobsters?$/,
    allow: new RegExp(`${freeOf("lobster")}|${NOT_SHELLFISH}`, "g"),
    forbid: /\b(lobster\w*)\b/,
  },
  // Foods that go by more than one name.
  {
    names: /\b(shrimps?|prawns?)\b/,
    allow: new RegExp(freeOf("shrimp|prawn"), "g"),
    forbid: /\b(shrimps?|prawns?)\b/,
  },
  {
    names: /\b(corn|maize|sweet ?corn)\b/,
    allow: new RegExp(freeOf("corn|maize"), "g"),
    // Any word that starts with "corn" for the grain, such as cornstarch, but not corned beef.
    forbid:
      /\b(corn(?!ed\b|ish\b|ichon|ers?\b|flower)\w*|maize|sweetcorn|popcorns?|polentas?|masa)\b/,
  },
  {
    names: /\b(hazelnuts?|filberts?)\b/,
    allow: new RegExp(freeOf("hazelnut|filbert"), "g"),
    forbid: /\b(hazelnuts?|filberts?)\b/,
  },
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for a food in the singular or plural, whichever way it was written. */
function eitherNumber(food: string): string {
  const one = food
    .replace(/ies$/, "y")
    .replace(/(ch|sh|x|o)es$/, "$1")
    .replace(/([^su])s$/, "$1");
  return /[^aeiou]y$/.test(one)
    ? `${escape(one.slice(0, -1))}(?:y|ies?)`
    : `${escape(one)}(?:e?s)?`;
}

/** What one food in an allergy forbids: its food groups, else the food itself. */
function allergyMatchers(written: string): Matcher[] {
  const allergy = written.replace(/[- ]free\b/g, "");
  const groups = ALLERGY_GROUPS.filter((group) =>
    group.names.test(group.allow ? allergy.replace(group.allow, " ") : allergy),
  );
  if (groups.length) return groups.map(({ allow, forbid }) => ({ allow, forbid }));
  const food = eitherNumber(allergy);
  return [
    {
      allow: new RegExp(freeOf(food), "g"),
      // As written it also matches the start of a word, so "corn" finds cornstarch.
      forbid: WHOLE_WORD_ONLY.test(allergy)
        ? new RegExp(`\\b${food}\\b`)
        : new RegExp(`\\b(?:${escape(allergy)}|${food}\\b)`),
    },
  ];
}

/** Rules for the user's constraints, diet style, allergies, dislikes and, if it's flagged, pregnancy. */
export function dietRules(profile: Profile): Rule[] {
  const rules: Rule[] = profile.constraints.map((c) => CONSTRAINT_RULES[c]);
  if (profile.constraints.includes("halal")) rules.push(HALAL_ALCOHOL);
  if (profile.constraints.includes("low_fodmap")) rules.push(...MORE_FODMAPS);
  rules.push(...(STYLE_RULES[plannedDietStyle(profile)] ?? []));
  for (const allergy of terms(profile.allergies, ALLERGY_SEPARATOR)) {
    const label = `allergy: ${allergy}`;
    const matchers = allergyFoods(allergy).flatMap(allergyMatchers);
    rules.push(...matchers.map((matcher) => ({ label, ...matcher })));
  }
  if (isPregnant(profile)) rules.push(...PREGNANCY_RULES);
  for (const dislike of terms(profile.dislikes)) {
    rules.push({ label: `dislike: ${dislike}`, forbid: new RegExp(`\\b${escape(dislike)}`) });
  }
  return rules;
}

// How a text says a food is left out. Only listed words may come between "no" and the food, so an
// unclear phrase such as "no cilantro peanut sauce" is still reported.
const GAP = "(?: +|-)";
const WORD = "[\\p{L}\\p{N}'’]+";
const ANY_OF = "the|an?|any|added|traces? of|tree";
/** Not read as "left out" in a dish itself: one with "no raw eggs" can have cooked ones. */
const PREPARED =
  "all|your|its|of|side|crushed|chopped|sliced|grated|shredded|shaved|crumbled|melted|toasted|" +
  "roasted|candied|salted|fried|grilled|breaded|creamy|whipped|heavy|sour|spicy|sweet|hot|warm|" +
  "cold|fresh|raw|whole|mixed|plain|white|brown|blue|goat|regular";
const NOT_FOOD =
  "and|but|with|for|to|in|on|over|plus|just|only|extra|add|get|served|topped|finished|made|has|contains";

/**
 * Matches the text before a food when it ends in a lead word such as "no", or in a list after one,
 * as in "no croutons or". Each earlier food in the list is one word, so "no-bake oat or peanut
 * bars" isn't read as a list.
 */
const upToFood = (leads: string, described: string) => {
  const words = `(?:(?:${described})${GAP}){0,4}`;
  const listed = `(?:${words}(?!(?:${NOT_FOOD})\\b)${WORD} n?or )`;
  return new RegExp(`\\b(?:${leads})${GAP}${listed}{0,4}${words}$`, "u");
};
/** "Cannot be made without peanuts" and "with or without peanuts" don't leave the peanuts out. */
const NOT_UNDONE = `(?<!(?:\\b(?:not|cannot|never)|n['’]t)(?: +(?!(?:and|but)\\b)${WORD}){0,3} +|\\bno need to +|\\bwith(?: or |/))`;
const HAS_NONE = `no|zero|(?:does not|doesn['’]t) contain|${NOT_UNDONE}(?:without|free (?:of|from)|instead of)`;

const LEFT_OUT = upToFood(HAS_NONE, ANY_OF);
/** Orders to a kitchen. In a recipe, "hold" and "remove" can mean something else. */
const ORDERED_OFF = upToFood(
  `${HAS_NONE}|(?:do not|don['’]t) add|${NOT_UNDONE}(?:hold|skip|omit|avoid|remove|leave (?:out|off))`,
  `${ANY_OF}|${PREPARED}`,
);
/** In "swap the brioche bun for lettuce", the food between "swap" and "for" is taken out. */
const SWAPPED = new RegExp(
  `\\b${NOT_UNDONE}(?:swap(?:s|ped|ping)?|replac(?:es?|ed|ing))(?: out)?${GAP}(?:(?!(?:${NOT_FOOD})\\b)${WORD}${GAP}){0,4}$`,
  "u",
);
const SWAPPED_FOR = new RegExp(
  `^(?:${WORD})?(?:${GAP}(?!(?:in|into|for|with)\\b)${WORD}){0,4} +(?:for|with)\\b`,
  "u",
);
/** Foods named after two, so "skip the bread and butter" or "no parmesan cheese" is one food. */
const FIRST_OF_TWO = new RegExp(
  "\\b(?:(?:mac(?:aroni)?[- ](?:and|&|['’]?n['’]?)[- ]|cream )(?=cheese$)|(?:bread (?:and|&)|garlic) (?=butter$)|" +
    "(?:garlic|brioche|flour|wheat|sourdough|ciabatta|pita) (?=(?:bread|buns?|tortillas?|wraps?)$))|" +
    `${CHEESE.source} (?=cheese$)`,
);

// These wordings are easy to confuse with ones that keep the food, so each has to end the change:
// "leave the cheese out on the side" and "no cola, beer or wine instead" are still reported.
const ENDS = "(?:,? please)?[\\s.!)]*$";
/** "Don't leave the cheese out" and "leave the cheese out if you can" may keep the cheese. */
const MAY_KEEP = /\b(?:not|cannot|never|if|unless|no \w+ to)\b|n['’]t\b/;
/** "Leave the cheese sauce out", but not as one of two choices. */
const LEAVE = new RegExp(
  `^(?!.*\\b(?:or|rather than|instead of)\\b).*\\bleave${GAP}(?:(?:${ANY_OF}|${PREPARED})${GAP}){0,4}$`,
  "u",
);
const LEAVE_OUT = new RegExp(
  `^(?:${WORD})?(?:${GAP}(?!(?:${NOT_FOOD}|the)\\b)${WORD})? +(?:out|off)${ENDS}`,
  "u",
);
const DRINK_KIND = "red|white|rose|sparkling|dry|dark|light|spiced|house";
/**
 * "Salsa rather than cheese". A describing word before it, as in "grated rather than melted
 * cheese", may only change the kind, and so may one after it that isn't listed.
 */
const RATHER_THAN = new RegExp(
  `(?<!\\b(?:${PREPARED}|${DRINK_KIND}|${NOT_FOOD}|top|under|half|less|little) +)\\brather than +(?:(?:${ANY_OF}) +){0,2}$`,
  "u",
);
const NOTHING_MORE = new RegExp(`^(?:${WORD})?${ENDS}`, "u");
/**
 * "No beer, wine or spirits". Only a list of plain names closed by "or" counts: "no cilantro,
 * crushed peanuts" and "no cola, a beer or cider" may ask for what follows the comma.
 */
const LISTED = `(?:sour )?(?!(?:${NOT_FOOD}|${ANY_OF}|${PREPARED})\\b)${WORD}`;
const NO_LIST = new RegExp(
  `\\bno (?:(?:${ANY_OF}) )?${LISTED}(?:, ${LISTED})*(?:, (?:n?or )?| n?or )(?:sour )?$`,
  "u",
);
const REST_OF_LIST = new RegExp(`^(?:${WORD})?(?:, ${LISTED})*,? n?or ${LISTED}[\\s.!)]*$`, "u");
const LAST_IN_LIST = new RegExp(`^(?:${WORD})?[\\s.!)]*$`, "u");

/** True for the wordings that take a food off only when they end the change. */
function endsLeftOut(change: string, start: number, end: number, before: string): boolean {
  if (MAY_KEEP.test(change)) return false;
  // Whole, so "multigrain rather than wheat bread" keeps the bread.
  const whole = change.slice(0, start);
  const after = change.slice(end);
  if (LEAVE.test(before) && LEAVE_OUT.test(after)) return true;
  if (RATHER_THAN.test(whole) && NOTHING_MORE.test(after)) return true;
  if (!NO_LIST.test(whole)) return false;
  return / n?or (?:sour )?$/.test(whole) ? LAST_IN_LIST.test(after) : REST_OF_LIST.test(after);
}

/** True when a change to a dish takes off the food found from `start` to `end`. */
function isTakenOff(change: string, start: number, end: number): boolean {
  const upTo = change.slice(0, end).replace(FIRST_OF_TWO, "");
  const before = upTo.slice(0, upTo.length - (end - start));
  return (
    ORDERED_OFF.test(before) ||
    (SWAPPED.test(before) && SWAPPED_FOR.test(change.slice(end))) ||
    endsLeftOut(change, start, end, before)
  );
}

/**
 * The labels of the rules a food, dish or drink breaks, without repeats. A food the text says is
 * left out doesn't count; when that's unclear, it does. With `isChange`, the text is a change to
 * order, such as "swap the cheese for salsa", where the food taken off doesn't count either.
 */
export function brokenRules(rules: Rule[], food: string, isChange = false): string[] {
  const text = food.toLowerCase();
  const broken = rules.filter((rule) => {
    if (rule.isBroken) return rule.isBroken(text);
    const cleaned = rule.allow ? text.replace(rule.allow, " ") : text;
    return [...cleaned.matchAll(new RegExp(rule.forbid, "g"))].some(({ 0: found, index }) =>
      isChange
        ? !isTakenOff(cleaned, index, index + found.length)
        : !LEFT_OUT.test(cleaned.slice(0, index)),
    );
  });
  return [...new Set(broken.map((rule) => rule.label))];
}

/**
 * For someone who keeps kosher, the foods that put meat and dairy in one meal, or null when none do.
 * `changes` are changes to order, where a food taken off doesn't count.
 */
export function meatWithDairy(
  profile: Profile,
  foods: string[],
  changes: string[] = [],
): { foods: string[]; label: string } | null {
  if (!profile.constraints.includes("kosher")) return null;
  const naming = (rule: Rule) =>
    foods.find((food) => brokenRules([rule], food).length) ??
    changes.find((change) => brokenRules([rule], change, true).length);
  const meat = naming(KOSHER_MEAT);
  const dairy = naming(KOSHER_DAIRY);
  if (meat === undefined || dairy === undefined) return null;
  return { foods: [...new Set([meat, dairy])], label: "not kosher: meat with dairy" };
}

// Prose, such as a recipe step or the reason for a dish, also warns about foods, compares with other
// dishes and names a safe swap by its short name. Whatever isn't clearly one of those counts.
const ALLERGEN = `(?:(?:${ANY_OF}|other|hidden) )?(?:${[
  CONSTRAINT_RULES.gluten_free,
  CONSTRAINT_RULES.dairy_free,
  CONSTRAINT_RULES.nut_free,
  CONSTRAINT_RULES.peanut_free,
  CONSTRAINT_RULES.egg_free,
  CONSTRAINT_RULES.soy_free,
  CONSTRAINT_RULES.shellfish_free,
  CONSTRAINT_RULES.fish_free,
]
  .map((rule) => rule.forbid.source)
  .join("|")}|\\bsesame\\b)`;
const MENTIONED = `${ANY_OF}|hidden|visible|obvious|other|known|extra`;
const DESCRIBED = `(?:(?:${MENTIONED}|${PREPARED}) )*`;
const PLAIN_WORD = `(?!(?:${NOT_FOOD}|\\w+ing)\\b)${WORD} `;

/** Text before a food that is left out, warned about or only compared with. */
const NOT_IN_IT = [
  upToFood(
    `${HAS_NONE}|non|no need for|${NOT_UNDONE}avoid(?:s|ed|ing)?|steers? clear of|away from|beware of|(?:watch|look) out for|` +
      "(?:allergic|allergy|allergies|intolerant|intolerance|sensitive|sensitivity) to",
    MENTIONED,
  ),
  upToFood(
    `${NOT_UNDONE}(?:without(?! (?:raw|whole|fresh)\\b)|skip(?:s|ped|ping)?|omit(?:s|ted|ting)?|(?:leav(?:es?|ing)|left) (?:out|off))|` +
      `in place of|(?<!\\b(?:${PREPARED}) )rather than`,
    `${MENTIONED}|${PREPARED}`,
  ),
  // "Lighter than the peanut noodles", but not "no more than a spoonful of peanut butter".
  new RegExp(
    `\\b(?:unlike|than (?:the|their|other)|compared (?:with|to)) (?:${PLAIN_WORD}){0,4}$`,
    "u",
  ),
  // "Ask whether the sauce has peanuts", but not "ask if you can have peanut sauce".
  new RegExp(
    "\\b(?:ask|check|confirm|verify|find out|skip|avoid)\\b(?!.*\\b(?:add|stir|top|pour|toss|serve|drizzle|mix)\\b)" +
      ".*\\b(?:if|whether|in case)\\b.*(?<!\\b(?:can|could|you|i|to) )" +
      `\\b(?:contains?|has|have|uses?|includes?|is|are|(?:made|cooked|fried|shared|comes) (?:with|in|from)) (?:(?:made|cooked|fried) (?:with|in|from) )?${DESCRIBED}$`,
    "u",
  ),
  new RegExp(
    `\\b(?:check|read|scan|look at)\\b(?: ${WORD}){0,3} (?:labels?|packag\\w+|packet|ingredients?(?: list)?|menu) (?:carefully )?for ${DESCRIBED}$`,
    "u",
  ),
  new RegExp(
    `\\b(?:check for|ask(?: ${WORD}){0,2} about|(?:tell|remind|warn)(?: ${WORD}){1,3} about) ${DESCRIBED}$`,
    "u",
  ),
  // "Avoid sauces made with peanuts"
  new RegExp(
    `\\b${NOT_UNDONE}(?:avoid|skip|steer clear of) (?:${PLAIN_WORD}){1,4}(?:that |which )?(?:containing|contains?|has|have|uses?|with|made (?:with|from)) ${DESCRIBED}$`,
    "u",
  ),
  /\bsize of an? $/,
];
/** "Doesn't use peanuts", unless it goes on to say when to add them. */
const NOT_USED = upToFood(
  `(?<!\\bwhy |\\bif you )(?:${WORD}n['’]t|cannot|not|never)(?: (?!(?:only|just|forget|skip|omit|leave|avoid|without)\\b)${WORD}){0,2} ` +
    "(?:be|use|using|add|include|contain|have|need|(?:made|cooked|served|shared) (?:with|in))",
  `${MENTIONED}|${PREPARED}`,
);
const LATER = /\b(?:until|till|unless|yet|before)\b/;
const TO_SOFTEN = /\bto (?:soften|come|cool|warm|rest|thaw|reach)\b/;
const OPTIONAL = /\bif (?:you (?:like|want|wish|prefer|would)|you['’]d|desired|preferred)\b/;

/** Text after a food that shows the food isn't in it: "peanut allergy", "peanut sauce left off". */
const NOT_IN_IT_AFTER = [
  new RegExp(
    `^\\w*-?(?:(?:, (?:and |or )?| and | or |/| & )${ALLERGEN}-?)*[- ](?:free\\b|allerg(?:y|ies|ic)\\b|intoleran|sensitiv|cross[- ]contact|cross[- ]contamination|contamination|sized?\\b)|^-like\\b`,
  ),
  new RegExp(
    `^\\w*(?: (?!(?:${NOT_FOOD}|is|are|was|were|can|could|may|be)\\b)[\\w-]+){0,2}(?: (?:is|are|was|were|has been|have been))? ` +
      "(?:left (?:off|out)|removed|omitted|skipped|excluded|swapped (?:out|for)|replaced (?:with|by)|off[- ]limits)\\b(?! (?:from|in|on)\\b)",
  ),
  new RegExp(
    `^\\w*(?: (?!(?:${NOT_FOOD})\\b)[\\w-]+){0,2} (?:is|are|was|were)(?:n['’]t| not) (?:used|included|added|present|listed|needed|in)\\b`,
  ),
];
/** "Not safe for a peanut allergy" says the opposite of "safe for a peanut allergy". */
const NOT_SAFE =
  /(?:\b(?:not|never)|n['’]t) (?:[\w-]+ )?(?:suitable|safe|suited|ok|okay|fine|good|recommended|for)\b|\bun(?:safe|suitable)\b/;
/** Tools named after a food, such as a "muffin tin". */
const TOOL =
  /^(?:cookie (?:sheet|cutter|tray|scoop)|(?:muffin|cupcake|cake|bread|pancake|waffle) (?:tin|tray|pan|cup|case|liner|iron|maker|machine|knife|rack)|egg (?:timer|ring|slicer|whisk)|butter (?:knife|dish)|fish (?:slice|spatula|turner)|(?:pasta|noodle) (?:pot|pan|maker))s?\b/;
/** Cooking words that are also foods: "toast the rice", "wrap in foil", "fish out the bay leaf". */
const VERB =
  /^(?:toast (?:the|it|them|each|both|your|in a|until|for (?:\d|about|a)|over|under|on (?:a|both))\b|(?:wrap|dust) (?:the|it|them|each|your|in|up|with|tightly|lightly)\b|cream (?:the|it|together)\b|fish (?:out|them|it)\b)/;
const STARTS_VERB =
  /(?:^|[,(] ?|\b(?:and|to|or|you|lightly|gently|dry|tightly|quickly) )(?:\d+[.)] )?$/;
const TOAST_FIRST =
  /^toast (?!(?:with|and|or|topped|points?|soldiers?|crumbs?|slices?|spread)\b)\w/;

/** Short names a recipe uses for foods of a kind, such as "the pasta" for gluten-free penne. */
const SHORT_NAMES: [name: RegExp, kinds: RegExp][] = [
  [
    /^(?:pastas?|noodles?)$/,
    /\b(?:pastas?|noodles?|spaghetti|penne|macaroni|fettuccin[ei]|linguin[ei]|rigatoni|fusilli|lasagn[ae]|orzo|vermicelli|soba|ramen|udon)\b/,
  ],
  [
    /^(?:breads?|toast|buns?)$/,
    /\b(?:breads?|toast|buns?|rolls?|baguettes?|bagels?|pitas?|ciabatta|sourdough|brioche|naan)\b/,
  ],
  [/^(?:wraps?|tortillas?)$/, /\b(?:wraps?|tortillas?)\b/],
  [/^cheeses?$/, CHEESE],
];
/** Named like a dairy food, but not used in place of one. */
const NOT_A_SWAP =
  /\b(?:\w*nut|almond|cashew|pistachio|macadamia|sunflower|seed|apple|cocoa|shea) butter\b|\bbutter (?:beans?|lettuce|squash)\b|\bcream (?:of|soda)\b/;

/** The part of a name that isn't short for the food: "the oysters" aren't oyster mushrooms. */
const NOT_ITS_NAME =
  /[\w&]+[- ]free\b|\bgf\b|\b(?:oyster(?= (?:mushroom|cracker))|lobster(?= mushroom)|crab(?= apple))/g;

const all = (text: string, pattern: RegExp) => [
  ...text.matchAll(new RegExp(pattern, pattern.flags.replace("g", "") + "g")),
];

/** "Whole milk" or "milk chocolate" isn't short for the oat milk in the ingredients. */
const ANOTHER_KIND = /\b(?:whole|cow['’]s|dairy|regular|real|skimmed|skim|salted|unsalted) $/;

/** Whether `food` can be the short name of a safe food in `foods`, as "milk" is for "oat milk". */
function isSafeSwap(rule: Rule, food: string, foods: string[]): boolean {
  const { allow } = rule;
  if (!allow) return false;
  const endsIn = (name: string) =>
    ` ${name.replace(/s$/, "")}`.endsWith(` ${food.replace(/s$/, "")}`);
  const kinds = SHORT_NAMES.find(([name]) => name.test(food))?.[1];
  return foods.some((text) => {
    for (const { 0: allowed } of all(text, allow)) {
      const swap = allowed.replace(NOT_ITS_NAME, " ");
      if (NOT_A_SWAP.test(swap)) continue;
      if (all(swap, rule.forbid).some(({ 0: name }) => endsIn(name))) return true;
    }
    if (!kinds || brokenRules([rule], text).length) return false;
    return all(text, kinds).some(({ index }) => !LEFT_OUT.test(text.slice(0, index)));
  });
}

/** After a bare comma, the food is in the list only if the list goes on to an "and" or "or". */
const LIST_GOES_ON = new RegExp(
  `^\\w*(?:, ${ALLERGEN})*,? (?:(?:and|&) ${ALLERGEN}|n?or ${WORD})`,
  "u",
);
/** Not the end of the list in "the bread and peanut sauce", where the sauce may be added. */
const LIST_ENDS =
  /^\w*(?:$|[^\w\s-]| (?:and|or|so|but|to|that|which|for|in|on|as|while|by|at|with|is|are|you)\b)/;
const EARLIER_IN_LIST = new RegExp(`${ALLERGEN}(?:, (?:and |n?or )?| and | n?or |/| & )$`);

/** The text before the list of allergens a food is in: "free from " for "free from nuts and egg". */
function beforeList(before: string, after: string): string {
  if (!(/, $/.test(before) ? LIST_GOES_ON : LIST_ENDS).test(after)) return before;
  let start = before;
  while (EARLIER_IN_LIST.test(start)) start = start.replace(EARLIER_IN_LIST, "");
  return start;
}

/** True when a sentence names the food from `start` to `end` without saying it's in the meal. */
function isOnlyMentioned(sentence: string, start: number, end: number, rule: Rule): boolean {
  const before = sentence.slice(0, start);
  const after = sentence.slice(end);
  const named = sentence.slice(start);
  if (TOOL.test(named)) return true;
  if (!NOT_SAFE.test(before) && NOT_IN_IT_AFTER.some((pattern) => pattern.test(after))) return true;
  if (STARTS_VERB.test(before) && VERB.test(named)) return true;
  if (/^(?:\d+[.)] )?$/.test(before) && TOAST_FIRST.test(named)) return true;
  // "Check the soy sauce is gluten-free"
  const label =
    /^(?: (?!(?:and|with|but|or|for)\b)[\w-]+){0,4},? (?:is|are|that['’]s|labell?ed|marked|certified) (?:certified )?((?:\w+[- ]free|gf)\b)/.exec(
      after,
    )?.[1];
  if (label && rule.allow && !label.replace(rule.allow, "").trim()) return true;

  if (OPTIONAL.test(after) || TO_SOFTEN.test(after)) return false;
  if (SWAPPED.test(before) && SWAPPED_FOR.test(after)) return true;
  return [before, beforeList(before, after)].some(
    (text) =>
      NOT_IN_IT.some((pattern) => pattern.test(text)) ||
      (NOT_USED.test(text) && !LATER.test(after)),
  );
}

/** The rules for foods to stay free of: allergies, constraints such as dairy-free, and pregnancy. */
export function allergenRules(profile: Profile): Rule[] {
  return dietRules({
    ...profile,
    constraints: profile.constraints.filter((constraint) => constraint.endsWith("_free")),
    dietStyle: "omnivore",
    dislikes: "",
  });
}

/**
 * The sentences of some prose about a meal that put a food in it which breaks a rule, with the
 * labels of those rules. `foods` is the rest of what's said about the meal, where a food the prose
 * names in short may be a safe one: "the pasta" is fine with "gluten-free pasta". With `isOrder`,
 * the text is about ordering a dish, where "hold the cheese" takes it off.
 */
export function allergensInProse(
  rules: Rule[],
  prose: string,
  foods: string[],
  isOrder = false,
): { text: string; labels: string[] }[] {
  const parts = prose.split(/[.!?;]+(?=\s|$)|\n|\bthen\b/i);
  const others = [...foods, ...parts].map((text) => text.toLowerCase());
  return parts.flatMap((part) => {
    const text = part.replace(/^[\s,]+|[\s,]+$/g, "");
    const sentence = text
      .toLowerCase()
      .replace(/[\s:*"“”_]+/g, " ")
      .trim();
    const broken = rules.filter((rule) => {
      // Blanked rather than cut, so what's found keeps its place in the sentence.
      const checked = rule.allow
        ? sentence.replace(rule.allow, (safe) => " ".repeat(safe.length))
        : sentence;
      return all(checked, rule.forbid).some(({ 0: found, index }) => {
        const end = index + found.length;
        return !(
          isOnlyMentioned(sentence, index, end, rule) ||
          (isOrder && isTakenOff(sentence, index, end)) ||
          (!ANOTHER_KIND.test(sentence.slice(0, index)) &&
            !/^ (?:chocolate|powder)\b/.test(sentence.slice(end)) &&
            isSafeSwap(rule, found, others))
        );
      });
    });
    const labels = [...new Set(broken.map((rule) => rule.label))];
    return labels.length ? [{ text, labels }] : [];
  });
}

/**
 * Checks each meal's title, ingredients and drink against the user's rules, and what a swapped-in
 * pantry meal still needs buying. The instructions and recipe are checked for allergens the
 * ingredients don't show. Returns one line per problem, such as
 * "Lunch: 'whole wheat wrap' (gluten)". Empty means nothing was found. With `toBuy`, the meals stand
 * for their shopping, which comes without a recipe, so how a food is cooked isn't checked.
 */
export function checkMeals(
  profile: Profile,
  meals: Meal[],
  options: { toBuy?: boolean } = {},
): string[] {
  const always = dietRules(profile);
  const alwaysUnseen = allergenRules(profile);
  const problems: string[] = [];
  for (const meal of meals) {
    // Estimates of meals already eaten come without a drink or a recipe.
    const foods = [meal.title, ...meal.ingredients, meal.drink || ""];
    foods.push(...(meal.swap?.alsoNeeds ?? []));
    const steps = [meal.instructions || "", ...(meal.recipe ?? [])];
    // A meal without a title is only the things to buy for one.
    const cooking =
      options.toBuy || !meal.title
        ? []
        : cookingRules(profile, { dish: [meal.title], ingredients: foods.slice(1), steps });
    const rules = [...always, ...cooking];
    const found = new Set<string>();
    const report = (text: string, labels: string[]) => {
      if (labels.length) problems.push(`${meal.slot}: '${text}' (${labels.join(", ")})`);
    };
    for (const item of foods) {
      const labels = brokenRules(rules, item);
      for (const label of labels) found.add(label);
      report(item, labels);
    }
    const mixed = meatWithDairy(profile, foods);
    if (mixed) report(mixed.foods.join("' with '"), [mixed.label]);
    const unseen = [...alwaysUnseen, ...cooking].filter((rule) => !found.has(rule.label));
    for (const step of steps) {
      for (const { text, labels } of allergensInProse(unseen, step, foods)) report(text, labels);
    }
  }
  return [...new Set(problems)];
}

/** True when a meal breaks an allergy, constraint or diet style, not only a dislike. */
export function breaksDietRule(profile: Profile, meals: Meal[]): boolean {
  return checkMeals({ ...profile, dislikes: "" }, meals).length > 0;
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

/** The US legal drinking age. Anyone younger gets no alcohol, whatever they chose. */
export const DRINKING_AGE = 21;

/**
 * Most standard alcoholic drinks today's meals may include: none for non-drinkers, under 21 and
 * during pregnancy, otherwise what is left of the weekly amount after the last six days' plans,
 * capped at the daily limits in the 2020-2025 US dietary guidelines (2 for men, 1 otherwise).
 */
export function drinkingAllowance(
  profile: Pick<Profile, "age" | "drinkingLevel" | "drinksPerWeek" | "sex">,
  options: { pregnancy?: boolean; recentDrinks?: number } = {},
): { maxDrinks: number; note: string } {
  const level = profile.drinkingLevel ?? "none";
  if (level === "none") return { maxDrinks: 0, note: "No alcohol: you don't drink." };
  if (profile.age < DRINKING_AGE) {
    return { maxDrinks: 0, note: `No alcohol: you're under ${DRINKING_AGE}.` };
  }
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

/** Zero-alcohol versions of these are sold as "0.0" or "zero". */
const BEER =
  "beers?|ales?|lagers?|stouts?|ipas?|pilsn?ers?|pilseners?|porters?|heineken|budweiser|guinness|peroni|" +
  "corona(?! beans?)";
// Names match text cleaned by `drinkText`: lower case, without accents or curly apostrophes. A name that
// is also a food says here which foods it isn't.
const ALCOHOL = new RegExp(
  "\\b(?:" +
    [
      "alcohol|alcoholic|booze|boozy|cocktails?|liquors?|spirits|aperitifs?|digestifs?|bitters",
      BEER,
      "ciders?|hefeweizens?|witbiers?|lambics?|saisons?|kolsch|dunkels?|doppelbocks?|bocks?|dubbels?|tripels?",
      "radlers?|shand(?:y|ies)|modelo|bud light|coors|miller lite|michelob|stella artois|tecate|dos equis",
      "white claws?|(?:hard|spiked) (?:seltzers?|lemonades?|kombuchas?|(?:iced )?teas?|coffees?|punch|eggnog|cocoa|hot chocolate)",
      "wines?|prosecco|champagnes?|cava|sherry|vermouth|marsala|sangrias?|frose|gluhwein|glogg|mead|vin santo|vinho verde",
      "merlot|cabernet|sauvignon|chardonnay|pinot|riesling|shiraz|syrah|zinfandel|malbec|tempranillo|moscato",
      "rioja|chianti|bordeaux|burgundy(?! truffles?)|beaujolais|sancerre|chablis|barolo|lambrusco|sauternes",
      // "Port" alone is also a place, and Port Salut is a cheese.
      "madeira(?! cakes?)|(?:tawny|ruby) port|port(?=[- ](?:reduction|sauce|jus|glaze|poached|braised)|\\s*(?:$|[,.;:()/]|(?:and|or|with|for|in|on)\\b))",
      "vodkas?|gins?|rums?|whisk(?:e?ys?|ies)|bourbons?|scotch|tequilas?|reposado|mezcals?|brand(?:y|ies)|cognacs?|armagnac|calvados",
      "grappa|pisco|cachaca|absinthe|a[kq][uv]avit|schnapps|ouzo|raki|arak|eau de vie|slivovitz|moonshine|everclear|pulque",
      "sake|soju|mirin|shochu|umeshu|makgeolli|baijiu|shaoxing",
      "smirnoff|absolut|grey goose|tito'?s|bacardi|captain morgan|jack daniel'?s?|jim beam|jameson|maker'?s mark",
      "johnnie walker|hennessy|jose cuervo|don julio|casamigos|tanqueray|bombay sapphire|beefeater|hendrick'?s",
      "liqueurs?|bailey'?s|kahlua|cointreau|triple sec|grand marnier|curacao|amaretto|disaronno|frangelico|chambord",
      "aperol|campari|cynar|amaro|fernet|chartreuse|drambuie|galliano|midori|sambuca|limoncello|kirsch(?:wasser)?",
      "jagermeister|st\\.?[- ]germain|tia maria|malibu(?! (?:chicken|burgers?))|southern comfort|pimm'?s|advocaat",
      "irish cream|creme de (?:menthe|cacao|cassis|violette|mure|banane)",
      "margaritas?|spritz|mimosas?|mojitos?|negronis?|daiquiris?|(?:apple|mar)tinis?|cosmopolitans?|cosmos?|caipirinhas?",
      "caipiroskas?|mai[- ]tais?|pina coladas?|palomas?|bellinis?|gimlets?|sidecars?(?! of\\b)|boulevardiers?|sazeracs?",
      "manhattans?(?![- ](?:style|clam|chowder|strip|steak))|mint juleps?|highballs?|hot todd(?:y|ies)|bloody (?:mar(?:ys?|ies)|caesars?)",
      "(?:black|white) russians?(?! (?:tomato(?:es)?|rye|bread|kale|dressing)\\b)|micheladas?|cheladas?|long island iced teas?",
      "(?:tom|john) collins|french 75|mules?|dark (?:and|&|'?n'?) stormy|sex on the beach|harvey wallbangers?|screwdrivers?",
      "fuzzy navels?|singapore slings?|planter'?s punch|kir royales?|irish coffees?(?! creamer)|carajillos?|cuba libres?|mezcalitas?",
      "kamikazes?|mudslides?(?! (?:pie|cake|cookies?|brownies?))|jack (?:and|&) coke|jell-?o shots?|lynchburg lemonades?",
      // An "old-fashioned" is a drink, but old-fashioned oats or soup is a food.
      "old[- ]fashioneds?(?=\\s*(?:$|[,.;:()/]|(?:cocktail|and|or|with|made|for|on|in)\\b))",
    ].join("|") +
    ")\\b",
);
/** Up to two words before a drink, as in "virgin frozen strawberry margarita". */
const DRINK_STYLE =
  "(?:(?!(?:and|or|with|plus|for|add|to|the|an?|oil|olive|coconut)\\b)[\\w'-]+ ){0,2}?";
const ALCOHOL_FREE = "non[- ]?alcoholic|alcohol[- ]free|zero[- ]proof|de-?alcoholi[sz]ed";
/**
 * What "non-alcoholic" covers: the words up to one that can start another drink, so "non-alcoholic
 * beer and a negroni" keeps the negroni. "Red or white wine" is still one drink.
 */
const ALCOHOL_FREE_DRINK =
  "(?: (?:red|white) (?:and|or) (?=(?:red|white) wine))?(?:(?!\\b(?:and|or|with|plus|add)\\b)[\\w ])*";
// Alcohol-free drinks, and foods named after a drink or with one in their name.
const ALCOHOL_ALLOW = new RegExp(
  [
    "(?:\\b(?:" + ALCOHOL_FREE + ")|\\b0\\.0%?)" + ALCOHOL_FREE_DRINK,
    "\\b(?:no|without|skip|avoid) (?:alcohol|beer|wine)\\b",
    // Only the drink named goes: "virgin mojito with rum" still has the rum.
    "(?<!\\bextra[- ])\\b(?:virgin|mocktail) " + DRINK_STYLE + ALCOHOL.source,
    ALCOHOL.source + " " + DRINK_STYLE + "mocktails?\\b",
    // After the drink, as in "mojito (virgin)". What follows must end there, so that "red wine,
    // virgin mojito" keeps the wine.
    ALCOHOL.source +
      "[ ,(]+(?:virgin|mocktail|no alcohol|without alcohol|" +
      ALCOHOL_FREE +
      ")(?=\\s*(?:$|[),.;]))",
    "\\b(?:" + BEER + ") (?:0\\.0\\b%?(?: beer)?|zero\\b(?! (?:sugar|carbs?|calories?)))",
    ALCOHOL.source + "(?: wine)? (?:vinegar|vinaigrette)\\b",
    "\\b(?:red wine|white wine|rice wine|wine|cider|sherry|malt|beer|spirits?) vinegar\\b",
    "\\bginger (?:ale|beer)\\b|\\b(?:root|birch) beer\\b|\\bvanilla extract\\b|\\bbourbon vanilla\\b",
    "\\bsugar alcohols?\\b|\\b(?:clam|oyster|mussel|mushroom|pot|cooking) liquor\\b",
    "\\b(?:shrimp|prawn|crab|lobster|oyster|seafood|fruit|juice) cocktails?\\b",
    "\\bcocktail (?:sauce|tomato(?:es)?|onions?|sausages?|shrimp|wieners?|franks?|cucumbers?|peanuts|nuts)\\b",
    "\\bcampari(?:[- ](?:or|vine|on|the|cherry|style))*[- ]tomato(?:es)?\\b|\\btomato(?:es)?[ ,(]+campari\\b",
    "\\bscotch (?:bonnets?|eggs?|broth)\\b|\\bchampagne (?:mango(?:e?s)?|grapes?)\\b",
    "\\bmargarita (?:pizzas?|flatbreads?)\\b|\\bmimosa (?:salad|eggs?)\\b|\\beggs? mimosa\\b|\\bspritz (?:of|cookies?)\\b",
    "\\b(?:pina colada|mojito|daiquiri|margarita)[- ](?:flavou?red |inspired |style )?(?:protein |green )?(?:smoothies?|overnight oats|oatmeal|yogurt|parfaits?|chia|fruit salad|shakes?)\\b",
    "\\b(?:irish cream|bailey'?s|amaretto|kahlua) (?:flavou?red )?(?:coffee )?(?:creamer|syrup)\\b",
    "\\boat(?:s|meal)[ ,(]+old[- ]fashioned\\b|\\bold[- ]fashioned[ ,(]+(?:(?!with\\b)\\w+[-, )(]+){0,3}?oat(?:s|meal)\\b",
  ].join("|"),
  "g",
);

/** The text as the alcohol patterns read it. Rosé becomes "rose wine", unlike rose water. */
function drinkText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFC")
    .replace(/\brosé(?: wine)?(?! (?:pasta|sauce|tteokbokki))/g, "rose wine")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[‘’]/g, "'");
}

/** True when the text names an alcoholic drink or ingredient, ignoring alcohol-free swaps. */
export function mentionsAlcohol(text: string): boolean {
  return ALCOHOL.test(drinkText(text).replace(ALCOHOL_ALLOW, " "));
}

const MEASURE =
  "(?:shots?|splash(?:es)?|dash(?:es)?|glass(?:es)?|bottles?|cans?|pints?|floats?) of (?:the )?";
/**
 * Words that may come between "skip the" and the alcohol, as in "a shot of" or "red" wine. They
 * stay where they show that a drink is still wanted: after a comma, as in "no cola, glass of
 * wine", and the kind after "rather than", as in "gold rather than dark rum".
 */
const ALCOHOL_MEASURE = new RegExp(
  `(?<!, (?:an? )?)\\b(?:${MEASURE}|(?<!\\brather than (?:(?:the|an?|any) )?(?:${MEASURE})?)(?:${DRINK_KIND}) )` +
    `(?=(?:${MEASURE}|(?:${DRINK_KIND}) )*${ALCOHOL.source})`,
  "g",
);

/**
 * True when a change to a dish or drink, such as "add a shot of rum", puts alcohol in. Alcohol the
 * change takes off, as in "swap the wine for sparkling water", doesn't count; when that's unclear,
 * it does.
 */
export function addsAlcohol(change: string): boolean {
  const text = drinkText(change)
    .replace(ALCOHOL_ALLOW, (allowed) => {
      // "No beer" stays, so isTakenOff can read the whole of "no beer or wine".
      if (/^(?:no|without|skip|avoid) /.test(allowed)) return allowed;
      // In "swap the alcohol-free beer for a lager", the alcohol-free drink ends at "for".
      const rest = allowed.search(/\bfor\b/);
      return rest < 0 ? " " : ` ${allowed.slice(rest)}`;
    })
    .replace(ALCOHOL_MEASURE, "");
  return [...text.matchAll(new RegExp(`${ALCOHOL.source}(?!-free\\b)`, "g"))].some(
    ({ 0: found, index }) => !isTakenOff(text, index, index + found.length),
  );
}

const HALAL_LABELLED = new RegExp(
  `(?<!\\b(?:non|not|never)[- ])\\bhalal(?:[- ]certified)? (?:(?:red|white|cooking|rice) )*${ALCOHOL.source}|${ALCOHOL.source}${labelAfter("halal")}`,
  "g",
);
/** Alcohol in a food or drink, for halal. Vinegar and alcohol-free drinks pass. */
const HALAL_ALCOHOL: Rule = {
  label: "not halal",
  forbid: ALCOHOL,
  isBroken: (food) => addsAlcohol(drinkText(food).replace(HALAL_LABELLED, " ")),
};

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

/** The problems from `checkMealLimits` that are about the day's calorie and macro targets. */
export const MACRO_MISS = /^meals (add up to \d+ kcal|have \d+ g )/;

/**
 * Checks a day's meals against the calorie and macro targets and the user's budget, cooking and
 * eating time, drinking limit, eating times and recipes. Returns one line per problem, worded
 * for the model to fix. Empty means the plan fits. With kidney disease, protein is never too low,
 * only too high.
 */
export function checkMealLimits(
  profile: Profile,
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
  if (hasKidneyDisease(profile)) {
    // Wide enough for a clinician's higher number, and for one small meal's rounding.
    if (protein > Math.max(targets.proteinG * 1.5, targets.proteinG + 15)) {
      problems.push(
        `meals have ${protein} g protein, too much with kidney disease: keep to about ${targets.proteinG} g, or to the clinician's number when the medical notes give one`,
      );
    }
  } else if (protein < targets.proteinG * 0.9) {
    problems.push(`meals have ${protein} g protein but the target is ${targets.proteinG} g`);
  }
  const carbs = total("carbsG");
  const keto = plannedDietStyle(profile) === "keto";
  if (carbs > targets.carbsG * 1.2 + (keto ? 10 : 0) || (!keto && carbs < targets.carbsG * 0.8)) {
    // Diabetes in pregnancy often comes with a clinician's own carb limit, which wins.
    const flags = medicalFlags(profile);
    const theirs =
      carbs < targets.carbsG && flags.includes("pregnancy") && flags.includes("diabetes")
        ? ", or the clinician's number when the medical notes give one"
        : "";
    problems.push(`meals have ${carbs} g carbs but the target is ${targets.carbsG} g${theirs}`);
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

  problems.push(...checkDrinks(meals, limits));
  return [...new Set(problems)];
}

/** Checks a day's meals against the drinking limit alone. Returns one line per problem. */
export function checkDrinks(
  meals: Meal[],
  limits: Pick<MealLimits, "maxDrinks" | "drinkingNote">,
): string[] {
  const problems: string[] = [];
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
  return problems;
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
