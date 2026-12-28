/** Everything the user tells the coach on the profile page. Stored in metric units. */
export interface Profile {
  name: string;
  age: number;
  sex: "male" | "female" | "other";
  heightCm: number;
  weightKg: number;
  units: "metric" | "imperial";

  goal: Goal;
  targetWeightKg: number | null;
  goalNotes: string;

  experience: "beginner" | "intermediate" | "advanced";
  /** "coach" lets the coach pick the days; "fixed" trains on trainingDays. */
  trainingDaysMode: TrainingDaysMode;
  /** Weekdays to train, 0 = Sunday. Kept, but unused, while the coach picks the days. */
  trainingDays: number[];
  /** "auto" lets the coach pick the length from experience (see sessionLength in training.ts). */
  sessionMinutes: number | CoachDecides;
  /**
   * The most training sessions in one day, the main workout included, from 1 to
   * MAX_SESSIONS_PER_DAY; "auto" lets the coach add sessions (a separate OT block, a nightly stretch).
   */
  maxSessionsPerDay: number | CoachDecides;
  /** The main place's name, such as "WPI apartment". Empty when the user never named it. */
  placeName: string;
  trainingLocation: TrainingLocation;
  equipment: Equipment;
  homeEquipment: string;
  gymEquipment: string;
  /** Other places the user trains. Stays say which days they are at one. */
  otherPlaces: TrainingPlace[];
  /** "auto" lets the exercise agent pick the split. */
  preferredSplit: SplitId | "auto";
  activityLevel: "sedentary" | "light" | "moderate" | "active";

  conditions: string[];
  injuries: string;
  medications: string;
  medicalNotes: string;
  /** "YYYY-MM-DD", or null when not given. Read only while a condition or note flags pregnancy. */
  pregnancyDueDate: string | null;
  doctorCleared: boolean;
  /** Every PT and OT program, current or past, in the order the person listed them. */
  therapies: TherapyProgram[];

  dietStyle: DietStyle;
  constraints: Constraint[];
  allergies: string;
  dislikes: string;
  favoriteMeals: string;
  /** "auto" lets the diet agent choose 2 to 6 meals and snacks. */
  mealsPerDay: number | CoachDecides;
  /** "auto" means no daily cooking limit: the user leaves it to the coach. */
  cookingMinutes: number | CoachDecides;
  /** "auto" means no per-meal eating limit: the user leaves it to the coach. */
  eatingMinutes: number | CoachDecides;
  foodBudgetAmount: number | null;
  foodBudgetPeriod: BudgetPeriod;
  foodBudgetNotes: string;
  drinkingLevel: DrinkingLevel;
  drinksPerWeek: number | null;
  drinkingNotes: string;
  dietNotes: string;

  /** evening plans tomorrow at planTime; morning plans today at planTime. */
  planMode: "evening" | "morning";
  planTime: string;
  historyDays: number;
}

/** A profile value the user left for the coach to decide, like preferredSplit's "auto". */
export const COACH_DECIDES = "auto";
export type CoachDecides = typeof COACH_DECIDES;

export const GOALS = [
  "lose_fat",
  "build_muscle",
  "strength",
  "recomposition",
  "endurance",
  "general_health",
] as const;
export type Goal = (typeof GOALS)[number];

/** The id of the profile's own place, whose equipment is the profile's. */
export const MAIN_PLACE_ID = "main";
/** What the main place is called until the user names it. */
export const MAIN_PLACE_LABEL = "Main location";

/**
 * Another place the user trains, such as their parents' house, with the equipment there and,
 * optionally, its own kitchen and food.
 */
export interface TrainingPlace {
  id: string;
  name: string;
  trainingLocation: TrainingLocation;
  equipment: Equipment;
  homeEquipment: string;
  gymEquipment: string;
  /** The daily cooking limit there, in minutes. Absent: the main location's. */
  cookingMinutes?: number;
  /** Where most food comes from there, as in Travel mode. Absent: as at the main location. */
  foodSource?: FoodSource;
}

