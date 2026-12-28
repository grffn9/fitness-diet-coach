import { randomUUID } from "node:crypto";
import {
  BUDGET_PERIODS,
  COACH_DECIDES,
  CONDITIONS,
  CONSTRAINTS,
  DIET_STYLES,
  DRINKING_LEVELS,
  EQUIPMENT,
  EXTERNAL_WORKOUT_INTENSITIES,
  EXTRA_SESSION_STATUSES,
  FOOD_SOURCES,
  GOALS,
  MAIN_PLACE_ID,
  MAIN_PLACE_LABEL,
  MAX_SESSIONS_PER_DAY,
  MAX_THERAPIES,
  SPLITS,
  THERAPY_KINDS,
  TRAINING_DAYS_MODES,
  TRAINING_LOCATIONS,
  type CheckInUpdate,
  type CoachDecides,
  type ExternalWorkout,
  type ExtraSessionCheckIn,
  type Profile,
  type TherapyKind,
  type TherapyProgram,
  type TrainingPlace,
} from "./types.ts";

/** Other places a profile can list besides its main one. */
export const MAX_OTHER_PLACES = 6;

export class ValidationError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(problems.join("; "));
    this.name = "ValidationError";
    this.problems = problems;
  }
}

type Input = Record<string, unknown>;

/** A body measurement: the limits it is held to, and the unit the imperial forms ask for it in. */
interface Measure {
  unit: string;
  min: number;
  max: number;
  imperialUnit: string;
  perImperialUnit: number;
}
const HEIGHT: Measure = {
  unit: "cm",
  min: 100,
  max: 250,
  imperialUnit: "in",
  perImperialUnit: 2.54,
};
const WEIGHT: Measure = {
  unit: "kg",
  min: 30,
  max: 350,
  imperialUnit: "lb",
  perImperialUnit: 0.45359237,
};

export class Reader {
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

  /** A number, or "auto" when the user leaves the value to the coach. */
  numberOrCoach(
    key: string,
    label: string,
    min: number,
    max: number,
    fallback: number,
  ): number | CoachDecides {
    if (this.input[key] === COACH_DECIDES) return COACH_DECIDES;
    const before = this.problems.length;
    const value = this.number(key, label, min, max, fallback);
    if (this.problems.length > before) {
      this.problems[this.problems.length - 1] += ', or "auto" to let the coach decide';
    }
    return value;
  }

  optionalNumber(key: string, label: string, min: number, max: number): number | null {
    const raw = this.input[key];
    if (raw === undefined || raw === null || raw === "") return null;
    return this.number(key, label, min, max);
  }

  /** A height or weight sent in cm or kg. Its problem gives the limits in the person's own units. */
  measure(key: string, name: string, of: Measure, units: Profile["units"]): number {
    const before = this.problems.length;
    const value = this.number(key, `${name} (${of.unit})`, of.min, of.max);
    if (units === "imperial" && this.problems.length > before) {
      // Rounded inward to the 0.1 the boxes step by, so both limits given are accepted.
      const min = Math.ceil((of.min / of.perImperialUnit) * 10) / 10;
      const max = Math.floor((of.max / of.perImperialUnit) * 10) / 10;
      this.problems[this.problems.length - 1] =
        `${name} (${of.imperialUnit}) must be a number from ${min} to ${max}`;
    }
    return value;
  }

