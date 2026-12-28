import { createHash } from "node:crypto";
import { medicalNotesFields, runDietAgent, runExerciseAgent, WEEKDAYS } from "./agents.ts";
import type { Asker, Progress } from "./agents.ts";
import {
  checkMealLimits,
  checkMeals,
  dailyTargets,
  DRINKING_AGE,
  drinkingAllowance,
  MACRO_MISS,
  MEAL_COOLDOWN_DAYS,
  mealGuidance,
  mealLimits,
  plannedDietStyle,
  weightTrend,
} from "./nutrition.ts";
import { dayIntake } from "./intake.ts";
import { openSlots } from "./meal-slots.ts";
import { atPlace, placeIdOn, planPlace } from "./places.ts";
import { assessReadiness } from "./readiness.ts";
import { planWarnings } from "./shopping.ts";
import type { Store, StoreReads } from "./store.ts";
import { planTravel, travelProfile } from "./travel.ts";
import {
  addDays,
  availableEquipment,
  chooseSplit,
  coachTrainsOn,
  isoDate,
  isTrainingDay,
  medicalFlags,
  needsClearance,
  nextSessionType,
  parseDate,
  recoveryFlags,
  recoverySessionReason,
  sessionsPerWeek,
  trainedDates,
  type RecentDay,
  workoutGuardrails,
} from "./training.ts";
import type { CheckIn, DayPlan, MealLimits, MealPlan, Profile, Split, Targets } from "./types.ts";

/** The date the next scheduled plan is for: tomorrow in evening mode, today in the morning. */
export function targetDate(profile: Profile, now: Date): string {
  const today = isoDate(now);
  return profile.planMode === "evening" ? addDays(today, 1) : today;
}

/** The scheduled run's time on the local day of `day`. */
function runOn(profile: Profile, day: Date): Date {
  const [h, m] = profile.planTime.split(":").map(Number);
  const at = new Date(day);
  at.setHours(h ?? 20, m ?? 0, 0, 0);
  return at;
}

/**
 * True when the scheduled plan is due: planTime has passed today and there is no plan yet for
 * the target date.
 */
export function planDue(profile: Profile, store: StoreReads, now: Date): string | null {
  if (now < runOn(profile, now)) return null;
  const date = targetDate(profile, now);
  return store.plan(date) ? null : date;
}

/**
 * The next scheduled run that will build something, and the date it plans. A run whose target
 * date already has a plan (built by hand, or ahead for shopping) does nothing, so it is skipped.
 * A run that has passed with nothing built yet (catch-up) comes back as `due`.
 */
export function nextScheduledPlan(
  profile: Profile,
  store: StoreReads,
  now: Date,
): { day: string; date: string; due: boolean } | null {
  const today = isoDate(now);
  const due = planDue(profile, store, now);
  if (due) return { day: today, date: due, due: true };
  const first = now < runOn(profile, now) ? 0 : 1;
  for (let i = first; i < 366; i++) {
    const day = addDays(today, i);
    const date = targetDate(profile, parseDate(day));
    if (!store.plan(date)) return { day, date, due: false };
  }
  return null;
}

/**
 * Standard drinks from `from` to `to`, inclusive: each day's plan, with logged meals in place of
 * the planned meals they replaced. Days with logged meals and no plan count too.
 */
export function drinksBetween(store: Store, from: string, to: string): number {
  const logs = store.mealLogsBetween(from, to);
  const dates = new Set([...store.plans(from, to).map((p) => p.date), ...logs.map((l) => l.date)]);
  let drinks = 0;
  for (const day of dates) {
    drinks += dayIntake(day, store.plan(day), store.mealLogs(day)).totals.alcoholDrinks;
  }
  return drinks;
}

/**
 * The profile a day is planned with. While a trip is active, plans for its days use its
 * equipment and food source. The home profile keeps the split, and every medical, injury, OT/PT,
 * allergy and diet rule; it is never saved over. A day after the trip's last day is planned at
 * home, even when it is built ahead on the trip's last evening. Away from a trip, the place the
 * user is at that day sets the equipment, narrowed to the gym or home when they chose one for the
 * day. A trip wins.
 */
