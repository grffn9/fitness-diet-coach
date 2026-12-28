import type { ChatMessage, RunEvent } from "model-backends";
import { problemCount, UnusableAnswerError } from "./ai-errors.ts";
import type { AskOptions } from "./app.ts";
import { dayIntake } from "./intake.ts";
import {
  breaksDietRule,
  checkDrinks,
  checkMealCooldown,
  checkMealLimits,
  checkMeals,
  MEAL_COOLDOWN_DAYS,
  mealGuidance,
  mealLimits,
  minutesOfDay,
  plannedDietStyle,
} from "./nutrition.ts";
import { activeTherapies, THERAPY_NAMES } from "./profile.ts";
import { dietPlacePrompt } from "./places.ts";
import { PREGNANCY_FOOD_TEXT } from "./pregnancy-food.ts";
import { checkGroceryList, planWarnings } from "./shopping.ts";
import { dietTravelPrompt, exerciseTravelPrompt } from "./travel.ts";
import {
  availableEquipment,
  checkWorkoutRotation,
  inspectWorkout,
  extraSessionKeys,
  FLAG_RULES,
  medicalFlags,
  needsClearance,
  sessionLength,
  sessionsPerDay,
  sessionsPerWeek,
  workoutGuardrails,
  type EquipmentContext,
  type LoadHistory,
  type WorkoutGuardrails,
} from "./training.ts";
import { COACH_DECIDES } from "./types.ts";
import type {
  CheckIn,
  DayPlan,
  ExerciseItem,
  ExtraSession,
  ExtraSessionCheckIn,
  HistoryDay,
  LoggedMeal,
  Meal,
  MealLimits,
  MealPlan,
  PlanPlace,
  Profile,
  Readiness,
  TrainingChoice,
  Split,
  Targets,
  Trip,
  WorkoutPlan,
} from "./types.ts";

/** The part of App the agents use, so tests can pass a scripted one. */
export interface Asker {
  ask(prompt: string | ChatMessage[], options?: AskOptions): AsyncGenerator<RunEvent>;
}

/**
 * Hears how a request is going. `message` goes to the server's log, so it never holds anything
 * about the person: no allergy, diet or medical rule, restriction, trip location or model text.
 * `personal` is the same line with those details, only for the person's own terminal.
 */
export type Progress = (message: string, personal?: string) => void;

/** Puts who is speaking, such as "diet agent", in front of each line. */
export const progressOf =
  (who: string, progress: Progress): Progress =>
  (message, personal) =>
    progress(`${who}: ${message}`, personal === undefined ? undefined : `${who}: ${personal}`);

export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/**
 * A checked answer. `unsafe` is true when it breaks an allergy, diet, injury, clinician, alcohol
 * or intensity limit, or is empty, so there is nothing to call safe. Checks with no such limits
 * leave it out.
 */
export type Check<T> = ({ value: T } | { value: null }) & {
  problems: string[];
  unsafe?: boolean;
  /** True when only something beside the answer itself, such as a grocery list, breaks a rule. */
  unsafeList?: boolean;
};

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
 * Asks for JSON and checks it. On a parse failure or problems, asks again with the problems
 * listed, up to `attempts` times. Returns the first answer without problems, else the best valid
 * one with the problems it has: a safe answer beats one whose list isn't safe, which beats an
 * unsafe one, then fewer problems wins, and on a tie the earlier answer is kept.
 */
export async function askChecked<T>(
  app: Asker,
  prompt: string,
  options: AskOptions,
  check: (raw: unknown) => Check<T>,
  progress: Progress,
  attempts = 2,
): Promise<{ value: T; problems: string[]; model: string }> {
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  let best: { value: T; problems: string[]; model: string } | null = null;
  let bestRisk = 0;
  let lastProblems: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { text, model } = await collectText(app, messages, options, progress);
    let result: Check<T>;
    try {
      result = check(extractJson(text));
    } catch (error) {
      result = { value: null, problems: [error instanceof Error ? error.message : String(error)] };
    }
    if (result.value !== null) {
      const { value, problems, unsafe, unsafeList } = result;
      if (!problems.length) return { value, problems, model };
      const risk = unsafe ? 2 : unsafeList ? 1 : 0;
      const better =
        !best || (risk === bestRisk ? problems.length < best.problems.length : risk < bestRisk);
      if (better) {
        best = { value, problems, model };
        bestRisk = risk;
      }
    }
    lastProblems = result.problems;
    if (attempt < attempts) {
      progress(
        `asking again to fix ${problemCount(result.problems)}`,
        `fixing: ${result.problems.slice(0, 3).join("; ")}`,
      );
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
  throw new UnusableAnswerError(lastProblems);
}

export const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : fallback;
/**
 * The number a string starts with. Commas split thousands when they set off groups of three
 * ("1,850", "1,250.5 kcal"), else a comma is the decimal mark ("12,5", "0,125", "1.250,5").
 */
function leadingNumber(text: string): number {
  const thousands = /^\s*[+-]?[1-9]\d{0,2}(?:,\d{3})+(?!\d)(?:\.\d+)?/.exec(text);
  if (thousands) return Number.parseFloat(thousands[0].replaceAll(",", ""));
  // A second comma makes it a list, such as "1,2,3".
  const decimal = /^\s*[+-]?(?:[1-9]\d{0,2}(?:\.\d{3})+|\d+),\d+(?![\d,])/.exec(text);
  if (decimal) return Number.parseFloat(decimal[0].replaceAll(".", "").replace(",", "."));
  return Number.parseFloat(text);
}
export const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "string" ? leadingNumber(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
};
/** One decimal, for body measurements stored with more so that pounds read back as typed. */
const round1 = (n: number): number => Math.round(n * 10) / 10;
export const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean) : [];
export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const SAFETY = `You are not a doctor. Never diagnose or change medications. Treat every listed medical rule as a hard limit, and when something in the medical notes is unclear, choose the safer option and say so in cautions.`;

