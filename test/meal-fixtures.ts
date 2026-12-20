// Shared fixtures for the meal log tests.
import type { ChatMessage, RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import type { AskOptions } from "../src/app.ts";
import { parseLoggedMeal } from "../src/meal-log.ts";
import type { DayPlan, LoggedMeal } from "../src/types.ts";
import { meals, WORKOUT } from "./helpers.ts";

export const TODAY = "2026-12-20";
export const NOW = new Date(`${TODAY}T13:00:00Z`);
export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const PHOTO = { name: "lunch.png", mime: "image/png", data: TINY_PNG_BASE64 };

/** What a vision model might say about a photo of a burrito bowl. */
export function burritoEstimate(overrides: Record<string, unknown> = {}) {
  return {
    title: "Chicken burrito bowl",
    items: [
      { name: "grilled chicken", portion: "150 g", calories: 250 },
      { name: "white rice", portion: "1 cup", calories: 205 },
      { name: "black beans", portion: "1/2 cup", calories: 115 },
      { name: "guacamole", portion: "2 tbsp", calories: 50 },
    ],
    calories: 620,
    proteinG: 50,
    carbsG: 70,
    fatG: 14,
    fiberG: 11,
    sugarG: 3,
    sodiumMg: 900,
    alcoholDrinks: 0,
    confidence: "medium",
    notes: "Portions judged against the bowl's size.",
    ...overrides,
  };
}

/** A stand-in model that answers every call with `answer(attempt)` and records each call. */
export function estimateAsker(answer: (attempt: number) => unknown) {
  const calls: { messages: ChatMessage[]; options: AskOptions }[] = [];
  const asker: Asker = {
    async *ask(prompt: string | ChatMessage[], options: AskOptions = {}): AsyncGenerator<RunEvent> {
      const messages =
        typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt;
      calls.push({ messages: [...messages], options });
      const value = answer(calls.length);
      if (value instanceof Error) throw value;
      yield { type: "attempt", backend: "fake", label: "Vision model" };
      yield { type: "text", text: "```json\n" + JSON.stringify(value) + "\n```" };
      yield {
        type: "done",
        backend: "fake",
        label: "Vision model",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, calls };
}

/** A plan whose three meals are 700 kcal, 50 g protein each, from the shared test helper. */
export function planFor(
  date: string,
  overrides: (i: number) => Record<string, unknown> = () => ({}),
): DayPlan {
  const m = meals(2100, 150, ["rice"], overrides);
  return {
    date,
    createdAt: `${date}T06:00:00Z`,
    split: { id: "full_body", label: "Full body", rotation: ["full_body"], why: "" },
    flags: [],
    workout: WORKOUT,
    meals: {
      ...m,
      targets: { calories: 2100, proteinG: 150, carbsG: 230, fatG: 65, why: [] },
      warnings: [],
    },
    models: { exercise: "Fake", diet: "Fake" },
  };
}

/** An approved log, as parseLoggedMeal makes it. */
export function logged(overrides: Record<string, unknown> = {}): LoggedMeal {
  return parseLoggedMeal(
    {
      date: TODAY,
      title: "Chicken burrito bowl",
      calories: 620,
      proteinG: 50,
      carbsG: 70,
      fatG: 14,
      source: "photo",
      model: "Vision model",
      ...overrides,
    },
    TODAY,
    NOW,
  );
}