export function dayProfile(store: Store, date: string, today: string) {
  const homeProfile = store.profile;
  if (!homeProfile) throw new Error("Fill in your profile first");
  const trip = store.tripOn(date, today);
  const placeId = trip ? null : placeIdOn(homeProfile, store.stays, date);
  const place =
    placeId && homeProfile.otherPlaces.length ? planPlace(homeProfile, placeId) : undefined;
  const atDayPlace = placeId ? atPlace(homeProfile, placeId) : homeProfile;
  // Going to the gym or staying home that day picks one side's equipment; a trip has its own.
  const choice = trip ? null : store.trainingChoice(date);
  const chosen = choice ? { ...atDayPlace, trainingLocation: choice } : atDayPlace;
  const profile = travelProfile(chosen, trip);
  return { homeProfile, profile, trip, place, choice };
}

/** Whether `date` is for training, and which session, from the days before it and readiness. */
export function trainingForDay(
  profile: Profile,
  date: string,
  split: Split,
  checkIns: CheckIn[],
  plans: DayPlan[],
) {
  const readiness = assessReadiness(date, checkIns);
  const reports = new Map(checkIns.map((checkIn) => [checkIn.date, checkIn]));
  const earlier = plans.filter((plan) => plan.date < date);
  const recentSessions = earlier
    .filter((plan) => !plan.workout.rest)
    .map((plan) => ({
      date: plan.date,
      sessionType: plan.workout.sessionType,
      status: reports.get(plan.date)?.workout,
    }));
  const scheduled =
    profile.trainingDaysMode === "coach"
      ? coachTrainsOn(sessionsPerWeek(profile), date, trainedDates(earlier, checkIns))
      : isTrainingDay(profile, date);
  const nextSession = scheduled ? nextSessionType(split, recentSessions) : "rest";
  const reason = scheduled ? recoverySessionReason(nextSession, readiness) : null;
  const sessionType = reason ? "rest" : nextSession;
  const recovery =
    reason || readiness.status === "recovery"
      ? "recovery"
      : readiness.status === "reduced"
        ? "reduced"
        : undefined;
  const rotationNote = reason
    ? `${reason} Resume ${nextSession.replaceAll("_", " ")} when recovered.`
    : null;
  return {
    readiness,
    /** The day was meant for training, before readiness could turn it into a recovery day. */
    scheduled,
    sessionType,
    trainingDay: sessionType !== "rest",
    recovery,
    rotationNote,
  } as const;
}

/**
 * A day's training and its calorie and macro targets, with what they were worked out from: the
 * check-ins and earlier plans in the day's own history window. The dashboard, plan builds and
 * dining all get their targets here, so they agree. The last weigh-in sets the weight even when it
 * is older than that window, but only those in the window make the trend. `profile` is the saved
 * one: a trip, place or gym-or-home choice changes none of this. `trainingDay` is set for a day
 * already planned, whose workout decides whether it is one.
 */
export function dayTargets(
  store: StoreReads,
  profile: Profile,
  date: string,
  trainingDay?: boolean,
) {
  const from = addDays(date, -profile.historyDays);
  const checkIns = store.checkIns(from, date);
  const lastWeightKg = store.checkInsUpTo(date).findLast((c) => c.weightKg)?.weightKg;
  const plans = store.plans(from, addDays(date, -1));
  const medical = medicalFlags(profile);
  const split = chooseSplit(profile, medical);
  const training = trainingForDay(profile, date, split, checkIns, plans);
  const targets = dailyTargets(profile, checkIns, {
    date,
    trainingDay: trainingDay ?? training.trainingDay,
    deferredRecovery: training.scheduled && training.recovery === "recovery",
    pregnancy: medical.includes("pregnancy"),
    lastWeightKg,
  });
  const trend = weightTrend(profile, checkIns, lastWeightKg);
  return { checkIns, plans, medical, split, training, targets, trend };
}