  optionalMeasure(key: string, name: string, of: Measure, units: Profile["units"]): number | null {
    const raw = this.input[key];
    if (raw === undefined || raw === null || raw === "") return null;
    return this.measure(key, name, of, units);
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

/** True for a real calendar day written "YYYY-MM-DD". */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** What to tell someone whose `field` fails `isCalendarDate`. */
export const calendarDateProblem = (field: string): string =>
  `${field} must be a calendar day in YYYY-MM-DD format`;

/** How a program's type reads for the exercise agent. */
export const THERAPY_NAMES: Record<TherapyKind, string> = {
  pt: "Physical therapy (PT)",
  ot: "Occupational therapy (OT)",
  unspecified: "Occupational or physical therapy (type not recorded)",
};

/** How a program's type reads in workout notes and problems. */
export const THERAPY_SHORT_NAMES: Record<TherapyKind, string> = {
  pt: "PT",
  ot: "OT",
  unspecified: "OT/PT",
};

/** The programs the person attends now; past ones stay on file but don't shape workouts. */
export const activeTherapies = (profile: Profile): TherapyProgram[] =>
  (profile.therapies ?? []).filter((t) => t.active);

const legacyText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * Profiles saved before PT and OT programs were listed had one OT/PT block. It becomes one program
 * of unspecified type, inactive unless it was marked enrolled. An empty, unenrolled block is none.
 */
export function therapiesFromLegacy(otPt: unknown): TherapyProgram[] {
  if (!otPt || typeof otPt !== "object" || Array.isArray(otPt)) return [];
  const old = otPt as Input;
  const program: TherapyProgram = {
    kind: "unspecified",
    active: old.enrolled === true,
    condition: legacyText(old.condition),
    recommendedExercises: legacyText(old.recommendedExercises),
    clinicianRestrictions: legacyText(old.clinicianRestrictions),
  };
  const hasNotes =
    program.condition || program.recommendedExercises || program.clinicianRestrictions;
  return program.active || hasNotes ? [program] : [];
}

/** Fills in defaults for fields added after a profile was originally saved. */
export function withProfileDefaults(profile: Partial<Profile> & Pick<Profile, "age">): Profile {
  const { otPt, therapies, ...rest } = profile as typeof profile & { otPt?: unknown };
  // A gym-or-home setting a profile briefly held; the choice is now made per day on the dashboard.
  delete (rest as { trainingPreference?: unknown }).trainingPreference;
  return {
    pregnancyDueDate: null,
    trainingDaysMode: "fixed",
    placeName: "",
    otherPlaces: [],
    trainingLocation: "gym",
    homeEquipment: "",
    gymEquipment: "",
    eatingMinutes: 30,
    maxSessionsPerDay: COACH_DECIDES,
    foodBudgetAmount: null,
    foodBudgetPeriod: "weekly",
    foodBudgetNotes: "",
    drinkingLevel: "none",
    drinksPerWeek: null,
    drinkingNotes: "",
    ...rest,
    therapies: Array.isArray(therapies) ? therapies : therapiesFromLegacy(otPt),
  } as Profile;
}

function parseTherapy(raw: unknown, index: number, problems: string[]): TherapyProgram {
  const label = `OT/PT program ${index + 1}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${label} must be an object`);
    // Never saved: a problem means parseProfile throws.
    const blank = { condition: "", recommendedExercises: "", clinicianRestrictions: "" };
    return { kind: "unspecified", active: false, ...blank };
  }
  const input = raw as Input;
  const reader = new Reader(input);
  const kind = reader.choice("kind", `${label} type`, THERAPY_KINDS);
  if (input.active !== undefined && typeof input.active !== "boolean") {
    reader.problems.push(`${label} attending must be true or false`);
  }
  const program: TherapyProgram = {
    kind,
    active: input.active !== false,
    condition: reader.text("condition", 2000),
    recommendedExercises: reader.text("recommendedExercises", 4000),
    clinicianRestrictions: reader.text("clinicianRestrictions", 4000),
  };
  // Reader's own messages name the field; prefix the program so a person can find it.
  problems.push(...reader.problems.map((p) => (p.startsWith(label) ? p : `${label}: ${p}`)));
  return program;
}