/**
 * Days, "YYYY-MM-DD" from and to inclusive, at one place. Days no stay covers are at the main place.
 * A stay with no `to` is open-ended: it runs until the user changes it.
 */
export interface Stay {
  placeId: string;
  from: string;
  to?: string;
}

/** The place a plan was made for, kept so a later change of place can be spotted. */
export interface PlanPlace {
  id: string;
  name: string;
}

export const TRAINING_DAYS_MODES = ["fixed", "coach"] as const;
export type TrainingDaysMode = (typeof TRAINING_DAYS_MODES)[number];

export const TRAINING_LOCATIONS = ["gym", "home", "both"] as const;
export type TrainingLocation = (typeof TRAINING_LOCATIONS)[number];

/** Going to the gym or staying home, chosen for one day on the dashboard. */
export const TRAINING_CHOICES = ["gym", "home"] as const;
export type TrainingChoice = (typeof TRAINING_CHOICES)[number];

/** A day's gym-or-home choice; null leaves the day as the location is set. */
export interface TrainingChoiceDay {
  date: string;
  choice: TrainingChoice | null;
}

export const EQUIPMENT = ["full_gym", "home_barbell", "dumbbells", "bands", "bodyweight"] as const;
export type Equipment = (typeof EQUIPMENT)[number];