/** Each day that has a plan or a check-in, with both, oldest first. */
function daysOf(plans: DayPlan[], checkIns: CheckIn[]): RecentDay[] {
  const planned = new Map(plans.map((plan) => [plan.date, plan]));
  const reports = new Map(checkIns.map((checkIn) => [checkIn.date, checkIn]));
  return [...new Set([...reports.keys(), ...planned.keys()])].sort().map((day) => ({
    date: day,
    plan: planned.get(day),
    checkIn: reports.get(day),
  }));
}

/** The most times one request writes a plan, when the day's settings keep changing under it. */
const MAX_BUILDS = 3;

/**
 * What a day's plan is made from, to tell whether it changed during a build. When to plan is left
 * out: it doesn't change the plan.
 */
function settingsKey(store: Store, date: string, today: string): string {
  const { homeProfile, trip, place, choice } = dayProfile(store, date, today);
  const settings = { ...homeProfile, planMode: null, planTime: null };
  return JSON.stringify([settings, trip, place, choice]);
}

/**
 * The diet agent's hard rules, and how many meals to plan, as a hash kept on the plan. The app's
 * own checks only match words, so a change here means the agent has to look at the day again. It's
 * a hash so the plan doesn't carry a copy of the medical details.
 */
function dietRulesKey(profile: Profile, pregnancy: boolean): string {
  const { dietStyle, constraints, allergies, conditions, medications, mealsPerDay } = profile;
  const { medicalNotes, kidneyDisease } = medicalNotesFields(profile);
  const rules = [
    dietStyle,
    [...constraints].sort(),
    allergies,
    [...conditions].sort(),
    medications,
    pregnancy,
    mealsPerDay,
    // Only when there are any, so plans saved before the agent read the notes keep their meals.
    ...(medicalNotes || kidneyDisease ? [medicalNotes, Boolean(kidneyDisease)] : []),
  ];
  return createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 16);
}

/**
 * An earlier plan's meals with the day's current targets and limits, or null when they no longer
 * fit and have to be planned again: the diet rules have changed, or a meal breaks a rule, limit or
 * target in a way it didn't before. Problems the plan already had don't count, or it would be
 * planned again each time. A meal the person swapped in stays with the day, and the limits and
 * targets are checked on the coach's meals, so going over them by choice isn't undone here.
 */
function keepMeals(
  plan: DayPlan,
  profile: Profile,
  dietRules: string,
  targets: Targets,
  limits: MealLimits,
): MealPlan | null {
  if (plan.dietRules !== dietRules) return null;
  const { meals, guidance, issues = [] } = plan.meals;
  // Not the grocery list: a food on it is no reason to plan the meals again.
  if (checkMeals(profile, meals).some((warning) => !plan.meals.warnings.includes(warning)))
    return null;

  const coachMeals = meals.flatMap((meal) => (meal.swap ? (meal.swap.original ?? []) : meal));
  const before = guidance
    ? checkMealLimits(profile, coachMeals, plan.meals.targets, guidance)
    : issues;
  const misses = checkMealLimits(profile, coachMeals, targets, limits);
  if (misses.some((miss) => !before.includes(miss))) return null;

  return {
    ...plan.meals,
    targets,
    warnings: planWarnings(profile, plan.meals),
    issues: issues.filter((issue) => misses.includes(issue) || !before.includes(issue)),
    guidance: mealGuidance(meals, limits),
  };
}

/**
 * What a day's targets were worked out from, kept on its plan. The numbers are there so a change to
 * the app's own rules counts too, not only one to the profile. Check-ins are left out: a new one
 * counts from the next build.
 */
function targetsFor(
  profile: Profile,
  date: string,
  trainingDay: boolean,
  weightKg: number,
): { weightKg: number; key: string } {
  const { calories, proteinG, carbsG, fatG } = dailyTargets(profile, [], {
    date,
    trainingDay,
    pregnancy: medicalFlags(profile).includes("pregnancy"),
    lastWeightKg: weightKg,
  });
  const settings = { ...profile, planMode: null, planTime: null };
  const from = JSON.stringify([settings, calories, proteinG, carbsG, fatG]);
  return { weightKg, key: createHash("sha256").update(from).digest("hex").slice(0, 16) };
}