/** The PT and OT programs from the form, or from the single OT/PT block older clients send. */
function parseTherapies(input: Input, problems: string[]): TherapyProgram[] {
  const raw = input.therapies;
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) {
      problems.push("OT/PT programs must be a list");
      return [];
    }
    if (raw.length > MAX_THERAPIES) problems.push(`List at most ${MAX_THERAPIES} OT/PT programs`);
    return raw.slice(0, MAX_THERAPIES).map((entry, i) => parseTherapy(entry, i, problems));
  }
  const otPt = input.otPt;
  if (otPt === undefined || otPt === null) return [];
  if (typeof otPt !== "object" || Array.isArray(otPt)) {
    problems.push("OT/PT status must be an object");
    return [];
  }
  const reader = new Reader(otPt as Input);
  const enrolled = (otPt as Input).enrolled;
  if (enrolled !== undefined && typeof enrolled !== "boolean") {
    reader.problems.push("OT/PT enrolled must be true or false");
  }
  // Read only to report problems; therapiesFromLegacy builds the program.
  reader.text("condition", 2000);
  reader.text("recommendedExercises", 4000);
  reader.text("clinicianRestrictions", 4000);
  problems.push(...reader.problems);
  return therapiesFromLegacy(otPt);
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
  const trainingDaysMode = r.choice(
    "trainingDaysMode",
    "Training days",
    TRAINING_DAYS_MODES,
    "fixed",
  );
  if (trainingDaysMode === "fixed" && trainingDays.length < 1) {
    r.problems.push("Pick at least one training day");
  }
  const planTime = r.text("planTime") || "20:00";
  const placeName = r.text("placeName", 60);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(planTime)) r.problems.push("Plan time must be HH:MM");

  const pregnancyDueDate = r.text("pregnancyDueDate", 40) || null;
  // A past date is fine: it may be weeks old by the time something else on the profile changes.
  if (pregnancyDueDate && !isCalendarDate(pregnancyDueDate)) {
    r.problems.push(calendarDateProblem("Due date"));
  }

  const therapies = parseTherapies(input as Input, r.problems);
  const units = r.choice("units", "Units", ["metric", "imperial"] as const, "metric");

  const profile: Profile = {
    name: r.text("name", 80),
    age: r.number("age", "Age", 13, 100),
    sex: r.choice("sex", "Sex", ["male", "female", "other"] as const),
    heightCm: r.measure("heightCm", "Height", HEIGHT, units),
    weightKg: r.measure("weightKg", "Weight", WEIGHT, units),
    units,
    goal: r.choice("goal", "Goal", GOALS),
    targetWeightKg: r.optionalMeasure("targetWeightKg", "Target weight", WEIGHT, units),
    goalNotes: r.text("goalNotes"),
    experience: r.choice("experience", "Experience", [
      "beginner",
      "intermediate",
      "advanced",
    ] as const),
    trainingDaysMode,
    trainingDays: trainingDays.sort(),
    sessionMinutes: r.numberOrCoach("sessionMinutes", "Session length", 15, 180, 60),
    // Left out, the coach decides, as it does for profiles saved before the setting.
    maxSessionsPerDay:
      (input as Input).maxSessionsPerDay === undefined
        ? COACH_DECIDES
        : r.numberOrCoach("maxSessionsPerDay", "Sessions per day", 1, MAX_SESSIONS_PER_DAY, 1),
    placeName,
    trainingLocation: r.choice("trainingLocation", "Training location", TRAINING_LOCATIONS, "gym"),
    equipment: r.choice("equipment", "Equipment", EQUIPMENT),
    homeEquipment: r.text("homeEquipment", 2000),
    gymEquipment: r.text("gymEquipment", 2000),
    otherPlaces: parseOtherPlaces((input as Input).otherPlaces, placeName, r.problems),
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
    pregnancyDueDate,
    doctorCleared: (input as Input).doctorCleared === true,
    therapies,
    dietStyle: r.choice("dietStyle", "Diet style", DIET_STYLES, "omnivore"),
    constraints: r.list("constraints", "diet constraints", CONSTRAINTS),
    allergies: r.text("allergies"),
    dislikes: r.text("dislikes"),
    favoriteMeals: r.text("favoriteMeals"),
    mealsPerDay: r.numberOrCoach("mealsPerDay", "Meals per day", 2, 6, 3),
    cookingMinutes: r.numberOrCoach("cookingMinutes", "Cooking time", 5, 240, 45),
    eatingMinutes: r.numberOrCoach("eatingMinutes", "Eating time", 5, 240, 30),
    foodBudgetAmount: r.optionalNumber("foodBudgetAmount", "Food budget", 0, 10000),
    foodBudgetPeriod: r.choice("foodBudgetPeriod", "Food budget period", BUDGET_PERIODS, "weekly"),
    foodBudgetNotes: r.text("foodBudgetNotes", 2000),
    drinkingLevel: r.choice("drinkingLevel", "Drinking preference", DRINKING_LEVELS, "none"),
    drinksPerWeek: r.optionalNumber("drinksPerWeek", "Drinks per week", 0, 100),
    drinkingNotes: r.text("drinkingNotes", 2000),
    dietNotes: r.text("dietNotes"),
    planMode: r.choice("planMode", "Plan mode", ["evening", "morning"] as const, "evening"),
    planTime,
    historyDays: r.number("historyDays", "History window", 7, 56, 21),
  };
  if (r.problems.length) throw new ValidationError(r.problems);
  return profile;
}