/** How the agents that choose food read what the person wrote about their health. */
export const MEDICAL_NOTES_RULE = `hardRules.medicalNotes is whatever the user typed or pasted about their health, in any form. Infer from it what you can about what they should and shouldn't eat and drink, and treat it as a hard rule: a limit or number from their clinician wins over the targets and aims in this prompt. Where it is unclear or says nothing about food, go on with what it does tell you. When hardRules.kidneyDisease is present, it wins over anything here about reaching a protein number.`;

export const EXERCISE_INSTRUCTIONS = `You are an expert strength and conditioning coach writing one day's training session.
${SAFETY}
Use the split and session type you are given; do not switch splits. Never repeat the previous session's exact exercise list; vary exercises or variations. Fit the entire session (warm-up, exercises, cool-down) within the available workout time and only use equipment available at the user's training location.
medical.therapies lists every physical (PT) and occupational therapy (OT) program the user attends now, one per condition. Strictly obey every program's clinician restrictions and all injury rules.
Each program's recommendedExercises is the user's note from their clinician, in whatever form they entered it. Infer from it what you can about what belongs in today's sessions, using recentHistory when that depends on earlier days, and include it. Where the note is unclear or says nothing, go on with what it does tell you. When you leave out something the note asks for today, say which and why in cautions; a restriction or injury rule always wins over a recommendation.
athlete.maxSessionsPerDay is the most sessions the day may hold, this main session included. Below that limit you may add sessions at other times of day in extraSessions. Use one when a program's clinician restrictions keep its exercises apart from the workout (for example OT exercises that must not be part of a workout), or when the goal is better served by a second short session, such as a nightly stretch or an easy run for someone training for a marathon or another endurance event. Most days need no extra session, so never add one just to fill the limit. Every extra session follows the same medical, injury, equipment, time and intensity rules as the main one. When maxSessionsPerDay is 1 there is no room for another session: if a program forbids its exercises in the workout, leave them out and say so in cautions.
In recentHistory, "planned" and "reported" are about the main session; a day's "extraSessions" lists each extra session's exercises and what the user "reported" for it: its status (done, partial or skipped) and, when they gave them, its rpe, any pain and notes ("reported" is missing when they said nothing). Use it to see whether those sessions are getting done and how they went, and treat pain reported in an extra session as you would pain in the main one.
Enforce safety guardrails: respect clinician-clearance holds (keep RPE 6 or below, no high-impact or heavy axial lifts), respect deloads (reduce sets and keep RPE 7 or below), and keep progression bounded (small increments only when recent sessions went well; hold or reduce after pain, high RPE, or skipped sessions). The load and set limits are measured from each exercise's entry in guardrails.lastLoads, not from recentHistory: it leaves out skipped sessions, prefers normal days to light ones and can be older than recentHistory. An entry without a load still limits the sets. Mention loads from the notes when you have them.
When athlete.trainingChoice is present, the user chose between going to the gym and staying home today; follow its rule.
When the prompt has a travel section, the user is away from home: use only the travel equipment it lists, suited to a hotel room, hotel gym or park, and still obey every medical, injury and OT/PT rule.
On a rest day, give a short recovery routine (walking, mobility, stretching, and any gentle OT/PT work if enrolled) and no lifting.
Reply with one JSON object only, no prose, in this shape:
{"title": string, "sessionType": string, "rest": boolean, "durationMinutes": number,
 "warmup": [string], "exercises": [{"name": string, "sets": number, "reps": string, "rest": string, "intensity": string, "notes": string, "muscles": [string], "description": string}],
 "cooldown": [string], "cautions": [string], "rationale": string,
 "extraSessions": [{"title": string, "timing": string, "durationMinutes": number, "exercises": [same shape as above], "notes": string}]}
"intensity" is an RPE or a load, such as "RPE 7" or "60 kg". "rest" is the time between sets with its unit, such as "90 s" or "2 min" (the app runs a timer from it), or "" when there is none. "muscles" lists the one to four muscles the exercise mainly works or stretches, main one first, in plain words such as "chest" or "front of the thighs". "description" tells someone new to the exercise how to do it: one or two sentences on the setup and the movement, within every restriction and injury rule; "notes" is for anything particular to today. "rationale" is two or three sentences on why this session, today. "extraSessions" is [] when the day has only the main session; "timing" says when in the day, such as "Evening" or "Before bed", and "notes" says why it is a session of its own.`;