/** Whether a plan's targets came from another profile, or from older rules. */
function targetsChanged(plan: DayPlan, profile: Profile): boolean {
  const saved = plan.targetsFor;
  if (saved) {
    return targetsFor(profile, plan.date, !plan.workout.rest, saved.weightKg).key !== saved.key;
  }
  // Older plans don't say. The diet rules cover the diet style and conditions, but not the app's
  // own numbers for a pregnancy, so those are always worked out again.
  const pregnancy = medicalFlags(profile).includes("pregnancy");
  if (pregnancy) return true;
  if (plan.dietRules && plan.dietRules !== dietRulesKey(profile, pregnancy)) return true;
  const { carbsG, calories } = plan.meals.targets;
  const wasKeto = carbsG * 4 < calories * 0.1;
  return wasKeto !== (plannedDietStyle(profile) === "keto");
}

/** Says that the day's meals were sized to other targets, when it makes a real difference. */
function targetsNote(meals: MealPlan, targets: Targets): string | undefined {
  const old = meals.targets;
  const far = (["calories", "proteinG", "carbsG", "fatG"] as const).some(
    (key) => Math.abs(targets[key] - old[key]) > old[key] * 0.05,
  );
  if (!meals.meals.length || !far) return undefined;
  const line = (t: Targets) =>
    `${t.calories} kcal, ${t.proteinG} g protein, ${t.carbsG} g carbs and ${t.fatG} g fat`;
  const next = meals.open
    ? "The meals you've already chosen were sized to the old ones."
    : "The meals below were sized to the old ones, so rebuild the day to fit the new ones.";
  return `Your targets have changed since this day was planned, from ${line(old)} to ${line(targets)}. ${next}`;
}

/**
 * A plan for `today` or later with the targets the profile and the app's rules give now, when
 * either has changed since it was made, and a note that its meals were sized to other ones. The
 * same plan otherwise, and for a day before `today`. The stored plan isn't changed: `keepMeals`
 * needs the targets its meals were planned for.
 */
export function withCurrentTargets(
  plan: DayPlan,
  store: StoreReads,
  profile: Profile,
  today: string,
): DayPlan {
  if (plan.date < today || !targetsChanged(plan, profile)) return plan;
  const trainingDay = !plan.workout.rest;
  const { targets, trend } = dayTargets(store, profile, plan.date, trainingDay);
  const { meals, issues, guidance } = plan.meals;
  const limits = guidance ?? mealLimits(profile);
  const misses = checkMealLimits(profile, meals, targets, limits);
  const note = targetsNote(plan.meals, targets);
  return {
    ...plan,
    meals: {
      ...plan.meals,
      targets,
      // A miss of the old targets says nothing about these.
      ...(issues
        ? { issues: issues.filter((issue) => !MACRO_MISS.test(issue) || misses.includes(issue)) }
        : {}),
      ...(note ? { targetsNote: note } : {}),
    },
    targetsFor: targetsFor(profile, plan.date, trainingDay, trend.latestKg),
  };
}

/** A day's meals with nothing chosen yet: its targets and limits, and the slots to ask about. */
function askMeals(profile: Profile, targets: Targets, limits: MealLimits): MealPlan {
  return {
    targets,
    meals: [],
    open: openSlots(profile),
    hydration: "",
    groceryList: [],
    rationale: "",
    warnings: [],
    issues: [],
    guidance: mealGuidance([], limits),
  };
}

/**
 * A saved plan to show, with its diet warnings worked out from the profile as it is now, and no
 * alcohol allowance for someone under 21, even if it was planned with one. A day before `today`
 * keeps what it had. The stored plan isn't changed: `keepMeals` needs the
 * warnings its meals were planned with, to tell which problems are new.
 */