export const BUDGET_PERIODS = ["daily", "weekly", "monthly"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

export const DRINKING_LEVELS = ["none", "occasional", "moderate", "regular"] as const;
export type DrinkingLevel = (typeof DRINKING_LEVELS)[number];

/** The most training sessions one day can hold, the main workout included. */
export const MAX_SESSIONS_PER_DAY = 4;

/** "unspecified" is for programs saved before PT and OT were told apart. */
export const THERAPY_KINDS = ["pt", "ot", "unspecified"] as const;
export type TherapyKind = (typeof THERAPY_KINDS)[number];

/** The most PT and OT programs one profile can hold. */
export const MAX_THERAPIES = 20;

/** One physical or occupational therapy program, for one condition. */
export interface TherapyProgram {
  kind: TherapyKind;
  /** Whether the person attends it now. Only active programs shape workouts. */
  active: boolean;
  condition: string;
  recommendedExercises: string;
  clinicianRestrictions: string;
}

export const SPLITS = [
  "full_body",
  "upper_lower",
  "ppl",
  "ppl_upper_lower",
  "ppl_x2",
  "full_body_conditioning",
] as const;
export type SplitId = (typeof SPLITS)[number];

export const DIET_STYLES = [
  "omnivore",
  "vegetarian",
  "vegan",
  "pescatarian",
  "mediterranean",
  "keto",
  "paleo",
] as const;
export type DietStyle = (typeof DIET_STYLES)[number];

export const CONSTRAINTS = [
  "gluten_free",
  "dairy_free",
  "nut_free",
  "peanut_free",
  "egg_free",
  "soy_free",
  "shellfish_free",
  "fish_free",
  "pork_free",
  "low_sodium",
  "low_fodmap",
  "halal",
  "kosher",
] as const;
export type Constraint = (typeof CONSTRAINTS)[number];

export const CONDITIONS = [
  "hypertension",
  "heart_condition",
  "type1_diabetes",
  "type2_diabetes",
  "kidney_disease",
  "asthma",
  "osteoporosis",
  "arthritis",
  "pregnancy",
  "lower_back_pain",
  "recent_surgery",
] as const;

export const EXTERNAL_WORKOUT_INTENSITIES = ["low", "moderate", "high"] as const;

export interface ExternalWorkout {
  type: string;
  durationMinutes: number;
  intensity: (typeof EXTERNAL_WORKOUT_INTENSITIES)[number];
}

export interface Readiness {
  date: string;
  status: "unlogged" | "ready" | "reduced" | "recovery";
  latestSleep: { date: string; hours: number } | null;
  /** Recent external activity, weighted by effort and recency, in moderate-equivalent minutes. */
  externalLoad: number;
  externalWorkouts: (ExternalWorkout & { date: string; load: number })[];
  reasons: string[];
}

/** What the user reports at the end of a day. Every field but date is optional. */
export interface CheckIn {
  date: string;
  weightKg?: number;
  workout?: "done" | "partial" | "skipped" | "rest";
  /** 1-10, how hard the session felt. */
  rpe?: number;
  /** 0 none, 1 mild, 2 moderate, 3 severe. */
  soreness?: number;
  /** Any pain, especially joint pain. Not soreness. */
  pain?: string;
  /** Loads, reps or anything worth remembering for progression. */
  workoutNotes?: string;
  mealAdherence?: "all" | "most" | "some" | "none";
  mealNotes?: string;
  /** 1-5. */
  energy?: number;
  sleepHours?: number;
  externalWorkouts?: ExternalWorkout[];
  /** How each of the day's extra sessions went. Missing on check-ins made before they could say. */
  extraSessions?: ExtraSessionCheckIn[];
}

/** A partial report of a day: null clears that answer, and one left out stays as it was. */
export type CheckInUpdate = Pick<CheckIn, "date"> & {
  [K in Exclude<keyof CheckIn, "date">]?: CheckIn[K] | null;
};

/** One day in the dashboard's calendar: its workout and how that went, null when not saved. */
export interface PastDaySummary {
  date: string;
  title: string | null;
  status: CheckIn["workout"] | null;
}

export const EXTRA_SESSION_STATUSES = ["done", "partial", "skipped"] as const;

/**
 * What the user reports for one of the day's extra sessions: its own check-in, as the main
 * session's is the workout, rpe, pain and workoutNotes fields on the CheckIn.
 */
export interface ExtraSessionCheckIn {
  /** Which session, from extraSessionKeys(): stable while the plan keeps the session's title. */
  key: string;
  /** The session's title when it was reported, kept in case the plan is rebuilt without it. */
  title: string;
  status: (typeof EXTRA_SESSION_STATUSES)[number];
  /** 1-10, how hard the session felt. */
  rpe?: number;
  /** Any pain during it, especially joint pain. */
  pain?: string;
  /** Loads, reps or anything else worth remembering about it. */
  notes?: string;
}

export interface Split {
  id: SplitId;
  label: string;
  /** Session types, in the order they rotate. */
  rotation: string[];
  why: string;
}

export interface ExerciseItem {
  name: string;
  sets: number;
  reps: string;
  rest: string;
  intensity: string;
  notes: string;
  /** What it works, main muscles first. Missing on plans made before the guided workout. */
  muscles?: string[];
  /** How to do it, in a sentence or two. Missing on plans made before the guided workout. */
  description?: string;
}

export interface WorkoutPlan {
  title: string;
  sessionType: string;
  rest: boolean;
  durationMinutes: number;
  warmup: string[];
  exercises: ExerciseItem[];
  cooldown: string[];
  cautions: string[];
  rationale: string;
  /**
   * Sessions besides the main one, such as OT exercises kept apart from the workout or a nightly
   * stretch. Missing on plans made before a day could hold more than one session.
   */
  extraSessions?: ExtraSession[];
}

/** A training session on the same day as the main workout, at another time. */
export interface ExtraSession {
  title: string;
  /** When in the day, such as "Evening" or "Before bed". */
  timing: string;
  durationMinutes: number;
  exercises: ExerciseItem[];
  notes: string;
}

export interface Meal {
  slot: string;
  title: string;
  /** When to eat it, as 24-hour "HH:MM". Empty only on plans made before eating times. */
  suggestedTime: string;
  ingredients: string[];
  /** A short summary of how to make it. */
  instructions: string;
  /** Step-by-step recipe. Empty for no-prep meals, such as a piece of fruit. */
  recipe: string[];
  prepMinutes: number;
  /** How long the meal takes to eat, within the profile's eatingMinutes. */
  eatingMinutes: number;
  /** The model's estimate of the ingredients' cost, in the user's budget currency. */
  estimatedCost: number | null;
  /** What to drink with it, such as "Sparkling water" or "1 glass red wine (150 ml)". */
  drink: string;
  /** Standard alcoholic drinks in this meal, counted toward the drinking allowance. */
  alcoholDrinks: number;
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  /** Set when the person put this meal in the plan themselves, in place of the coach's. */
  swap?: MealSwap;
}

/** What a meal the coach writes on request is made from: their ingredients, or anything. */
export type MealWriteKind = "pantry" | "coach";

/** A meal of the day the person hasn't chosen yet. `slot` is unique within the day. */
export interface MealSlot {
  slot: string;
  /** "HH:MM". */
  suggestedTime: string;
}

/** How a planned meal came to be the person's choice rather than the coach's. */
export interface MealSwap {
  /**
   * "own": their food and numbers, no model. "pantry": written from ingredients they had.
   * "coach": any meal, written because they asked for one.
   */
  kind: "own" | MealWriteKind;
  at: string;
  /** The coach's meal it took the place of, which undoing the swap puts back. Null for an extra. */
  original: Meal | null;
  /** The slot it was chosen for on a day that asks, which undoing it opens again. */
  slot?: MealSlot;
  /** The model that wrote a pantry meal. Empty for their own meal. */
  model: string;
  /** The ingredients they said they had, for a pantry meal. */
  have: string[];
  /** What a pantry meal needs beyond those ingredients and basic staples. */
  alsoNeeds: string[];
}

/** A planned meal named by its place in the day's list and its title, so a stale one is refused. */
export interface MealRef {
  index: number;
  title: string;
}

/** A meal written because the person asked, waiting for them to add it or discard it. */
export interface PantryMealProposal {
  id: string;
  date: string;
  createdAt: string;
  model: string;
  kind: MealWriteKind;
  /** The planned meal it would take the place of, or null when it fills a slot or is an extra. */
  replaces: (MealRef & { slot: string }) | null;
  /** The slot not chosen yet that it would fill, or null. */
  slot: string | null;
  /** The ingredients they said they had. */
  have: string[];
  /** The calories and macros it was aimed at. */
  aim: Macros;
  /** Says how the aim was chosen when it puts the day over its target. Empty otherwise. */
  note: string;
  meal: Meal;
  alsoNeeds: string[];
  notes: string;
  /** Ingredients that may break a constraint, from the app's own check. */
  warnings: string[];
  /** Time or recipe problems the model didn't fix. */
  issues: string[];
}

/** The day's food budget, time and drinking limits the meals are planned and checked against. */
export interface MealLimits {
  /** Daily food spend from the profile budget, or null when the user set none. */
  dailyBudget: number | null;
  /** How the daily budget was worked out, such as "80 weekly ÷ 7". Empty when none is set. */
  budgetNote: string;
  /** Total cooking and prep minutes for the day, or null when the user left it to the coach. */
  cookingMinutes: number | null;
  /** Most minutes any one meal should take to eat, or null when the user left it to the coach. */
  eatingMinutes: number | null;
  /** Most standard alcoholic drinks allowed in today's plan. */
  maxDrinks: number;
  /** Plain words on the drinking limit and why. */
  drinkingNote: string;
}

/** The day's totals against its limits, shown with the meals. */
export interface MealGuidance extends MealLimits {
  /** Sum of the meals' cost estimates, or null when any meal has none. */
  estimatedCost: number | null;
  /** Sum of the meals' prep minutes. */
  totalPrepMinutes: number;
  /** Standard alcoholic drinks in the plan. */
  drinks: number;
}

export interface Targets {
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  why: string[];
  /** The line of `why` to show beside the targets: something to check with a clinician. */
  caution?: string;
}

export interface MealPlan {
  targets: Targets;
  meals: Meal[];
  /**
   * Set on a day that asks what the person wants for each meal: the slots still to choose, empty
   * once they all are. Missing on a day whose meals the coach wrote.
   */
  open?: MealSlot[];
  hydration: string;
  groceryList: string[];
  rationale: string;
  /** Ingredients and groceries that may break a constraint, from the app's own check, not the model's. */
  warnings: string[];
  /** Budget, time, drinking, eating time and recipe limits. Missing on older plans. */
  guidance?: MealGuidance;
  /** Budget, time, drinking, timing or recipe problems the model didn't fix, from the app's check. */
  issues?: string[];
  /**
   * Says that the targets have changed since the meals were sized to them. Worked out when the plan
   * is shown, never saved.
   */
  targetsNote?: string;
  /** Set once the person accepted a rebalance of the meals still to come after logging a meal. */
  rebalanced?: MealRebalance;
}

/** What an accepted rebalance changed in a day's meals. */
export interface MealRebalance {
  at: string;
  /** The model that wrote the rebalanced meals. */
  model: string;
  /** The logged meals it was made for, so it isn't offered again until another is logged. */
  forLogs: string[];
  /** Those meals' numbers then, so correcting one offers it again. Missing on older plans. */
  forNumbers?: CountedMeal[];
  /** Titles of the planned meals it replaced. */
  replaced: string[];
  /** Why the meals were aimed where they were, such as being held at the minimums. */
  note: string;
  rationale: string;
}

/** The numbers of a logged meal that decide what's left of the day, by the meal's id. */
export type CountedMeal = Pick<LoggedMeal, "id" | "alcoholDrinks"> & Macros;

/** Calories and macros, without the day's reasons. */
export type Macros = Pick<Targets, "calories" | "proteinG" | "carbsG" | "fatG">;

/** Rebalanced meals waiting for the person to accept or discard them. Nothing is saved yet. */
export interface RebalanceProposal {
  id: string;
  date: string;
  createdAt: string;
  model: string;
  /** "HH:MM" when it was made: planned meals before this were kept as eaten. */
  now: string;
  /** The planned meals the rebalanced ones take the place of. */
  replaces: { slot: string; title: string }[];
  /** The meals still to come that the person chose themselves, which stay as they are. */
  keeps: { slot: string; title: string }[];
  /** What's left of today's targets once the logged, eaten and chosen meals are counted. Can be negative. */
  left: Macros;
  /** What the rebalanced meals aim at: what's left, but never under the sensible minimums. */
  aim: Macros;
  /** Says when the day misses its targets: the minimums won, or a kept meal takes it off them. */
  note: string;
  meals: Meal[];
  rationale: string;
  /** Ingredients that may break a constraint, from the app's own check. */
  warnings: string[];
  /** Budget, time, drinking, timing or size problems the model didn't fix. */
  issues: string[];
}

export interface UserAccount {
  id: string;
  username: string;
  /** Null for an account that signs in through Cloudflare Access. Its username is the email. */
  passwordHash: string | null;
  createdAt: string;
  /** Set on the first account when it took over the data from before there were accounts. */
  adoptedSingleUserData?: true;
  /**
   * Set while the old file of that data couldn't be removed: a hash of each item the account was
   * given from it, so what is added there later can be told from what was changed here.
   */
  broughtFromSingleUser?: Record<string, string>;
}

export interface PublicUser {
  id: string;
  username: string;
}

export interface DayPlan {
  date: string;
  createdAt: string;
  split: Split;
  /** Flags from the medical profile and recent check-ins that shaped the plan. */
  flags: string[];
  workout: WorkoutPlan;
  meals: MealPlan;
  /** The models that wrote each part. */
  models: { exercise: string; diet: string };
  /** The trip this plan was adapted to. Missing on home plans. */
  travel?: PlanTravel;
  /** The place it was made for, when the profile has more than one. */
  place?: PlanPlace;
  /** The day's gym-or-home choice it was made for. Missing when the day had none. */
  trainingChoice?: TrainingChoice;
  /** A hash of the diet rules its meals were planned for, to tell when they have changed. */
  dietRules?: string;
  /**
   * The weight its targets were worked out with, and a hash of the profile and the numbers it gives
   * at that weight, to tell when either has changed. Missing on older plans.
   */
  targetsFor?: { weightKg: number; key: string };
}

/** One earlier day's main meals and workout, kept to avoid repeating them. */
export interface HistoryDay {
  date: string;
  /** Titles of the day's main meals (every meal except snacks). */
  mainMeals: string[];
  /** The day's session, or null on a rest day or when it had no exercises. */
  workout: { title: string; sessionType: string; exercises: string[] } | null;
}

/** One line on the shopping list: an ingredient with its quantity summed over the week. */
export interface ShoppingItem {
  /** Stable id from the ingredient name and unit, used to tick it off. */
  key: string;
  name: string;
  /** "g", "ml", "cup", "tbsp", "tsp" or "" for plain counts. Weights and volumes are metric. */
  unit: string;
  /** The summed amount in `unit`, or null when the plans gave none (such as "salt to taste"). */
  quantity: number | null;
  /** The amount worded for display, such as "1.2 kg", "3" or "as needed". */
  amount: string;
  /** How many meals use it. */
  uses: number;
  /** Dietary rules this ingredient may break, from the app's own check. Empty when none. */
  flags: string[];
  checked: boolean;
  /** The locations whose meals use it, set only when the list spans more than one location. */
  places?: string[];
  /** How much was ticked off before the meals changed to need more, worded for display. */
  had?: string;
}

/** How much of a shopping line, by its key, was bought. Null when the plans gave no amount. */
export interface BoughtAmount {
  key: string;
  quantity: number | null;
}

/** A user's aggregated shopping list for a run of days, with the ticks they have made. */
export interface ShoppingList {
  startDate: string;
  endDate: string;
  days: number;
  createdAt: string;
  items: ShoppingItem[];
  /** Days in the range that have a plan. */
  plannedDates: string[];
  /** Sum of the meals' cost estimates, or null when any meal has none. */
  estimatedCost: number | null;
  /** The profile's food budget over these days, or null when the user set none. */
  budget: number | null;
  budgetNote: string;
  /** True or false when both a budget and an estimate exist; null when either is missing. */
  withinBudget: boolean | null;
  /** Budget and dietary problems found, from the app's check. */
  warnings: string[];
  /** The location of each planned day, in order of first day. Absent on lists made before. */
  places?: { name: string; dates: string[] }[];
  /**
   * Whether the list is split by location: it notes each item's locations when the days span
   * more than one, or says it isn't split. Empty for someone with one location.
   */
  placeNote?: string;
  /** Meals its days still ask about, whose food isn't on it. Absent on lists made before. */
  unchosen?: number;
  /**
   * The meals it was made from, without their recipes, to check against the diet rules again when
   * those change. Absent on lists made before, and never sent to the page.
   */
  meals?: Meal[];
  /**
   * What was ticked off for meals that have changed since: items that need more now, or that no
   * meal needs. Kept so a tick comes back with its meal. Never sent to the page.
   */
  bought?: BoughtAmount[];
  /**
   * Whether the days' meals need other food than the list asks for. Worked out when the list is
   * read, never saved, and absent once its last day is over.
   */
  outdated?: boolean;
}

/** Where most of a trip's food comes from. Sets how much cooking the meal plan may ask for. */
export const FOOD_SOURCES = [
  "restaurants",
  "restaurants_and_convenience",
  "convenience_store",
  "grocery_no_kitchen",
  "kitchenette",
  "full_kitchen",
] as const;
export type FoodSource = (typeof FOOD_SOURCES)[number];

/**
 * A trip in Travel mode. While a trip is active, plans use its equipment and food source in place
 * of the home profile's; the saved profile itself is never changed.
 */
export interface Trip {
  id: string;
  location: string;
  /** Length of the trip in days, counting the start day. */
  durationDays: number;
  /** The day the trip started, "YYYY-MM-DD". */
  startDate: string;
  /** The trip's last day, "YYYY-MM-DD". After it the trip ends on its own. */
  endDate: string;
  /** What the user can train with while away. */
  equipment: Equipment;
  /** Specifics, such as "hotel gym with dumbbells to 25 kg". */
  equipmentNotes: string;
  primaryFoodSource: FoodSource;
  /** Specifics, such as "hotel breakfast buffet included". */
  foodNotes: string;
  active: boolean;
  startedAt: string;
  /** When the trip was ended by hand or found past its last day. Null while active. */
  endedAt: string | null;
}

/** The trip a plan was adapted to, kept on the plan so it can be shown and rebuilt at home. */
export interface PlanTravel {
  tripId: string;
  location: string;
  equipment: Equipment;
  primaryFoodSource: FoodSource;
}

/** Remaining calorie and macro budget for the day before ordering out. */
export interface MacroRemaining {
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
}

/** One ranked meal or drink option recommended from a menu. */
export interface DiningRecommendationItem {
  rank: number;
  name: string;
  category: "meal" | "drink";
  description: string;
  /** Ordering tweaks to fit dietary rules or macros, such as "dressing on the side". */
  modifications: string[];
  /** Key ingredients or allergens to verify when ordering. */
  ingredients: string[];
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  /** Standard alcoholic drinks in this item (0 for meals and non-alcoholic drinks). */
  alcoholDrinks: number;
  why: string;
  /** Dietary, allergy, or drinking-limit problems flagged by the app's own check. */
  warnings: string[];
}

/** Ranked meal and drink recommendations for Going Out to Eat. */
export interface DiningRecommendation {
  meals: DiningRecommendationItem[];
  drinks: DiningRecommendationItem[];
  /** Deterministic warnings across all recommended items. */
  warnings: string[];
  notes: string;
}

/** The calories and nutrients of one eaten food or meal, as estimated or entered. */
export interface Nutrition {
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  fiberG: number;
  sugarG: number;
  sodiumMg: number;
  /** Standard alcoholic drinks, counted toward the drinking allowance. */
  alcoholDrinks: number;
}

/** The planned meal a logged meal was eaten instead of. */
export interface ReplacedMeal {
  slot: string;
  title: string;
}

/** One food the model saw in a meal photo, with its estimated portion. */
export interface MealItem {
  name: string;
  portion: string;
  calories: number;
}

/** The model's estimate of a photographed or described meal, before the user approves it. */
export interface MealEstimate extends Nutrition {
  date: string;
  replaces: ReplacedMeal | null;
  title: string;
  items: MealItem[];
  confidence: "low" | "medium" | "high";
  notes: string;
  /** Foods that may break the user's allergies, constraints or diet, from the app's own check. */
  warnings: string[];
  /** Why the numbers may be wrong, when they still failed the app's checks. */
  numberWarnings: string[];
  source: "photo" | "description";
  model: string;
}

/**
 * Where a logged meal's numbers came from: the model's estimate from a photo or a description, or
 * a dish Going Out to Eat recommended from a menu.
 */
export type MealSource = "photo" | "description" | "menu";

/** A meal the user ate and approved, kept in their history. The photo itself is never kept. */
export interface LoggedMeal extends Nutrition {
  id: string;
  date: string;
  createdAt: string;
  replaces: ReplacedMeal | null;
  title: string;
  items: MealItem[];
  source: MealSource;
  /** The model that made the estimate (or the menu recommendation) the user approved. */
  model: string;
  /** True when the user changed any of the model's numbers before approving. */
  edited: boolean;
}

/** A planned meal on a day with logged meals, and the logged meal that replaced it, if any. */
export interface PlannedMealStatus {
  slot: string;
  title: string;
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  alcoholDrinks: number;
  /** The id of the logged meal eaten instead, or null when the planned meal still counts. */
  replacedBy: string | null;
}

/** What a day adds up to once logged meals stand in for the planned ones they replaced. */
export interface DayIntake {
  date: string;
  planned: PlannedMealStatus[];
  logged: LoggedMeal[];
  /** Planned meals not replaced, plus every logged meal. Plans have no fiber, sugar or sodium. */
  totals: Pick<Nutrition, "calories" | "proteinG" | "carbsG" | "fatG" | "alcoholDrinks">;
  /** Logged meals alone. */
  loggedTotals: Nutrition;
}

/** One saved Going Out to Eat recommendation session, persisted per user. */
export interface DiningRecord {
  id: string;
  date: string;
  createdAt: string;
  venue: string;
  sourceType: "text" | "image";
  menuSummary: string;
  imageName?: string;
  remainingMacros: MacroRemaining;
  maxDrinksToday: number;
  drinkingNote: string;
  /** Active trip context when linked from Travel mode or ordered while travelling. */
  travel?: PlanTravel;
  recommendations: DiningRecommendation;
  model: string;
}
