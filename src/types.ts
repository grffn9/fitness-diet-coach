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
  /** Weekdays to train, 0 = Sunday. */
  trainingDays: number[];
  sessionMinutes: number;
  trainingLocation: TrainingLocation;
  equipment: Equipment;
  homeEquipment: string;
  gymEquipment: string;
  /** "auto" lets the exercise agent pick the split. */
  preferredSplit: SplitId | "auto";
  activityLevel: "sedentary" | "light" | "moderate" | "active";

  conditions: string[];
  injuries: string;
  medications: string;
  medicalNotes: string;
  doctorCleared: boolean;
  otPt: OtPtStatus;

  dietStyle: DietStyle;
  constraints: Constraint[];
  allergies: string;
  dislikes: string;
  favoriteMeals: string;
  mealsPerDay: number;
  cookingMinutes: number;
  eatingMinutes: number;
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

export const GOALS = [
  "lose_fat",
  "build_muscle",
  "strength",
  "recomposition",
  "endurance",
  "general_health",
] as const;
export type Goal = (typeof GOALS)[number];

export const TRAINING_LOCATIONS = ["gym", "home", "both"] as const;
export type TrainingLocation = (typeof TRAINING_LOCATIONS)[number];

export const EQUIPMENT = ["full_gym", "home_barbell", "dumbbells", "bands", "bodyweight"] as const;
export type Equipment = (typeof EQUIPMENT)[number];

export const BUDGET_PERIODS = ["daily", "weekly", "monthly"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

export const DRINKING_LEVELS = ["none", "occasional", "moderate", "regular"] as const;
export type DrinkingLevel = (typeof DRINKING_LEVELS)[number];

export interface OtPtStatus {
  enrolled: boolean;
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
  "asthma",
  "osteoporosis",
  "arthritis",
  "pregnancy",
  "lower_back_pain",
  "recent_surgery",
] as const;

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
}

export interface Meal {
  slot: string;
  title: string;
  ingredients: string[];
  instructions: string;
  prepMinutes: number;
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
}

export interface Targets {
  calories: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  why: string[];
}

export interface MealPlan {
  targets: Targets;
  meals: Meal[];
  hydration: string;
  groceryList: string[];
  rationale: string;
  /** Ingredients that may break a constraint, from the app's own check, not the model's. */
  warnings: string[];
}

export interface UserAccount {
  id: string;
  username: string;
  passwordHash: string;
  createdAt: string;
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
}