/** The check-in's single answers. Its lists are cleared by sending an empty list instead. */
const CHECK_IN_ANSWERS = [
  "weightKg",
  "workout",
  "rpe",
  "soreness",
  "energy",
  "sleepHours",
  "mealAdherence",
  "pain",
  "workoutNotes",
  "mealNotes",
] as const;

/**
 * Checks and normalizes a daily check-in. An answer sent as null or blank text comes back as null,
 * which clears it; one the request leaves out is left out here too. The weight comes in kg whatever
 * the `units`, which only word its limits.
 */
export function parseCheckIn(input: unknown, units: Profile["units"] = "metric"): CheckInUpdate {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Check-in must be an object"]);
  }
  const r = new Reader(input as Input);
  const date = r.text("date");
  if (!isCalendarDate(date)) r.problems.push(calendarDateProblem("Date"));
  const checkIn: CheckInUpdate = { date };
  const weight = r.optionalMeasure("weightKg", "Weight", WEIGHT, units);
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
  if (raw.externalWorkouts !== undefined) {
    checkIn.externalWorkouts = parseExternalWorkouts(raw.externalWorkouts, r.problems);
  }
  if (raw.extraSessions !== undefined) {
    checkIn.extraSessions = parseExtraSessionCheckIns(raw.extraSessions, r.problems);
  }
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
  for (const key of CHECK_IN_ANSWERS) {
    const value = raw[key];
    if (value === null || (typeof value === "string" && !value.trim())) checkIn[key] = null;
  }
  if (r.problems.length) throw new ValidationError(r.problems);
  return checkIn;
}

/**
 * The profile's other places. Each needs a name no other place has, the main one included. A new
 * place (no id, or one already used) gets a fresh id, so stays can point at it.
 */
