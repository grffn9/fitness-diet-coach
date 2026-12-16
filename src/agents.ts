import type { ChatMessage, RunEvent } from "model-backends";
import type { AskOptions } from "./app.ts";
import { checkMeals } from "./nutrition.ts";
import {
  availableEquipment,
  checkWorkoutSafety,
  FLAG_RULES,
  needsClearance,
  workoutGuardrails,
  type EquipmentContext,
  type WorkoutGuardrails,
} from "./training.ts";
import type {
  CheckIn,
  DayPlan,
  ExerciseItem,
  Meal,
  MealPlan,
  Profile,
  Split,
  Targets,
  WorkoutPlan,
} from "./types.ts";

/** The part of App the agents use, so tests can pass a scripted one. */
export interface Asker {
  ask(prompt: string | ChatMessage[], options?: AskOptions): AsyncGenerator<RunEvent>;
}

export type Progress = (message: string) => void;

type Check<T> = { value: T; problems: string[] } | { value: null; problems: string[] };

/** Runs a prompt and returns the full answer text and the model that wrote it. */
export async function collectText(
  app: Asker,
  prompt: string | ChatMessage[],
  options: AskOptions,
  progress: Progress = () => {},
): Promise<{ text: string; model: string }> {
  let text = "";
  let model = "unknown model";
  for await (const event of app.ask(prompt, options)) {
    if (event.type === "text") text += event.text;
    else if (event.type === "attempt") progress(`asking ${event.label}`);
    else if (event.type === "fallback") {
      progress(`${event.from} failed (${event.kind}), trying the next model`);
      if (event.restart) text = "";
    } else if (event.type === "done") model = event.label;
  }
  return { text, model };
}

/** The first JSON object in a model's answer, with or without a ```json fence. */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The answer had no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * Asks for JSON and checks it. On a parse failure or problems, asks once more with the
 * problems listed. Returns the last valid value with any problems that remain.
 */
async function askChecked<T>(
  app: Asker,
  prompt: string,
  options: AskOptions,
  check: (raw: unknown) => Check<T>,
  progress: Progress,
  attempts = 2,
): Promise<{ value: T; problems: string[]; model: string }> {
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  let best: { value: T; problems: string[]; model: string } | null = null;
  let lastError = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { text, model } = await collectText(app, messages, options, progress);
    let result: Check<T>;
    try {
      result = check(extractJson(text));
    } catch (error) {
      result = { value: null, problems: [error instanceof Error ? error.message : String(error)] };
    }
    if (result.value !== null) {
      if (!best || result.problems.length < best.problems.length) {
        best = { value: result.value, problems: result.problems, model };
      }
      if (!result.problems.length) return best;
    }
    lastError = result.problems.join("\n");
    if (attempt < attempts) {
      progress(`fixing: ${result.problems.slice(0, 3).join("; ")}`);
      messages.push(
        { role: "assistant", content: text },
        {
          role: "user",
          content: `Your answer has these problems:\n${result.problems
            .map((p) => `- ${p}`)
            .join("\n")}\nReply again with the whole corrected JSON object only.`,
        },
      );
    }
  }
  if (best) return best;
  throw new Error(`The model did not return a usable plan: ${lastError}`);
}

const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : fallback;
const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "string" ? Number.parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
};
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean) : [];
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const SAFETY = `You are not a doctor. Never diagnose or change medications. Treat every listed medical rule as a hard limit, and when something in the medical notes is unclear, choose the safer option and say so in cautions.`;

export const EXERCISE_INSTRUCTIONS = `You are an expert strength and conditioning coach writing one day's training session.
${SAFETY}
Use the split and session type you are given; do not switch splits. Fit the entire session (warm-up, exercises, cool-down) within the available workout time and only use equipment available at the user's training location.
If the user has an active OT/PT routine, incorporate their recommended OT/PT exercises into the session and strictly obey all clinician restrictions and injury rules.
Enforce safety guardrails: respect clinician-clearance holds (keep RPE 6 or below, no high-impact or heavy axial lifts), respect deloads (reduce sets and keep RPE 7 or below), and keep progression bounded (small increments only when recent sessions went well; hold or reduce after pain, high RPE, or skipped sessions). Mention loads from the notes when you have them.
On a rest day, give a short recovery routine (walking, mobility, stretching, and any gentle OT/PT work if enrolled) and no lifting.
Reply with one JSON object only, no prose, in this shape:
{"title": string, "sessionType": string, "rest": boolean, "durationMinutes": number,
 "warmup": [string], "exercises": [{"name": string, "sets": number, "reps": string, "rest": string, "intensity": string, "notes": string}],
 "cooldown": [string], "cautions": [string], "rationale": string}
"intensity" is an RPE or a load, such as "RPE 7" or "60 kg". "rationale" is two or three sentences on why this session, today.`;