export const DIET_INSTRUCTIONS = `You are a registered-dietitian-level meal planner writing one day of meals.
${SAFETY}
${MEDICAL_NOTES_RULE}
Every constraint, allergy and diet style is a hard rule: never include an ingredient that breaks one, including hidden sources (soy sauce has wheat, pesto has nuts, many broths have gluten). Avoid the dislikes.
Hit the calorie and protein targets within about 5%, and carbs and fat within about 10%. Lean on the favorite meals and cuisines, but never repeat an identical main meal (anything but a snack) from the last 3 days.
The limits are hard rules too: keep the day's total prep time inside cookingMinutesPerDay (batch-cook or use no-cook meals when time is short), make each meal quick enough to eat within eatingMinutesPerMeal (when either is null the user left it to you, so choose what suits an ordinary day), and keep the day's ingredient cost inside foodBudgetPerDay when one is given, choosing cheaper staples (oats, rice, beans, lentils, eggs, frozen vegetables, seasonal produce) when the budget is tight.
Respect the drinking limit: with maxAlcoholicDrinksToday at 0, use no alcohol anywhere, including cooking wine, beer batter or mirin; otherwise include at most that many standard drinks, only if they fit the day, and count their calories in that meal.
Give each meal a suggested eating time ("HH:MM", 24-hour) spread sensibly through the day, at least the eating time apart; on a training day put a carb-rich meal or snack 1-3 hours before training and a protein-rich meal soon after.
Give a step-by-step recipe for every meal that takes more than 5 minutes to make: short, numbered-in-order steps with heat, times and amounts. A no-prep meal can have an empty recipe.
recentDays[].ate lists meals the user logged instead of the planned ones (or as extras), with what the day really added up to. Learn from it: when the user keeps swapping a meal or eating out at the same time of day, plan something closer to what they actually eat, within every rule. Plan today to the targets as given: don't cut it below them to make up for a day over target, because the targets already follow the weight trend.
When the prompt has a travel section, plan meals the user can actually get from its primary food source where they are (for example ordered restaurant dishes or convenience-store items when there is no kitchen), list each dish's main ingredients, and still obey every allergy, constraint and diet rule.
When the prompt has a foodPlace section, the user is at that location today: plan with its food source and kitchen, and still obey every allergy, constraint and diet rule.
Name ingredients plainly with amounts, such as "150 g chicken breast" or "1 cup cooked brown rice". Use the qualified name for a safe swap, such as "gluten-free pasta" or "oat milk", in groceryList too.
Reply with one JSON object only, no prose, in this shape:
{"meals": [{"slot": string, "suggestedTime": "HH:MM", "title": string, "ingredients": [string], "instructions": string, "recipe": [string], "prepMinutes": number, "eatingMinutes": number, "estimatedCost": number, "drink": string, "alcoholDrinks": number, "calories": number, "proteinG": number, "carbsG": number, "fatG": number}],
 "hydration": string, "groceryList": [string], "rationale": string}
"slot" is Breakfast, Lunch, Dinner or Snack. "instructions" is a one-line summary; "recipe" holds the steps. "estimatedCost" is the meal's ingredient cost in the user's budget currency. "drink" is what to drink with the meal. "alcoholDrinks" counts standard alcoholic drinks in the meal, usually 0. "rationale" is two or three sentences.`;

export interface ExerciseContext {
  date: string;
  weekday: string;
  trainingDay: boolean;
  /** The latest weigh-in. Defaults to the profile's weight. */
  weightKg?: number;
  split: Split;
  sessionType: string;
  flags: string[];
  recent: { date: string; plan?: DayPlan; checkIn?: CheckIn }[];
  /** Every earlier day, for last loads older than `recent`. */
  past?: LoadHistory;
  equipment?: EquipmentContext;
  guardrails?: WorkoutGuardrails;
  readiness?: Readiness;
  recovery?: "reduced" | "recovery";
  rotationNote?: string | null;
  /** Earlier days' sessions, oldest first, for the back-to-back variety check. */
  history?: HistoryDay[];
  /** The active trip, when planning in Travel mode. */
  trip?: Trip;
  /** The place the user trains at that day, when the profile has more than one. */
  place?: PlanPlace;
  /** Going to the gym or staying home, when the user chose one for the day. */
  trainingChoice?: TrainingChoice;
}

/**
 * The exercise agent's note on the day's choice to go to the gym or stay home. Home with no home
 * equipment listed means bodyweight work.
 */
