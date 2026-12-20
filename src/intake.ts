// What a day adds up to once logged meals stand in for the planned meals they replaced.
import { mealDrinks } from "./nutrition.ts";
import type { DayIntake, DayPlan, LoggedMeal, Nutrition } from "./types.ts";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What a day adds up to: each logged meal takes the place of the planned meal it replaced (found
 * by title, then by slot, never twice), and any other logged meal is extra.
 */
export function dayIntake(date: string, plan: DayPlan | null, logs: LoggedMeal[]): DayIntake {
  const planned = (plan?.meals.meals ?? []).map((meal) => ({
    slot: meal.slot,
    title: meal.title,
    calories: meal.calories,
    proteinG: meal.proteinG,
    carbsG: meal.carbsG,
    fatG: meal.fatG,
    alcoholDrinks: mealDrinks(meal),
    replacedBy: null as string | null,
  }));
  for (const log of logs) {
    if (!log.replaces) continue;
    const { slot, title } = log.replaces;
    const open = planned.filter((meal) => meal.replacedBy === null);
    const match =
      (title && open.find((meal) => same(meal.title, title))) ||
      (slot && open.find((meal) => same(meal.slot, slot)));
    if (match) match.replacedBy = log.id;
  }
  const loggedTotals = sumNutrition(logs);
  const kept = planned.filter((meal) => meal.replacedBy === null);
  const totals = {
    calories: loggedTotals.calories,
    proteinG: loggedTotals.proteinG,
    carbsG: loggedTotals.carbsG,
    fatG: loggedTotals.fatG,
    alcoholDrinks: loggedTotals.alcoholDrinks,
  };
  for (const meal of kept) {
    totals.calories += meal.calories;
    totals.proteinG += meal.proteinG;
    totals.carbsG += meal.carbsG;
    totals.fatG += meal.fatG;
    totals.alcoholDrinks += meal.alcoholDrinks;
  }
  return { date, planned, logged: logs, totals, loggedTotals };
}

function sumNutrition(logs: LoggedMeal[]): Nutrition {
  const total: Nutrition = {
    calories: 0,
    proteinG: 0,
    carbsG: 0,
    fatG: 0,
    fiberG: 0,
    sugarG: 0,
    sodiumMg: 0,
    alcoholDrinks: 0,
  };
  for (const log of logs) {
    for (const key of Object.keys(total) as (keyof Nutrition)[]) total[key] += log[key];
  }
  return total;
}