export const DIET_INSTRUCTIONS = `You are a registered-dietitian-level meal planner writing one day of meals.
${SAFETY}
Every constraint, allergy and diet style is a hard rule: never include an ingredient that breaks one, including hidden sources (soy sauce has wheat, pesto has nuts, many broths have gluten). Avoid the dislikes.
Hit the calorie and protein targets within about 5%, and carbs and fat within about 10%. Lean on the favorite meals and cuisines, keep prep inside the cooking time, and don't repeat meals from the last few days.
Name ingredients plainly with amounts, such as "150 g chicken breast" or "1 cup cooked brown rice". Use the qualified name for a safe swap, such as "gluten-free pasta" or "oat milk".
Reply with one JSON object only, no prose, in this shape:
{"meals": [{"slot": string, "title": string, "ingredients": [string], "instructions": string, "prepMinutes": number, "calories": number, "proteinG": number, "carbsG": number, "fatG": number}],
 "hydration": string, "groceryList": [string], "rationale": string}
"slot" is Breakfast, Lunch, Dinner or Snack. "rationale" is two or three sentences.`;

export interface ExerciseContext {
  date: string;
  weekday: string;
  trainingDay: boolean;
  split: Split;
  sessionType: string;
  flags: string[];
  recent: { date: string; plan?: DayPlan; checkIn?: CheckIn }[];
  equipment?: EquipmentContext;
  guardrails?: WorkoutGuardrails;
}

/** The profile fields and history the exercise agent needs, as a prompt. */
export function exercisePrompt(profile: Profile, ctx: ExerciseContext): string {
  const equip = ctx.equipment ?? availableEquipment(profile);
  const guardrails = ctx.guardrails ?? workoutGuardrails(profile, ctx.flags, ctx.recent);
  const rules = ctx.flags.flatMap((flag) => {
    const key = flag.split(":")[0] ?? flag;
    return FLAG_RULES[key] ? [FLAG_RULES[key]] : flag.includes(":") ? [flag] : [];
  });
  const history = ctx.recent.map(({ date, plan, checkIn }) => ({
    date,
    planned: plan
      ? {
          sessionType: plan.workout.sessionType,
          exercises: plan.workout.exercises.map(
            (e) => `${e.name} ${e.sets}x${e.reps} @ ${e.intensity}`,
          ),
        }
      : undefined,
    reported: checkIn
      ? {
          workout: checkIn.workout,
          rpe: checkIn.rpe,
          soreness: checkIn.soreness,
          pain: checkIn.pain,
          notes: checkIn.workoutNotes,
          sleepHours: checkIn.sleepHours,
          energy: checkIn.energy,
        }
      : undefined,
  }));
  return JSON.stringify(
    {
      task: ctx.trainingDay
        ? `Write the ${ctx.sessionType} session for ${ctx.weekday} ${ctx.date}.`
        : `${ctx.weekday} ${ctx.date} is a rest day. Write a light recovery routine.`,
      split: { name: ctx.split.label, rotation: ctx.split.rotation, why: ctx.split.why },
      sessionType: ctx.trainingDay ? ctx.sessionType : "rest",
      athlete: {
        age: profile.age,
        sex: profile.sex,
        heightCm: profile.heightCm,
        weightKg: profile.weightKg,
        goal: profile.goal,
        targetWeightKg: profile.targetWeightKg,
        goalNotes: profile.goalNotes,
        experience: profile.experience,
        trainingLocation: equip.location,
        equipment: equip.tier,
        homeEquipment: profile.homeEquipment,
        gymEquipment: profile.gymEquipment,
        availableEquipment: {
          location: equip.location,
          tier: equip.tier,
          notes: equip.notes,
          unavailable: [...equip.disallowed],
        },
        sessionMinutes: profile.sessionMinutes,
        trainingDaysPerWeek: profile.trainingDays.length,
      },
      medical: {
        conditions: profile.conditions,
        injuries: profile.injuries,
        medications: profile.medications,
        records: profile.medicalNotes.slice(0, 8000),
        clearedByDoctor: profile.doctorCleared,
        needsClearance: needsClearance(profile, ctx.flags),
        otPt: profile.otPt,
        hardRules: rules,
      },
      guardrails: {
        clearanceHold: guardrails.clearanceHold,
        deload: guardrails.deload,
        holdOrReduce: guardrails.holdOrReduce,
        maxRpe: guardrails.maxRpe,
        maxSetsPerExercise: guardrails.maxSetsPerExercise,
        maxTotalSets: guardrails.maxTotalSets,
        rules: guardrails.rules,
      },
      recentHistory: history,
    },
    null,
    2,
  );
}