function trainingChoicePrompt(profile: Profile, choice: TrainingChoice) {
  const rule =
    choice === "gym"
      ? "The user chose to go to the gym today rather than train at home. Plan only with the gym's equipment in availableEquipment, and leave out anything only their home has."
      : "The user chose to stay home today rather than go to the gym. Plan only with their home equipment in availableEquipment, and leave out anything only a gym has.";
  const noHomeKit =
    choice === "home" && !profile.homeEquipment.trim()
      ? " No home equipment is listed, so plan bodyweight work only."
      : "";
  return { choice, rule: rule + noHomeKit };
}

/** What Full gym means at home, for the exercise agent: the same rule availableEquipment enforces. */
function homeGymRule({ location, tier, notes }: EquipmentContext) {
  if (location !== "home" || tier !== "full_gym") return {};
  return {
    rule: notes.length
      ? "The user is at home, not in a gym: use only what notes lists, plus bodyweight work."
      : "The user is at home and lists no home equipment, so plan bodyweight work only.",
  };
}

/** The most last loads one prompt lists, the latest sessions' first. */
const MAX_LAST_LOADS = 60;

/** The profile fields and history the exercise agent needs, as a prompt. */
export function exercisePrompt(profile: Profile, ctx: ExerciseContext): string {
  const equip = ctx.equipment ?? availableEquipment(profile);
  // A trip sets its own equipment, so the gym-or-home choice is for days at one of the user's places.
  const choice =
    ctx.trainingChoice && !ctx.trip ? trainingChoicePrompt(profile, ctx.trainingChoice) : undefined;
  const session = sessionLength(profile);
  const perDay = sessionsPerDay(profile);
  const guardrails =
    ctx.guardrails ??
    workoutGuardrails(profile, ctx.flags, ctx.recent, ctx.recovery, ctx.trainingDay, ctx.past);
  const rules = ctx.flags.flatMap((flag) => {
    const key = flag.split(":")[0] ?? flag;
    return FLAG_RULES[key] ? [FLAG_RULES[key]] : flag.includes(":") ? [flag] : [];
  });
  const history = ctx.recent.map(({ date, plan, checkIn }) => ({
    date,
    planned: plan
      ? {
          sessionType: plan.workout.sessionType,
          exercises: plan.workout.exercises.map(exerciseLine),
          // Therapy work often sits in the warm-up or cool-down, and the coach needs it
          // to tell when work due every few days is next due.
          warmup: plan.workout.warmup,
          cooldown: plan.workout.cooldown,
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
    ...extraSessionHistory(plan, checkIn),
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
        heightCm: round1(profile.heightCm),
        weightKg: round1(ctx.weightKg ?? profile.weightKg),
        goal: profile.goal,
        targetWeightKg: profile.targetWeightKg && round1(profile.targetWeightKg),
        goalNotes: profile.goalNotes,
        experience: profile.experience,
        trainingLocation: ctx.trip ? `travelling in ${ctx.trip.location}` : equip.location,
        ...(ctx.place
          ? {
              trainingPlace: {
                name: ctx.place.name,
                rule: "The user trains at more than one place, each with its own equipment. Today they are here: use only the equipment listed for this place, even where recent sessions used other equipment.",
              },
            }
          : {}),
        ...(choice ? { trainingChoice: choice } : {}),
        equipment: equip.tier,
        // Only the lists for where they train today, so the other side's kit isn't planned with.
        ...(equip.location === "gym" ? {} : { homeEquipment: profile.homeEquipment }),
        ...(equip.location === "home" ? {} : { gymEquipment: profile.gymEquipment }),
        availableEquipment: {
          location: equip.location,
          tier: equip.tier,
          notes: equip.notes,
          unavailable: [...equip.disallowed],
          ...homeGymRule(equip),
        },
        sessionMinutes: session.minutes,
        ...(session.chosenBy === "coach"
          ? {
              sessionLength: `The user left workout time to the coach; ${session.minutes} minutes is the coach's pick for a ${profile.experience} lifter. Shorter is fine when the session needs less.`,
            }
          : {}),
        maxSessionsPerDay: perDay.max,
        ...(perDay.chosenBy === "coach"
          ? {
              sessionsPerDay: `The user left the number of sessions to the coach; plan up to ${perDay.max} in all, and only as many as the day needs.`,
            }
          : {}),
        trainingDaysPerWeek: sessionsPerWeek(profile, ctx.flags),
        trainingDays:
          profile.trainingDaysMode === "coach"
            ? "chosen by the coach each day from recent sessions and recovery"
            : profile.trainingDays.map((day) => WEEKDAYS[day]).join(", "),
      },
      medical: {
        conditions: profile.conditions,
        injuries: profile.injuries,
        medications: profile.medications,
        records: profile.medicalNotes.slice(0, 8000),
        clearedByDoctor: profile.doctorCleared,
        needsClearance: needsClearance(profile, ctx.flags),
        therapies: activeTherapies(profile).map((t) => ({
          type: THERAPY_NAMES[t.kind],
          condition: t.condition,
          recommendedExercises: t.recommendedExercises,
          clinicianRestrictions: t.clinicianRestrictions,
        })),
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
        lastLoads: [...guardrails.recentSets].slice(0, MAX_LAST_LOADS).map(([name, sets]) => {
          const load = guardrails.recentLoads.get(name);
          return `${name}: ${load ? `${load.value} ${load.unit}, ` : ""}${sets} sets`;
        }),
      },
      ...(ctx.readiness ? { readiness: ctx.readiness, rotationNote: ctx.rotationNote } : {}),
      ...(ctx.trip ? { travel: exerciseTravelPrompt(ctx.trip) } : {}),
      recentHistory: history,
      avoidRepeating: ctx.history
        ?.filter((d) => d.workout)
        .map((d) => ({ date: d.date, session: d.workout?.title, exercises: d.workout?.exercises })),
    },
    null,
    2,
  );
}

/**
 * Each of a day's extra sessions with its planned exercises and what the user reported for it,
 * matched by key. Reports for a session the plan no longer holds (it was rebuilt) keep their
 * title. Days without extra sessions or reports on them get nothing, so their history reads as
 * it did before a day could hold more than one session.
 */
function extraSessionHistory(plan?: DayPlan, checkIn?: CheckIn) {
  const sessions = plan?.workout.extraSessions ?? [];
  const reports = new Map((checkIn?.extraSessions ?? []).map((r) => [r.key, r]));
  const keys = extraSessionKeys(sessions);
  const extraSessions: {
    title: string;
    timing?: string;
    exercises?: string[];
    reported?: ReturnType<typeof extraSessionReport>;
  }[] = sessions.map((s, i) => {
    const report = reports.get(keys[i]!);
    reports.delete(keys[i]!);
    return {
      title: s.title,
      timing: s.timing,
      exercises: s.exercises.map(exerciseLine),
      reported: report && extraSessionReport(report),
    };
  });
  for (const report of reports.values()) {
    extraSessions.push({ title: report.title, reported: extraSessionReport(report) });
  }
  return extraSessions.length ? { extraSessions } : {};
}

/** What the user said about one extra session, leaving out what they didn't say. */
const extraSessionReport = ({ status, rpe, pain, notes }: ExtraSessionCheckIn) => ({
  status,
  rpe,
  pain,
  notes,
});

const exerciseLine = (e: ExerciseItem): string => `${e.name} ${e.sets}x${e.reps} @ ${e.intensity}`;

/** The named exercises in a model's list, with sets, reps and the rest filled in. */
function exerciseItems(v: unknown): ExerciseItem[] {
  return (Array.isArray(v) ? v : []).flatMap((e) => {
    const x = obj(e);
    const name = str(x.name);
    if (!name) return [];
    const muscles = strings(x.muscles);
    const description = str(x.description);
    return [
      {
        name,
        sets: Math.max(1, Math.round(num(x.sets, 1))),
        reps: str(x.reps, "-"),
        rest: str(x.rest),
        intensity: str(x.intensity),
        notes: str(x.notes),
        ...(muscles.length ? { muscles } : {}),
        ...(description ? { description } : {}),
      },
    ];
  });
}

export function checkWorkout(
  raw: unknown,
  ctx: {
    trainingDay: boolean;
    profile?: Profile;
    flags?: string[];
    recent?: { date: string; plan?: DayPlan; checkIn?: CheckIn }[];
    recovery?: "reduced" | "recovery";
    past?: LoadHistory;
    date?: string;
    history?: HistoryDay[];
  },
): Check<WorkoutPlan> {
  const o = obj(raw);
  const exercises = exerciseItems(o.exercises);
  const extras: ExtraSession[] = (Array.isArray(o.extraSessions) ? o.extraSessions : []).flatMap(
    (e) => {
      const x = obj(e);
      const items = exerciseItems(x.exercises);
      if (!items.length) return [];
      return [
        {
          title: str(x.title, "Extra session"),
          timing: str(x.timing),
          durationMinutes: Math.round(num(x.durationMinutes, 0)),
          exercises: items,
          notes: str(x.notes),
        },
      ];
    },
  );
  const allowed = sessionsPerDay(ctx.profile ?? {}).max - 1;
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
    extraSessions: extras.slice(0, allowed),
  };
  const problems: string[] = [];
  const empty = ctx.trainingDay && exercises.length === 0;
  let unsafe = empty;
  if (extras.length > allowed) {
    problems.push(
      allowed === 0
        ? `extraSessions has ${extras.length} sessions, but the profile allows only one session a day: fold what belongs in the main session into it, and say in cautions what was left out`
        : `extraSessions has ${extras.length} sessions; plan at most ${allowed} extra session${allowed === 1 ? "" : "s"} (${allowed + 1} a day in all)`,
    );
  }
  if (empty) problems.push("exercises is empty");
  if (!plan.rationale) problems.push("rationale is missing");
  if (ctx.profile) {
    const inspected = inspectWorkout(ctx.profile, plan, {
      trainingDay: ctx.trainingDay,
      flags: ctx.flags ?? [],
      recent: ctx.recent ?? [],
      recovery: ctx.recovery,
      past: ctx.past,
    });
    problems.push(...inspected.problems);
    plan.cautions.push(...inspected.cautions.filter((c) => !plan.cautions.includes(c)));
    unsafe ||= inspected.unsafe;
  }
  if (ctx.date && ctx.history) {
    problems.push(...checkWorkoutRotation(plan, ctx.history, ctx.date));
  }
  return { value: plan, problems, unsafe };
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
        recovery: ctx.recovery,
        past: ctx.past,
        date: ctx.date,
        history: ctx.history,
      });
      if (result.value) result.value.sessionType = ctx.trainingDay ? ctx.sessionType : "rest";
      return result;
    },
    progressOf("exercise agent", progress),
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
  /** Recent days' plans, check-ins and the meals the user logged instead of or beside the plan. */
  recent: { date: string; plan?: DayPlan; checkIn?: CheckIn; logs?: LoggedMeal[] }[];
  /** Budget, time and drinking limits. Defaults to the profile's, with no recent drinks. */
  limits?: MealLimits;
  /** Earlier days' main meals, oldest first, for the 3-day cooldown. */
  history?: HistoryDay[];
  /** The active trip, when planning in Travel mode. */
  trip?: Trip;
  /** The place the user is at that day, when the profile has more than one. */
  place?: PlanPlace;
}

