import { runDietAgent, runExerciseAgent } from "./agents.ts";
import type { Asker, Progress } from "./agents.ts";
import {
  dailyTargets,
  MEAL_COOLDOWN_DAYS,
  mealDrinks,
  mealLimits,
  weightTrend,
} from "./nutrition.ts";
import type { Store } from "./store.ts";
import { planTravel, travelProfile } from "./travel.ts";
import {
  addDays,
  availableEquipment,
  chooseSplit,
  isoDate,
  isTrainingDay,
  medicalFlags,
  needsClearance,
  nextSessionType,
  parseDate,
  recoveryFlags,
  workoutGuardrails,
} from "./training.ts";
import type { CheckIn, DayPlan, Profile } from "./types.ts";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The date the next scheduled plan is for: tomorrow in evening mode, today in the morning. */
export function targetDate(profile: Profile, now: Date): string {
  const today = isoDate(now);
  return profile.planMode === "evening" ? addDays(today, 1) : today;
}

/**
 * True when the scheduled plan is due: planTime has passed today and there is no plan yet for
 * the target date.
 */
export function planDue(profile: Profile, store: Store, now: Date): string | null {
  const [h, m] = profile.planTime.split(":").map(Number);
  const at = new Date(now);
  at.setHours(h ?? 20, m ?? 0, 0, 0);
  if (now < at) return null;
  const date = targetDate(profile, now);
  return store.plan(date) ? null : date;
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

  /** Builds the plan for a date, or joins the build already running for it. */
  plan(date: string, progress: Progress = () => {}): Promise<DayPlan> {
    const running = this.running.get(date);
    if (running) return running;
    const job = this.build(date, progress).finally(() => this.running.delete(date));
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

  private async build(date: string, progress: Progress): Promise<DayPlan> {
    const homeProfile = this.store.profile;
    if (!homeProfile) throw new Error("Fill in your profile first");
    // While a trip is active, plans use its equipment and food source. The home profile keeps
    // the split, and every medical, injury, OT/PT, allergy and diet rule; it is never saved over.
    const trip = this.store.activeTrip(isoDate(this.now()));
    const profile = travelProfile(homeProfile, trip);
    const from = addDays(date, -profile.historyDays);
    const yesterday = addDays(date, -1);
    const checkIns = this.store.checkIns(from, yesterday);
    const plans = this.store.plans(from, yesterday);
    // Per-user main meals and sessions across the cooldown window (and the whole history window).
    const history = this.store.history(date, Math.max(profile.historyDays, MEAL_COOLDOWN_DAYS));

    const medical = medicalFlags(profile);
    const flags = [...medical, ...recoveryFlags(checkIns, yesterday)];
    if (needsClearance(profile, medical)) flags.push("needs_clearance");
    const split = chooseSplit(homeProfile, medical);
    const recentSessions = plans.map((p) => ({
      date: p.date,
      sessionType: p.workout.sessionType,
      status: this.store.checkIn(p.date)?.workout,
    }));
    const trainingDay = isTrainingDay(profile, date);
    const sessionType = trainingDay ? nextSessionType(split, recentSessions) : "rest";

    const dates = new Set([...checkIns.map((c) => c.date), ...plans.map((p) => p.date)]);
    const recent = [...dates].sort().map((d) => {
      const day: { date: string; plan?: DayPlan; checkIn?: CheckIn } = { date: d };
      const plan = this.store.plan(d);
      const checkIn = this.store.checkIn(d);
      if (plan) day.plan = plan;
      if (checkIn) day.checkIn = checkIn;
      return day;
    });
    const weekday = WEEKDAYS[parseDate(date).getDay()] ?? "";

    const targets = dailyTargets(profile, checkIns, {
      trainingDay,
      pregnancy: medical.includes("pregnancy"),
    });
    const trend = weightTrend(profile, checkIns);
    // Drinks already planned this week count toward the weekly drinking amount.
    const weekStart = addDays(date, -6);
    const recentDrinks = plans
      .filter((p) => p.date >= weekStart)
      .flatMap((p) => p.meals.meals)
      .reduce((sum, meal) => sum + mealDrinks(meal), 0);
    const limits = mealLimits(profile, {
      pregnancy: medical.includes("pregnancy"),
      recentDrinks,
    });
    const equipment = availableEquipment(profile);
    const guardrails = workoutGuardrails(profile, flags, recent);

    progress(
      `planning ${weekday} ${date}: ${split.label}, ${sessionType}${trip ? `, travelling in ${trip.location}` : ""}`,
    );
    const [exercise, diet] = await Promise.all([
      runExerciseAgent(
        this.app,
        profile,
        {
          date,
          weekday,
          trainingDay,
          split,
          sessionType,
          flags,
          recent,
          equipment,
          guardrails,
          history,
          ...(trip ? { trip } : {}),
        },
        progress,
      ),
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
          recent: recent.slice(-7),
          limits,
          history,
          ...(trip ? { trip } : {}),
        },
        progress,
      ),
    ]);

    const plan: DayPlan = {
      date,
      createdAt: new Date().toISOString(),
      split,
      flags,
      workout: exercise.workout,
      meals: diet.meals,
      models: { exercise: exercise.model, diet: diet.model },
      ...(trip ? { travel: planTravel(trip) } : {}),
    };
    this.store.savePlan(plan);
    return plan;
  }
}