export function checkWorkout(
  raw: unknown,
  ctx: {
    trainingDay: boolean;
    profile?: Profile;
    flags?: string[];
    recent?: { date: string; plan?: DayPlan; checkIn?: CheckIn }[];
  },
): Check<WorkoutPlan> {
  const o = obj(raw);
  const exercises: ExerciseItem[] = (Array.isArray(o.exercises) ? o.exercises : []).flatMap((e) => {
    const x = obj(e);
    const name = str(x.name);
    if (!name) return [];
    return [
      {
        name,
        sets: Math.max(1, Math.round(num(x.sets, 1))),
        reps: str(x.reps, "-"),
        rest: str(x.rest),
        intensity: str(x.intensity),
        notes: str(x.notes),
      },
    ];
  });
  const plan: WorkoutPlan = {
    title: str(o.title, ctx.trainingDay ? "Training session" : "Recovery day"),
    sessionType: str(o.sessionType, ctx.trainingDay ? "session" : "rest"),
    rest: !ctx.trainingDay,
    durationMinutes: Math.round(num(o.durationMinutes, 0)),
    warmup: strings(o.warmup),
    exercises,
    cooldown: strings(o.cooldown),
    cautions: strings(o.cautions),
    rationale: str(o.rationale),
  };
  const problems: string[] = [];
  if (ctx.trainingDay && exercises.length === 0) problems.push("exercises is empty");
  if (!plan.rationale) problems.push("rationale is missing");
  if (ctx.profile) {
    problems.push(
      ...checkWorkoutSafety(ctx.profile, plan, {
        trainingDay: ctx.trainingDay,
        flags: ctx.flags ?? [],
        recent: ctx.recent ?? [],
      }),
    );
  }
  return { value: plan, problems };
}

export async function runExerciseAgent(
  app: Asker,
  profile: Profile,
  ctx: ExerciseContext,
  progress: Progress = () => {},
): Promise<{ workout: WorkoutPlan; model: string }> {
  const { value, problems, model } = await askChecked(
    app,
    exercisePrompt(profile, ctx),
    { instructions: EXERCISE_INSTRUCTIONS, task: "exercise-plan" },
    (raw) => {
      const result = checkWorkout(raw, {
        trainingDay: ctx.trainingDay,
        profile,
        flags: ctx.flags,
        recent: ctx.recent,
      });
      if (result.value && ctx.trainingDay) result.value.sessionType = ctx.sessionType;
      return result;
    },
    (m) => progress(`exercise agent: ${m}`),
  );
  if (problems.length) {
    const existing = new Set(value.cautions);
    for (const p of problems) {
      if (!existing.has(p)) value.cautions.push(p);
    }
  }
  return { workout: value, model };
}

export interface DietContext {
  date: string;
  weekday: string;
  trainingDay: boolean;
  sessionType: string;
  targets: Targets;
  weightKgPerWeek: number | null;
  recent: { date: string; plan?: DayPlan; checkIn?: CheckIn }[];
}