export const CONSTRAINT_TEXT: Record<string, string> = {
  gluten_free:
    "gluten-free (no wheat, barley, rye, regular oats, regular soy sauce, regular pasta or bread)",
  dairy_free: "dairy-free",
  nut_free: "no tree nuts",
  peanut_free: "no peanuts",
  egg_free: "egg-free",
  soy_free: "soy-free",
  shellfish_free: "no shellfish",
  fish_free: "no fish",
  pork_free: "no pork",
  low_sodium:
    "low sodium (no cured or processed meat, canned soup, ramen, soy or fish sauce, miso, olives, pickles or salty cheese such as cheddar, feta or cottage cheese, unless it's a low-sodium version named as one)",
  low_fodmap:
    "low FODMAP (no garlic, onion, wheat, rye, barley, beans, milk, yogurt, or fruit such as apples and peaches; name swaps in full, such as gluten-free bread, spelt sourdough, lactose-free milk or garlic-infused oil)",
  halal:
    "halal (no pork or anything made from it, such as bacon, ham, lard, pepperoni or chorizo, unless it's made from another meat or labelled halal; no alcohol in drinks or cooking, wine and mirin included; no blood; only halal meat and gelatin)",
  kosher:
    "kosher (no pork, rabbit or shellfish, no fish without fins and scales such as catfish or eel, never meat or poultry with dairy in one meal)",
};