function parseOtherPlaces(raw: unknown, mainName: string, problems: string[]): TrainingPlace[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    problems.push("Other locations must be a list");
    return [];
  }
  if (raw.length > MAX_OTHER_PLACES) {
    problems.push(`Add up to ${MAX_OTHER_PLACES} other locations`);
  }
  const ids = new Set([MAIN_PLACE_ID]);
  const names = new Set([(mainName || MAIN_PLACE_LABEL).toLowerCase()]);
  return raw.slice(0, MAX_OTHER_PLACES).flatMap((entry: unknown, index) => {
    const label = `Location ${index + 2}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${label} must be an object`);
      return [];
    }
    const row = new Reader(entry as Input);
    const name = row.text("name", 60);
    if (!name) row.problems.push("needs a name");
    else if (names.has(name.toLowerCase())) {
      row.problems.push("needs a different name from your other locations");
    }
    names.add(name.toLowerCase());
    const rawId = (entry as Input).id;
    const id =
      typeof rawId === "string" && /^[\w-]{1,64}$/.test(rawId) && !ids.has(rawId)
        ? rawId
        : randomUUID();
    ids.add(id);
    const place: TrainingPlace = {
      id,
      name,
      trainingLocation: row.choice(
        "trainingLocation",
        "Training location",
        TRAINING_LOCATIONS,
        "home",
      ),
      equipment: row.choice("equipment", "Equipment", EQUIPMENT),
      homeEquipment: row.text("homeEquipment", 2000),
      gymEquipment: row.text("gymEquipment", 2000),
    };
    // Food settings are optional: left out, the place eats as the main location does.
    const cooking = row.optionalNumber("cookingMinutes", "Cooking time", 5, 240);
    if (cooking !== null) place.cookingMinutes = cooking;
    const food = (entry as Input).foodSource;
    if (food !== undefined && food !== null && food !== "") {
      place.foodSource = row.choice("foodSource", "Food source", FOOD_SOURCES);
    }
    problems.push(...row.problems.map((problem) => `${name || label}: ${problem}`));
    return [place];
  });
}

/**
 * The most extra-session reports one check-in holds: every extra session a day can have, plus as
 * many kept from before the day's plan was rebuilt.
 */
const MAX_EXTRA_SESSION_CHECKINS = (MAX_SESSIONS_PER_DAY - 1) * 2;

/** One status per extra session, each named by its key from extraSessionKeys(). */
function parseExtraSessionCheckIns(raw: unknown, problems: string[]): ExtraSessionCheckIn[] {
  if (!Array.isArray(raw) || raw.length > MAX_EXTRA_SESSION_CHECKINS) {
    problems.push(`Extra sessions must be a list of up to ${MAX_EXTRA_SESSION_CHECKINS} sessions`);
    return [];
  }
  const keys = new Set<string>();
  return raw.flatMap((entry: unknown, index) => {
    const label = `Extra session ${index + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${label} must be an object`);
      return [];
    }
    const row = new Reader(entry as Input);
    const key = row.text("key", 72);
    if (!/^[\p{L}\p{N}-]{1,72}$/u.test(key)) {
      row.problems.push("key must be the session's key from the plan");
    } else if (keys.has(key)) row.problems.push("is listed twice");
    keys.add(key);
    const title = row.text("title", 200);
    if (!title) row.problems.push("title is required");
    const status = row.choice("status", "status", EXTRA_SESSION_STATUSES);
    const report: ExtraSessionCheckIn = { key, title, status };
    const rpe = row.optionalNumber("rpe", "RPE", 1, 10);
    if (rpe !== null) report.rpe = rpe;
    for (const field of ["pain", "notes"] as const) {
      const value = row.text(field, 2000);
      if (value) report[field] = value;
    }
    problems.push(...row.problems.map((problem) => `${label}: ${problem}`));
    return row.problems.length ? [] : [report];
  });
}

function parseExternalWorkouts(raw: unknown, problems: string[]): ExternalWorkout[] {
  if (!Array.isArray(raw) || raw.length > 12) {
    problems.push("External workouts must be a list of up to 12 activities");
    return [];
  }
  const workouts = raw.flatMap((entry: unknown, index) => {
    const label = `External workout ${index + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${label} must be an object`);
      return [];
    }
    const row = new Reader(entry as Input);
    const type = row.text("type", 80);
    if (!type) row.problems.push("type is required");
    const durationMinutes = row.number("durationMinutes", "duration (minutes)", 1, 1440);
    const intensity = row.choice("intensity", "intensity", EXTERNAL_WORKOUT_INTENSITIES);
    problems.push(...row.problems.map((problem) => `${label}: ${problem}`));
    return [{ type, durationMinutes, intensity }];
  });
  if (workouts.reduce((sum, workout) => sum + workout.durationMinutes, 0) > 1440) {
    problems.push("External workouts cannot add up to more than 24 hours in one day");
  }
  return workouts;
}
