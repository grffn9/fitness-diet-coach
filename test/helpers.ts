import type { ChatMessage, RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import type { AskOptions } from "../src/app.ts";
import { parseProfile } from "../src/profile.ts";
import type { Profile } from "../src/types.ts";

export function profile(overrides: Record<string, unknown> = {}): Profile {
  return parseProfile({
    name: "Sam",
    age: 30,
    sex: "male",
    heightCm: 180,
    weightKg: 80,
    goal: "build_muscle",
    experience: "intermediate",
    trainingDays: [1, 3, 5],
    sessionMinutes: 60,
    equipment: "full_gym",
    dietStyle: "omnivore",
    ...overrides,
  });
}

export const WORKOUT = {
  title: "Push day",
  sessionType: "push",
  rest: false,
  durationMinutes: 60,
  warmup: ["5 min bike"],
  exercises: [
    { name: "Bench press", sets: 4, reps: "6-8", rest: "2 min", intensity: "RPE 7", notes: "" },
  ],
  cooldown: ["Chest stretch"],
  cautions: [],
  rationale: "Push is next in the rotation.",
};

/**
 * A scripted diet answer of three meals that hit the calorie and protein targets, with the fat
 * and carbs dailyTargets would give, eating times, recipes and costs. `overrides` is merged into
 * every meal, or into one meal by index when it is a function.
 */
export function meals(
  calories: number,
  protein: number,
  ingredients: string[] = ["rice"],
  overrides: Record<string, unknown> | ((i: number) => Record<string, unknown>) = {},
) {
  const per = (n: number) => Math.round(n / 3);
  const fat = Math.round((calories * 0.28) / 9);
  const carbs = Math.max(0, Math.round((calories - protein * 4 - fat * 9) / 4));
  const times = ["07:30", "12:30", "18:30"];
  return {
    meals: ["Breakfast", "Lunch", "Dinner"].map((slot, i) => ({
      slot,
      suggestedTime: times[i] ?? "12:00",
      title: `${slot} bowl`,
      ingredients: i === 1 ? ingredients : ["150 g chicken breast", "1 cup cooked rice"],
      instructions: "Cook and eat.",
      recipe: ["Cook the rice for 12 minutes.", "Pan-sear the chicken and serve over the rice."],
      prepMinutes: 15,
      eatingMinutes: 20,
      estimatedCost: 3.5,
      drink: "Water",
      alcoholDrinks: 0,
      calories: per(calories),
      proteinG: per(protein),
      carbsG: per(carbs),
      fatG: per(fat),
      ...(typeof overrides === "function" ? overrides(i) : overrides),
    })),
    hydration: "3 L water",
    groceryList: ["chicken", "rice"],
    rationale: "Hits the targets.",
  };
}

/**
 * A stand-in for App: answers from a function of (which agent, attempt, prompt). Records every
 * call so tests can check what each agent was asked.
 */
export function scriptedAsker(
  answer: (agent: "exercise" | "diet", attempt: number, prompt: ChatMessage[]) => unknown,
) {
  const calls: { agent: "exercise" | "diet"; messages: ChatMessage[] }[] = [];
  const asker: Asker = {
    async *ask(prompt: string | ChatMessage[], options: AskOptions = {}): AsyncGenerator<RunEvent> {
      const messages =
        typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt;
      const agent = options.task === "diet-plan" ? "diet" : "exercise";
      calls.push({ agent, messages: [...messages] });
      const attempt = calls.filter((c) => c.agent === agent).length;
      const value = answer(agent, attempt, messages);
      yield { type: "attempt", backend: "fake", label: "Fake model" };
      yield {
        type: "text",
        text: typeof value === "string" ? value : "```json\n" + JSON.stringify(value) + "\n```",
      };
      yield {
        type: "done",
        backend: "fake",
        label: "Fake model",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, calls };
}
