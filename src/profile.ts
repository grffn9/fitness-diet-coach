import {
  CONDITIONS,
  CONSTRAINTS,
  DIET_STYLES,
  EQUIPMENT,
  GOALS,
  SPLITS,
  type CheckIn,
  type Profile,
} from "./types.ts";

export class ValidationError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(problems.join("; "));
    this.name = "ValidationError";
    this.problems = problems;
  }
}

type Input = Record<string, unknown>;

class Reader {
  readonly problems: string[] = [];
  private readonly input: Input;

  constructor(input: Input) {
    this.input = input;
  }

  number(key: string, label: string, min: number, max: number, fallback?: number): number {
    const raw = this.input[key];
    if ((raw === undefined || raw === null || raw === "") && fallback !== undefined) {
      return fallback;
    }
    const value = typeof raw === "string" ? Number(raw) : raw;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      this.problems.push(`${label} must be a number from ${min} to ${max}`);
      return fallback ?? min;
    }
    return value;
  }

  optionalNumber(key: string, label: string, min: number, max: number): number | null {
    const raw = this.input[key];
    if (raw === undefined || raw === null || raw === "") return null;
    return this.number(key, label, min, max);
  }

  text(key: string, max = 4000): string {
    const raw = this.input[key];
    if (raw === undefined || raw === null) return "";
    if (typeof raw !== "string") {
      this.problems.push(`${key} must be text`);
      return "";
    }
    if (raw.length > max) this.problems.push(`${key} is longer than ${max} characters`);
    return raw.trim().slice(0, max);
  }

  choice<T extends string>(key: string, label: string, options: readonly T[], fallback?: T): T {
    const raw = this.input[key];
    if ((raw === undefined || raw === "") && fallback !== undefined) return fallback;
    if (typeof raw === "string" && (options as readonly string[]).includes(raw)) return raw as T;
    this.problems.push(`${label} must be one of: ${options.join(", ")}`);
    return fallback ?? (options[0] as T);
  }

  list<T extends string>(key: string, label: string, options: readonly T[]): T[] {
    const raw = this.input[key] ?? [];
    if (!Array.isArray(raw)) {
      this.problems.push(`${label} must be a list`);
      return [];
    }
    const bad = raw.filter((v) => !(options as readonly unknown[]).includes(v));
    if (bad.length) this.problems.push(`Unknown ${label}: ${bad.join(", ")}`);
    return [...new Set(raw.filter((v): v is T => (options as readonly unknown[]).includes(v)))];
  }
}

/** Checks and normalizes the profile form. Throws ValidationError listing every problem. */
export function parseProfile(input: unknown): Profile {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Profile must be an object"]);
  }
  const r = new Reader(input as Input);
  const rawDays = (input as Input).trainingDays;
  const trainingDays = Array.isArray(rawDays)
    ? [...new Set(rawDays.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  if (trainingDays.length < 1) r.problems.push("Pick at least one training day");
  const planTime = r.text("planTime") || "20:00";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(planTime)) r.problems.push("Plan time must be HH:MM");

  const profile: Profile = {
    name: r.text("name", 80),
    age: r.number("age", "Age", 13, 100),
    sex: r.choice("sex", "Sex", ["male", "female", "other"] as const),
    heightCm: r.number("heightCm", "Height (cm)", 100, 250),
    weightKg: r.number("weightKg", "Weight (kg)", 30, 350),
    units: r.choice("units", "Units", ["metric", "imperial"] as const, "metric"),
    goal: r.choice("goal", "Goal", GOALS),
    targetWeightKg: r.optionalNumber("targetWeightKg", "Target weight (kg)", 30, 350),
    goalNotes: r.text("goalNotes"),
    experience: r.choice("experience", "Experience", [
      "beginner",
      "intermediate",
      "advanced",
    ] as const),
    trainingDays: trainingDays.sort(),
    sessionMinutes: r.number("sessionMinutes", "Session length", 15, 180, 60),
    equipment: r.choice("equipment", "Equipment", EQUIPMENT),
    preferredSplit: r.choice("preferredSplit", "Split", ["auto", ...SPLITS] as const, "auto"),
    activityLevel: r.choice(
      "activityLevel",
      "Activity level",
      ["sedentary", "light", "moderate", "active"] as const,
      "light",
    ),
    conditions: r.list("conditions", "conditions", CONDITIONS),
    injuries: r.text("injuries"),
    medications: r.text("medications"),
    medicalNotes: r.text("medicalNotes", 20_000),
    doctorCleared: (input as Input).doctorCleared === true,
    dietStyle: r.choice("dietStyle", "Diet style", DIET_STYLES, "omnivore"),
    constraints: r.list("constraints", "diet constraints", CONSTRAINTS),
    allergies: r.text("allergies"),
    dislikes: r.text("dislikes"),
    favoriteMeals: r.text("favoriteMeals"),
    mealsPerDay: r.number("mealsPerDay", "Meals per day", 2, 6, 3),
    cookingMinutes: r.number("cookingMinutes", "Cooking time", 5, 240, 45),
    dietNotes: r.text("dietNotes"),
    planMode: r.choice("planMode", "Plan mode", ["evening", "morning"] as const, "evening"),
    planTime,
    historyDays: r.number("historyDays", "History window", 7, 56, 21),
  };
  if (r.problems.length) throw new ValidationError(r.problems);
  return profile;
}

/** Checks and normalizes a daily check-in. */
export function parseCheckIn(input: unknown): CheckIn {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Check-in must be an object"]);
  }
  const r = new Reader(input as Input);
  const date = r.text("date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) r.problems.push("Date must be YYYY-MM-DD");
  const checkIn: CheckIn = { date };
  const weight = r.optionalNumber("weightKg", "Weight (kg)", 30, 350);
  if (weight !== null) checkIn.weightKg = weight;
  const raw = input as Input;
  if (raw.workout) {
    checkIn.workout = r.choice("workout", "Workout", [
      "done",
      "partial",
      "skipped",
      "rest",
    ] as const);
  }
  const rpe = r.optionalNumber("rpe", "RPE", 1, 10);
  if (rpe !== null) checkIn.rpe = rpe;
  const soreness = r.optionalNumber("soreness", "Soreness", 0, 3);
  if (soreness !== null) checkIn.soreness = soreness;
  const energy = r.optionalNumber("energy", "Energy", 1, 5);
  if (energy !== null) checkIn.energy = energy;
  const sleep = r.optionalNumber("sleepHours", "Sleep", 0, 16);
  if (sleep !== null) checkIn.sleepHours = sleep;
  if (raw.mealAdherence) {
    checkIn.mealAdherence = r.choice("mealAdherence", "Meal adherence", [
      "all",
      "most",
      "some",
      "none",
    ] as const);
  }
  for (const key of ["pain", "workoutNotes", "mealNotes"] as const) {
    const value = r.text(key, 2000);
    if (value) checkIn[key] = value;
  }
  if (r.problems.length) throw new ValidationError(r.problems);
  return checkIn;
}