/**
 * The medical notes as the person wrote them, what kidney disease means for protein, and that keto
 * and some foods are off during pregnancy.
 */
export function medicalNotesFields(profile: Profile) {
  return {
    medicalNotes: profile.medicalNotes,
    ...(medicalFlags(profile).includes("kidney_disease")
      ? {
          kidneyDisease:
            "The user has kidney disease. The protein number here is a careful ceiling, not a goal: never add protein to reach it. When their clinician set a number, follow that instead.",
        }
      : {}),
    ...(profile.dietStyle !== plannedDietStyle(profile)
      ? {
          ketoOff:
            "The user chose keto, but keto is off during pregnancy. Plan ordinary meals that reach the carb target, even where their own preferences ask for keto or low carb.",
        }
      : {}),
    ...(medicalFlags(profile).includes("pregnancy")
      ? { pregnancyFoodSafety: PREGNANCY_FOOD_TEXT }
      : {}),
  };
}

export function dietPrompt(profile: Profile, ctx: DietContext): string {
  return JSON.stringify(dietPromptFields(profile, ctx), null, 2);
}

/** What the diet agent is told about the day, the user and their rules, before it is written out. */
export function dietPromptFields(profile: Profile, ctx: DietContext) {
  const limits = ctx.limits ?? mealLimits(profile);
  const foodPlace = ctx.place ? dietPlacePrompt(profile, ctx.place.id) : undefined;
  return {
    task:
      profile.mealsPerDay === COACH_DECIDES
        ? `Plan the meals and snacks for ${ctx.weekday} ${ctx.date}. The user left the number to you: you choose how many, from 2 to 6, to suit the targets and the day.`
        : `Plan ${profile.mealsPerDay} meals and snacks for ${ctx.weekday} ${ctx.date}.`,
    day: ctx.trainingDay ? `training day (${ctx.sessionType})` : "rest day",
    targets: {
      calories: ctx.targets.calories,
      proteinG: ctx.targets.proteinG,
      carbsG: ctx.targets.carbsG,
      fatG: ctx.targets.fatG,
    },
    hardRules: {
      dietStyle: plannedDietStyle(profile),
      constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
      allergies: profile.allergies,
      medicalConditions: profile.conditions,
      medications: profile.medications,
      ...medicalNotesFields(profile),
    },
    limits: {
      foodBudgetPerDay: limits.dailyBudget,
      foodBudget:
        limits.dailyBudget === null
          ? "no budget set"
          : {
              amount: profile.foodBudgetAmount,
              period: profile.foodBudgetPeriod,
              perDay: limits.budgetNote,
              notes: profile.foodBudgetNotes,
            },
      cookingMinutesPerDay: limits.cookingMinutes,
      eatingMinutesPerMeal: limits.eatingMinutes,
      drinking: {
        level: profile.drinkingLevel,
        drinksPerWeek: profile.drinksPerWeek,
        maxAlcoholicDrinksToday: limits.maxDrinks,
        rule: limits.drinkingNote,
        notes: profile.drinkingNotes,
      },
    },
    preferences: {
      favoriteMeals: profile.favoriteMeals,
      dislikes: profile.dislikes,
      notes: profile.dietNotes,
    },
    ...(ctx.trip ? { travel: dietTravelPrompt(ctx.trip, profile) } : {}),
    ...(foodPlace ? { foodPlace } : {}),
    goal: profile.goal,
    weightTrendKgPerWeek: ctx.weightKgPerWeek,
    mealCooldown: {
      days: MEAL_COOLDOWN_DAYS,
      rule: "Do not repeat any of these main meals (anything but a snack) today.",
      recentMainMeals: (ctx.history ?? []).map((d) => ({ date: d.date, meals: d.mainMeals })),
    },
    recentDays: ctx.recent.map(({ date, plan, checkIn, logs }) => ({
      date,
      planned: plan?.meals.meals.map((m) => m.title),
      adherence: checkIn?.mealAdherence,
      feedback: checkIn?.mealNotes,
      energy: checkIn?.energy,
      ...(logs?.length ? { ate: ateOn(date, plan, logs) } : {}),
    })),
  };
}