export function withCurrentWarnings(
  plan: DayPlan | null,
  profile: Profile,
  today: string,
): DayPlan | null {
  if (!plan || plan.date < today) return plan;
  const meals = { ...plan.meals, warnings: planWarnings(profile, plan.meals) };
  if (meals.guidance && profile.age < DRINKING_AGE) {
    const { maxDrinks, note } = drinkingAllowance(profile);
    meals.guidance = { ...meals.guidance, maxDrinks, drinkingNote: note };
  }
  return { ...plan, meals };
}

/** A saved plan to show: its targets and its diet warnings as they are now. */
export function currentPlan(
  plan: DayPlan | null,
  store: StoreReads,
  profile: Profile,
  today: string,
): DayPlan | null {
  return withCurrentWarnings(
    plan && withCurrentTargets(plan, store, profile, today),
    profile,
    today,
  );
}

/** Raised when a day's settings changed during every try at its plan, so none was saved. */
export class SettingsChangedError extends Error {
  readonly status = 409;

  constructor() {
    super(
      "Your settings kept changing while the plan was being written, so it wasn't saved. Build it again when you've finished changing them.",
    );
    this.name = "SettingsChangedError";
  }
}

export interface PlanOptions {
  /**
   * Leaves the day's meals for the person to choose one by one, instead of the diet agent writing
   * them. A day that already asks keeps the meals chosen so far.
   */
  ask?: boolean;
}

/** Turns the profile and the last few weeks into a day's workout and meals. */
export class Planner {
  private readonly app: Asker;
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly running = new Map<string, Promise<DayPlan>>();

  constructor(app: Asker, store: Store, now: () => Date = () => new Date()) {
    this.app = app;
    this.store = store;
    this.now = now;
  }

  get asker(): Asker {
    return this.app;
  }

  /**
   * Builds the plan for a date, or joins the build already running for it. Joining is safe after a
   * settings change too: a build only ends with a plan made from the settings as they are then.
   */
  plan(date: string, progress: Progress = () => {}, options: PlanOptions = {}): Promise<DayPlan> {
    const running = this.running.get(date);
    if (running) return running;
    const job = this.buildCurrent(date, progress, options).finally(() => this.running.delete(date));
    this.running.set(date, job);
    return job;
  }

  /**
   * Plans for `days` days from `startDate`, building any that are missing one after another
   * (each day's variety check needs the day before). Days that already have a plan are kept.
   */
  async planRange(
    startDate: string,
    days: number,
    progress: Progress = () => {},
  ): Promise<DayPlan[]> {
    const plans: DayPlan[] = [];
    for (let i = 0; i < days; i++) {
      const date = addDays(startDate, i);
      plans.push(this.store.plan(date) ?? (await this.plan(date, progress)));
    }
    return plans;
  }

  isPlanning(date: string): boolean {
    return this.running.has(date);
  }

  /**
   * Builds and saves the plan for a date. A build takes minutes, so when the profile, trip, place
   * or gym-or-home choice changed meanwhile, its plan is thrown away and built again.
   */
  private async buildCurrent(
    date: string,
    progress: Progress,
    options: PlanOptions,
  ): Promise<DayPlan> {
    // One "today" throughout, so a build that runs past midnight doesn't look like a change.
    const today = isoDate(this.now());
    for (let tries = 1; tries <= MAX_BUILDS; tries++) {
      const before = settingsKey(this.store, date, today);
      const plan = await this.build(date, today, progress, options);
      if (settingsKey(this.store, date, today) === before) {
        this.store.savePlan(plan);
        return plan;
      }
      progress(`settings for ${date} changed while its plan was being written`);
    }
    throw new SettingsChangedError();
  }