const CONSTRAINT_TEXT: Record<string, string> = {
  gluten_free: "gluten-free (no wheat, barley, rye, regular soy sauce, regular pasta or bread)",
  dairy_free: "dairy-free",
  nut_free: "no tree nuts",
  peanut_free: "no peanuts",
  egg_free: "egg-free",
  soy_free: "soy-free",
  shellfish_free: "no shellfish",
  fish_free: "no fish",
  pork_free: "no pork",
  low_sodium: "low sodium",
  low_fodmap: "low FODMAP",
  halal: "halal",
  kosher: "kosher (no pork or shellfish, never meat with dairy)",
};

export function dietPrompt(profile: Profile, ctx: DietContext): string {
  return JSON.stringify(
    {
      task: `Plan ${profile.mealsPerDay} meals and snacks for ${ctx.weekday} ${ctx.date}.`,
      day: ctx.trainingDay ? `training day (${ctx.sessionType})` : "rest day",
      targets: {
        calories: ctx.targets.calories,
        proteinG: ctx.targets.proteinG,
        carbsG: ctx.targets.carbsG,
        fatG: ctx.targets.fatG,
      },
      hardRules: {
        dietStyle: profile.dietStyle,
        constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
        allergies: profile.allergies,
        medicalConditions: profile.conditions,
        medications: profile.medications,
      },
      preferences: {
        favoriteMeals: profile.favoriteMeals,
        dislikes: profile.dislikes,
        cookingMinutesPerDay: profile.cookingMinutes,
        notes: profile.dietNotes,
      },
      goal: profile.goal,
      weightTrendKgPerWeek: ctx.weightKgPerWeek,
      recentDays: ctx.recent.map(({ date, plan, checkIn }) => ({
        date,
        planned: plan?.meals.meals.map((m) => m.title),
        adherence: checkIn?.mealAdherence,
        feedback: checkIn?.mealNotes,
        energy: checkIn?.energy,
      })),
    },
    null,
    2,
  );
}

export function checkMealPlan(
  raw: unknown,
  profile: Profile,
  targets: Targets,
): Check<Omit<MealPlan, "warnings">> {
  const o = obj(raw);
  const meals: Meal[] = (Array.isArray(o.meals) ? o.meals : []).flatMap((m) => {
    const x = obj(m);
    const title = str(x.title);
    if (!title) return [];
    return [
      {
        slot: str(x.slot, "Meal"),
        title,
        ingredients: strings(x.ingredients),
        instructions: str(x.instructions),
        prepMinutes: Math.round(num(x.prepMinutes)),
        calories: Math.round(num(x.calories)),
        proteinG: Math.round(num(x.proteinG)),
        carbsG: Math.round(num(x.carbsG)),
        fatG: Math.round(num(x.fatG)),
      },
    ];
  });
  const problems: string[] = [];
  if (meals.length < 2) problems.push("meals needs at least two entries");
  problems.push(
    ...checkMeals(profile, meals).map((p) => `breaks the user's rules: ${p}. Replace it.`),
  );
  const total = meals.reduce((sum, m) => sum + m.calories, 0);
  if (meals.length && Math.abs(total - targets.calories) / targets.calories > 0.1) {
    problems.push(`meals add up to ${total} kcal but the target is ${targets.calories} kcal`);
  }
  const protein = meals.reduce((sum, m) => sum + m.proteinG, 0);
  if (meals.length && protein < targets.proteinG * 0.9) {
    problems.push(`meals have ${protein} g protein but the target is ${targets.proteinG} g`);
  }
  return {
    value: {
      targets,
      meals,
      hydration: str(o.hydration),
      groceryList: strings(o.groceryList),
      rationale: str(o.rationale),
    },
    problems,
  };
}

export async function runDietAgent(
  app: Asker,
  profile: Profile,
  ctx: DietContext,
  progress: Progress = () => {},
): Promise<{ meals: MealPlan; model: string }> {
  const { value, model } = await askChecked(
    app,
    dietPrompt(profile, ctx),
    { instructions: DIET_INSTRUCTIONS, task: "diet-plan" },
    (raw) => checkMealPlan(raw, profile, ctx.targets),
    (m) => progress(`diet agent: ${m}`),
  );
  // Rule breaks the model didn't fix stay visible on the plan. Macro misses are just shown.
  return { meals: { ...value, warnings: checkMeals(profile, value.meals) }, model };
}