/** The meals a user logged on a day, and what the day added up to against its targets. */
function ateOn(date: string, plan: DayPlan | undefined, logs: LoggedMeal[]) {
  const { totals, planned } = dayIntake(date, plan ?? null, logs);
  // What each log was counted in place of: a second log for the same meal is an extra.
  const replaced = new Map(planned.filter((m) => m.replacedBy).map((m) => [m.replacedBy, m.title]));
  return {
    loggedMeals: logs.map((log) => ({
      title: log.title,
      insteadOf: replaced.get(log.id) ?? "nothing (an extra meal)",
      calories: log.calories,
      proteinG: log.proteinG,
      carbsG: log.carbsG,
      fatG: log.fatG,
    })),
    dayTotals: {
      calories: totals.calories,
      proteinG: totals.proteinG,
      carbsG: totals.carbsG,
      fatG: totals.fatG,
    },
    ...(plan
      ? {
          dayTargets: {
            calories: plan.meals.targets.calories,
            proteinG: plan.meals.targets.proteinG,
            carbsG: plan.meals.targets.carbsG,
            fatG: plan.meals.targets.fatG,
          },
        }
      : {}),
  };
}

/** "7:30", "7.30 pm" or "19:30" as "HH:MM", or the trimmed text when it isn't a time. */
export function normalizeTime(value: unknown): string {
  const text = str(value);
  const match =
    /^(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m?\.?$/i.exec(text) ??
    /^(\d{1,2})[:.](\d{2})$/.exec(text);
  if (!match) return text;
  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  const half = match[3]?.toLowerCase();
  if (half) {
    if (hours < 1 || hours > 12) return text;
    hours = (hours % 12) + (half === "p" ? 12 : 0);
  }
  if (hours > 23 || minutes > 59) return text;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** Recipe steps from a list, or from numbered steps in the instructions ("1. ... 2. ..."). */
export function recipeSteps(recipe: unknown, instructions: string): string[] {
  const unnumber = (step: string) => step.replace(/^\s*(?:step\s*)?\d+\s*[.):-]\s*/i, "").trim();
  const listed = strings(recipe).map(unnumber).filter(Boolean);
  if (listed.length) return listed;
  const parts = instructions.split(/(?:^|\s)(?:step\s*)?\d+[.)]\s+/i).map((p) => p.trim());
  const steps = parts.filter(Boolean);
  return steps.length >= 2 ? steps : [];
}

const cost = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number.parseFloat(v.replace(/[^\d.]/g, "")) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

/**
 * The number of meals against the profile: 2 to 6 when it is left to the coach, else exactly the
 * number the user chose. Travel days keep only the coach's range, since meal counts on the road
 * are not checked yet.
 */