  private async build(
    date: string,
    today: string,
    progress: Progress,
    { ask = false }: PlanOptions,
  ): Promise<DayPlan> {
    const { homeProfile, profile, trip, place, choice } = dayProfile(this.store, date, today);
    const { checkIns, plans, medical, split, training, targets, trend } = dayTargets(
      this.store,
      homeProfile,
      date,
    );
    const { readiness, trainingDay, sessionType, recovery, rotationNote } = training;
    // Per-user main meals and sessions across the cooldown window (and the whole history window).
    const history = this.store.history(date, Math.max(profile.historyDays, MEAL_COOLDOWN_DAYS));

    const flags = [...medical, ...recoveryFlags(checkIns, date)];
    if (needsClearance(profile, medical)) flags.push("needs_clearance");
    flags.push(...readiness.reasons.map((reason) => `readiness: ${reason}`));
    if (rotationNote) flags.push(`rotation: ${rotationNote}`);

    const recent = daysOf(plans, checkIns);
    // The last load of an exercise counts however old it is.
    const dayBefore = addDays(date, -1);
    const past = {
      date,
      days: daysOf(this.store.plans("", dayBefore), this.store.checkInsUpTo(dayBefore)),
    };
    const weekday = WEEKDAYS[parseDate(date).getDay()] ?? "";

    const pregnancy = medical.includes("pregnancy");
    // Drinks this week count toward the weekly drinking amount: those in the plans, with logged
    // meals in place of the planned meals they replaced.
    const recentDrinks = drinksBetween(this.store, addDays(date, -6), addDays(date, -1));
    const limits = mealLimits(profile, { pregnancy, recentDrinks });
    const equipment = availableEquipment(profile);
    const guardrails = workoutGuardrails(profile, flags, recent, recovery, trainingDay, past);

    // Going to the gym or staying home changes only the workout, so the day keeps its meals, as
    // long as it is still at the same place, still a training day (or still a rest day), and the
    // meals still fit the profile and check-ins as they are now.
    const dietRules = dietRulesKey(profile, pregnancy);
    const replaced = trip ? null : this.store.choiceReplacedPlan(date);
    const kept =
      replaced &&
      !replaced.travel &&
      replaced.place?.id === place?.id &&
      !replaced.workout.rest === trainingDay
        ? keepMeals(replaced, profile, dietRules, targets, limits)
        : null;
    // A day that asks holds only what the person chose, so any rebuild keeps those meals while
    // they follow the diet rules, wherever the day is spent.
    const current = this.store.plan(date);
    const chosen =
      ask && current?.meals.open ? keepMeals(current, profile, dietRules, targets, limits) : null;
    const keptMeals =
      replaced && kept
        ? { meals: kept, model: replaced.models.diet }
        : chosen
          ? { meals: chosen, model: "" }
          : ask
            ? { meals: askMeals(profile, targets, limits), model: "" }
            : null;

    const planning = (away: string) =>
      `planning ${weekday} ${date}: ${split.label}, ${sessionType}${away}${kept || chosen ? ", keeping the meals" : ""}`;
    progress(
      planning(trip ? ", travelling" : ""),
      planning(trip ? `, travelling in ${trip.location}` : ""),
    );
    const [exercise, diet] = await Promise.all([
      runExerciseAgent(
        this.app,
        profile,
        {
          date,
          weekday,
          trainingDay,
          weightKg: trend.latestKg,
          split,
          sessionType,
          flags,
          recent,
          past,
          equipment,
          guardrails,
          readiness,
          recovery,
          rotationNote,
          history,
          ...(trip ? { trip } : {}),
          ...(place ? { place } : {}),
          ...(choice ? { trainingChoice: choice } : {}),
        },
        progress,
      ),
      keptMeals ??
        runDietAgent(
          this.app,
          profile,
          {
            date,
            weekday,
            trainingDay,
            sessionType,
            targets,
            weightKgPerWeek: trend.kgPerWeek,
            recent: recent
              .slice(-7)
              .map((day) => ({ ...day, logs: this.store.mealLogs(day.date) })),
            limits,
            history,
            ...(trip ? { trip } : {}),
            ...(place ? { place } : {}),
          },
          progress,
        ),
    ]);

    return {
      date,
      createdAt: new Date().toISOString(),
      split,
      flags,
      workout: exercise.workout,
      meals: diet.meals,
      models: { exercise: exercise.model, diet: diet.model },
      ...(trip ? { travel: planTravel(trip) } : {}),
      ...(place ? { place } : {}),
      ...(choice ? { trainingChoice: choice } : {}),
      dietRules,
      targetsFor: targetsFor(homeProfile, date, trainingDay, trend.latestKg),
    };
  }
}
