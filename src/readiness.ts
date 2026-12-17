import { addDays } from "./training.ts";
import type { CheckIn, ExternalWorkout, Readiness } from "./types.ts";

const EFFORT: Record<ExternalWorkout["intensity"], number> = { low: 0.5, moderate: 1, high: 2 };

/** A coaching estimate from logged recovery signals over three calendar days. */
export function assessReadiness(date: string, checkIns: CheckIn[]): Readiness {
  const weights = new Map([
    [date, 1],
    [addDays(date, -1), 0.75],
    [addDays(date, -2), 0.35],
  ]);
  const recent = checkIns
    .filter((checkIn) => weights.has(checkIn.date))
    .sort((a, b) => b.date.localeCompare(a.date));
  const sleep = recent.flatMap(({ date, sleepHours }) =>
    sleepHours === undefined ? [] : [{ date, hours: sleepHours }],
  );
  const latestSleep = sleep[0] ?? null;
  const recentNight =
    latestSleep && latestSleep.date >= addDays(date, -1) ? latestSleep.hours : null;
  const average =
    sleep.length >= 2 ? sleep.reduce((sum, night) => sum + night.hours, 0) / sleep.length : null;
  const lowSleep = (recentNight !== null && recentNight < 7) || (average !== null && average < 7);
  const veryLowSleep =
    (recentNight !== null && recentNight < 5) || (average !== null && average < 5);

  const externalWorkouts = recent.flatMap((checkIn) =>
    (checkIn.externalWorkouts ?? []).map((workout) => ({
      ...workout,
      date: checkIn.date,
      load: workout.durationMinutes * EFFORT[workout.intensity] * (weights.get(checkIn.date) ?? 0),
    })),
  );
  const externalLoad = Math.round(externalWorkouts.reduce((sum, workout) => sum + workout.load, 0));
  const elevatedLoad = externalLoad >= 50;
  const reasons: string[] = [];
  if (lowSleep) reasons.push(veryLowSleep ? "Very short sleep recently." : "Short sleep recently.");
  if (elevatedLoad) {
    reasons.push(
      externalLoad >= 120
        ? "High recent external workout load."
        : "Elevated recent external workout load.",
    );
  }

  let status: Readiness["status"] = "unlogged";
  if (latestSleep || externalWorkouts.length) status = "ready";
  if (lowSleep || elevatedLoad) status = "reduced";
  if (veryLowSleep || externalLoad >= 120 || (lowSleep && elevatedLoad)) status = "recovery";
  return { date, status, latestSleep, externalLoad, externalWorkouts, reasons };
}