export function checkMealCount(
  profile: Profile,
  meals: Meal[],
  options: { travel?: boolean } = {},
): string[] {
  const n = meals.length;
  if (profile.mealsPerDay === COACH_DECIDES || options.travel) {
    return profile.mealsPerDay === COACH_DECIDES && n > 6
      ? [`meals has ${n} entries; plan 2 to 6 meals and snacks`]
      : [];
  }
  return n === profile.mealsPerDay
    ? []
    : [`meals has ${n} entries; plan ${profile.mealsPerDay} meals and snacks`];
}

export function checkMealPlan(
  raw: unknown,
  profile: Profile,
  targets: Targets,
  limits: MealLimits = mealLimits(profile),
  cooldown?: { date: string; history: HistoryDay[] },
  options: { travel?: boolean; count?: number } = {},
): Check<Omit<MealPlan, "warnings">> {
  const o = obj(raw);
  const meals: Meal[] = (Array.isArray(o.meals) ? o.meals : []).flatMap((m) => {
    const x = obj(m);
    const title = str(x.title);
    if (!title) return [];
    const instructions = str(x.instructions);
    return [
      {
        slot: str(x.slot, "Meal"),
        title,
        suggestedTime: normalizeTime(x.suggestedTime ?? x.time ?? x.eatAt),
        ingredients: strings(x.ingredients),
        instructions,
        recipe: recipeSteps(x.recipe ?? x.steps, instructions),
        prepMinutes: Math.round(num(x.prepMinutes)),
        eatingMinutes: Math.round(num(x.eatingMinutes, limits.eatingMinutes ?? 0)),
        estimatedCost: cost(x.estimatedCost ?? x.cost),
        drink: str(x.drink ?? x.beverage),
        alcoholDrinks: Math.max(0, num(x.alcoholDrinks)),
        calories: Math.round(num(x.calories)),
        proteinG: Math.round(num(x.proteinG)),
        carbsG: Math.round(num(x.carbsG)),
        fatG: Math.round(num(x.fatG)),
      },
    ];
  });
  // In eating order; meals without a valid time keep their place after the timed ones.
  const at = (meal: Meal) => minutesOfDay(meal.suggestedTime) ?? Number.POSITIVE_INFINITY;
  meals.sort((a, b) => at(a) - at(b));
  const problems: string[] = [];
  if (options.count !== undefined) {
    // Replanning part of a day: exactly the meals asked for, however many the day has.
    if (meals.length !== options.count) {
      problems.push(`meals has ${meals.length} entries; plan exactly ${options.count}`);
    }
  } else {
    if (meals.length < 2) problems.push("meals needs at least two entries");
    problems.push(...checkMealCount(profile, meals, options));
  }
  problems.push(
    ...checkMeals(profile, meals).map((p) => `breaks the user's rules: ${p}. Replace it.`),
  );
  const groceryList = strings(o.groceryList);
  problems.push(
    ...checkGroceryList(profile, groceryList).map(
      (p) => `breaks the user's rules: ${p}. Take it off groceryList, or name the safe kind.`,
    ),
  );
  problems.push(...checkMealLimits(profile, meals, targets, limits));
  if (cooldown) problems.push(...checkMealCooldown(meals, cooldown.history, cooldown.date));
  return {
    value: {
      targets,
      meals,
      hydration: str(o.hydration),
      groceryList,
      rationale: str(o.rationale),
      guidance: mealGuidance(meals, limits),
    },
    problems,
    unsafe:
      !meals.length || breaksDietRule(profile, meals) || checkDrinks(meals, limits).length > 0,
    unsafeList: checkGroceryList({ ...profile, dislikes: "" }, groceryList).length > 0,
  };
}

export async function runDietAgent(
  app: Asker,
  profile: Profile,
  ctx: DietContext,
  progress: Progress = () => {},
): Promise<{ meals: MealPlan; model: string }> {
  const limits = ctx.limits ?? mealLimits(profile);
  const { value, model } = await askChecked(
    app,
    dietPrompt(profile, { ...ctx, limits }),
    { instructions: DIET_INSTRUCTIONS, task: "diet-plan" },
    (raw) =>
      checkMealPlan(
        raw,
        profile,
        ctx.targets,
        limits,
        { date: ctx.date, history: ctx.history ?? [] },
        { travel: Boolean(ctx.trip) },
      ),
    progressOf("diet agent", progress),
  );
  // Rule breaks and meal count, budget, time, drinking, timing or recipe misses the model didn't
  // fix stay visible on the plan. Macro misses are shown by the totals, so they aren't repeated.
  const issues = [
    ...checkMealCount(profile, value.meals, { travel: Boolean(ctx.trip) }),
    ...checkMealLimits(profile, value.meals, ctx.targets, limits),
    ...checkMealCooldown(value.meals, ctx.history ?? [], ctx.date),
  ].filter((p) => !/^meals (add up to \d+ kcal|have \d+ g )/.test(p));
  return { meals: { ...value, warnings: planWarnings(profile, value), issues }, model };
}
