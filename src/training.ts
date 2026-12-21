import type {
  CheckIn,
  DayPlan,
  Equipment,
  ExtraSession,
  HistoryDay,
  Profile,
  Readiness,
  Split,
  SplitId,
  TrainingLocation,
  WorkoutPlan,
} from "./types.ts";
import { MAX_SESSIONS_PER_DAY } from "./types.ts";
import { activeTherapies } from "./profile.ts";

const SPLIT_TABLE: Record<SplitId, Omit<Split, "why">> = {
  full_body: { id: "full_body", label: "Full body", rotation: ["full_body_a", "full_body_b"] },
  upper_lower: { id: "upper_lower", label: "Upper / Lower", rotation: ["upper", "lower"] },
  ppl: { id: "ppl", label: "Push / Pull / Legs", rotation: ["push", "pull", "legs"] },
  ppl_upper_lower: {
    id: "ppl_upper_lower",
    label: "Push / Pull / Legs + Upper / Lower",
    rotation: ["push", "pull", "legs", "upper", "lower"],
  },
  ppl_x2: {
    id: "ppl_x2",
    label: "Push / Pull / Legs twice a week",
    rotation: ["push", "pull", "legs"],
  },
  full_body_conditioning: {
    id: "full_body_conditioning",
    label: "Full body strength + conditioning",
    rotation: ["full_body_a", "conditioning", "full_body_b", "conditioning"],
  },
};

export function splitById(id: SplitId, why: string): Split {
  return { ...SPLIT_TABLE[id], why };
}

/** Free-text words that mean a condition the coach should plan around. */
const TEXT_FLAGS: [RegExp, string][] = [
  [/\b(knee|acl|mcl|meniscus|patell)/i, "knee"],
  [/\b(shoulder|rotator|labrum|impingement)/i, "shoulder"],
  [/\b(back|spine|disc|hernia|sciatica|lumbar)/i, "lower_back"],
  [/\b(hip|labral)/i, "hip"],
  [/\b(wrist|elbow|tendinitis|tendonitis|epicondyl)/i, "elbow_wrist"],
  [/\b(ankle|achilles|plantar)/i, "ankle"],
  [/\b(surgery|post-?op|operation)/i, "recent_surgery"],
  [/\b(pregnan)/i, "pregnancy"],
  [/\b(hypertension|high blood pressure)/i, "hypertension"],
  [/\b(heart|cardiac|arrhythmi|angina)/i, "heart_condition"],
  [/\b(diabet)/i, "diabetes"],
  [/\b(osteopor|osteopen)/i, "osteoporosis"],
  [/\b(asthma)/i, "asthma"],
  [/\b(concussion)/i, "concussion"],
];

/** What each flag means for the session, sent to the exercise agent as hard rules. */
export const FLAG_RULES: Record<string, string> = {
  knee: "Protect the knee: no jumping or plyometrics, limit deep loaded knee flexion, prefer box squats, step-ups to a pain-free height, hamstring and glute work.",
  shoulder:
    "Protect the shoulder: no behind-the-neck pressing, no dips, limit overhead pressing to pain-free range, add rotator cuff and scapular work.",
  lower_back:
    "Protect the lower back: avoid heavy axial loading (back squats, conventional deadlifts) unless cleared; prefer supported rows, goblet squats, hip thrusts, and core anti-extension work.",
  hip: "Protect the hip: avoid deep end-range hip flexion under load, keep lunges short, include glute med work.",
  elbow_wrist:
    "Protect the elbow and wrist: neutral grips, avoid heavy skull crushers and straight-bar curls.",
  ankle: "Protect the ankle: no jumping, use machines or supported balance work.",
  recent_surgery:
    "Recent surgery: keep everything light and pain-free, avoid the operated area unless a clinician has prescribed rehab.",
  pregnancy:
    "Pregnancy: moderate intensity only (can hold a conversation), no lying flat on the back after the first trimester, no contact or fall risk, no breath holding.",
  hypertension:
    "High blood pressure: no maximal lifts or breath holding (Valsalva), keep RPE at 7 or below, longer rests, include aerobic work.",
  heart_condition:
    "Heart condition: moderate intensity only, RPE 6 or below, long warm-up and cool-down, stop on chest pain, dizziness or unusual breathlessness.",
  diabetes:
    "Diabetes: note glucose checks before and after training, have fast carbs on hand, avoid long fasted sessions.",
  osteoporosis:
    "Low bone density: no loaded spinal flexion or twisting (sit-ups, toe touches), favor balance and progressive weight-bearing work.",
  asthma:
    "Asthma: longer warm-up, avoid all-out sprints in cold or dry air, keep a reliever inhaler nearby.",
  concussion:
    "Concussion history: no contact, no exercises with fall or head-impact risk, stop on any symptom return.",
  arthritis:
    "Arthritis: low-impact choices, pain-free range of motion, prefer machines and higher reps.",
  ot_pt:
    "Active OT/PT: incorporate the user's prescribed OT/PT exercises/routines into the session and strictly obey all clinician restrictions.",
  needs_clearance:
    "Clinician-clearance hold: keep intensity at RPE 6 or below, avoid heavy axial loading, maximal lifts, and plyometrics until a clinician clears harder training.",
};

/** Flags that call for a clinician's go-ahead before hard training. */
const NEEDS_CLEARANCE = new Set(["heart_condition", "pregnancy", "recent_surgery", "concussion"]);

/** Flags from the profile's conditions and medical free text, deduplicated and sorted. */
export function medicalFlags(profile: Profile): string[] {
  const flags = new Set<string>();
  for (const condition of profile.conditions) {
    flags.add(condition.endsWith("_diabetes") ? "diabetes" : condition);
  }
  const therapies = activeTherapies(profile);
  const therapyText = therapies.flatMap((t) => [t.condition, t.clinicianRestrictions]);
  const text = [profile.injuries, profile.medications, profile.medicalNotes, ...therapyText].join(
    "\n",
  );
  for (const [pattern, flag] of TEXT_FLAGS) if (pattern.test(text)) flags.add(flag);
  if (therapies.length) flags.add("ot_pt");
  if (profile.age >= 65) flags.add("older_adult");
  return [...flags].sort();
}

export function needsClearance(profile: Profile, flags = medicalFlags(profile)): boolean {
  return !profile.doctorCleared && flags.some((flag) => NEEDS_CLEARANCE.has(flag));
}

/**
 * Picks the training split from days per week, experience, goal and medical flags. A split the
 * user chose wins, unless a flag that needs clearance limits them to full-body sessions.
 */
export function chooseSplit(profile: Profile, flags = medicalFlags(profile)): Split {
  const days = sessionsPerWeek(profile, flags);
  if (needsClearance(profile, flags)) {
    return splitById(
      "full_body",
      "Full-body sessions at moderate intensity until a clinician clears harder training.",
    );
  }
  if (profile.preferredSplit !== "auto") {
    return splitById(profile.preferredSplit, "The split you chose on your profile.");
  }
  if (profile.goal === "endurance") {
    return splitById(
      "full_body_conditioning",
      "Endurance goal: alternate full-body strength with conditioning days.",
    );
  }
  if (days <= 3 || flags.includes("older_adult") || flags.includes("osteoporosis")) {
    const why =
      days <= 3
        ? `${days} training days a week: full-body sessions hit each muscle 2-3 times a week.`
        : "Full-body sessions with balance work suit your age or bone density best.";
    if (days === 3 && profile.experience === "advanced" && profile.goal === "build_muscle") {
      return splitById(
        "ppl",
        "3 days, advanced, building muscle: one push, pull and legs day each week for more volume per session.",
      );
    }
    return splitById("full_body", why);
  }
  if (days === 4 || profile.experience === "beginner") {
    return splitById(
      "upper_lower",
      days === 4
        ? "4 training days: upper/lower trains each muscle twice a week with room to recover."
        : "Beginner on 5+ days: upper/lower keeps volume manageable; extra days are light.",
    );
  }
  if (days === 5) {
    return splitById(
      "ppl_upper_lower",
      "5 training days: push/pull/legs then upper/lower hits each muscle about twice a week.",
    );
  }
  return splitById("ppl_x2", "6 training days: push/pull/legs twice a week for high frequency.");
}

/** Local YYYY-MM-DD for a date. */
export function isoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

export function addDays(iso: string, days: number): string {
  const date = parseDate(iso);
  date.setDate(date.getDate() + days);
  return isoDate(date);
}

/** Sessions a week the coach plans by experience, when it picks the days and the split. */
const COACH_SESSIONS: Record<Profile["experience"], number> = {
  beginner: 3,
  intermediate: 4,
  advanced: 5,
};

/** Sessions a week each split is built for. */
const SPLIT_SESSIONS: Record<SplitId, number> = {
  full_body: 3,
  upper_lower: 4,
  ppl: 3,
  ppl_upper_lower: 5,
  ppl_x2: 6,
  full_body_conditioning: 4,
};

/**
 * Training sessions a week: the days picked on the profile, or, when the coach picks them, the
 * number the chosen split needs, else one from experience. A clearance hold, age 65+ or low bone
 * density keeps the coach to three.
 */
export function sessionsPerWeek(profile: Profile, flags = medicalFlags(profile)): number {
  if (profile.trainingDaysMode !== "coach") return profile.trainingDays.length;
  if (needsClearance(profile, flags)) return 3;
  if (profile.preferredSplit !== "auto") return SPLIT_SESSIONS[profile.preferredSplit];
  if (flags.includes("older_adult") || flags.includes("osteoporosis")) return 3;
  return COACH_SESSIONS[profile.experience];
}

export function isTrainingDay(profile: Profile, iso: string): boolean {
  return profile.trainingDays.includes(parseDate(iso).getDay());
}

/**
 * Days the user trained: a planned session they didn't report as skipped or rested (no check-in
 * counts as done, as in the rotation), and any day they reported a done or partial workout.
 */
export function trainedDates(plans: DayPlan[], checkIns: CheckIn[]): Set<string> {
  const reports = new Map(checkIns.map((checkIn) => [checkIn.date, checkIn.workout]));
  const days = new Set<string>();
  for (const plan of plans) {
    const status = reports.get(plan.date);
    if (!plan.workout.rest && status !== "skipped" && status !== "rest") days.add(plan.date);
  }
  for (const checkIn of checkIns) {
    if (checkIn.workout === "done" || checkIn.workout === "partial") days.add(checkIn.date);
  }
  return days;
}

/**
 * Whether the coach trains on `date`, from the days trained before it. It keeps any 7 days to
 * `perWeek` sessions, rests after 1 to 3 days in a row (more sessions a week allow longer runs),
 * and never rests more than two days running, so a skipped session moves to the next day.
 */
export function coachTrainsOn(perWeek: number, date: string, trained: Set<string>): boolean {
  const before = (n: number) => trained.has(addDays(date, -n));
  let inARow = 0;
  while (inARow < 7 && before(inARow + 1)) inARow++;
  const maxInARow = perWeek <= 3 ? 1 : perWeek === 4 ? 2 : perWeek === 5 ? 3 : 6;
  if (inARow >= maxInARow) return false;
  if (!before(1) && !before(2)) return true;
  let lastSix = 0;
  for (let n = 1; n <= 6; n++) if (before(n)) lastSix++;
  return lastSix < perWeek;
}

export interface RecentSession {
  date: string;
  sessionType: string;
  status: CheckIn["workout"];
}

/**
 * The next session type in the split's rotation: the one after the last planned session that
 * wasn't skipped. A session with no check-in counts as done. Skipped sessions don't advance
 * the rotation, so a missed leg day comes back.
 */
export function nextSessionType(split: Split, recent: RecentSession[]): string {
  const done = recent
    .filter((s) => s.status !== "skipped" && s.status !== "rest" && s.sessionType !== "rest")
    .sort((a, b) => a.date.localeCompare(b.date));
  const last = done.at(-1);
  const index = last ? split.rotation.indexOf(last.sessionType) : -1;
  return split.rotation[(index + 1) % split.rotation.length] ?? split.rotation[0] ?? "full_body_a";
}

const LOWER_BODY_ACTIVITY =
  /\b(soccer|football|basketball|run(?:ning|s)?|jogg?(?:ing)?|cycling|bik(?:e|ing)|hik(?:e|ing)|ski(?:ing)?|squats?|leg day)\b/i;
const UPPER_BODY_ACTIVITY =
  /\b(climb(?:ing)?|swim(?:ming)?|row(?:ing)?|paddl(?:e|ing)|upper body)\b/i;

/** Defers the next slot in the split when rest or overlapping sports take priority. */
export function recoverySessionReason(session: string, readiness: Readiness): string | null {
  if (readiness.status === "recovery") return "Readiness calls for a light recovery day.";
  if (readiness.status !== "reduced") return null;
  const upper = /^(upper|push|pull|full_body)/.test(session);
  const lower = /^(lower|legs|conditioning|full_body)/.test(session);
  const overlappingLoad = readiness.externalWorkouts.reduce(
    (sum, workout) =>
      (upper && UPPER_BODY_ACTIVITY.test(workout.type)) ||
      (lower && LOWER_BODY_ACTIVITY.test(workout.type))
        ? sum + workout.load
        : sum,
    0,
  );
  return overlappingLoad >= 50 ? "Recent external workouts loaded the same muscles." : null;
}

/** Recovery signals from recent check-ins that should lighten the next session. */
export function recoveryFlags(checkIns: CheckIn[], today: string): string[] {
  const recent = checkIns
    .filter((c) => c.date <= today)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 7);
  const flags: string[] = [];
  const last = recent.find(hasWorkoutFeedback);
  const pain = last ? reportedPain(last) : "";
  if (pain) flags.push(`reported_pain: ${pain}`);
  if (last && (last.soreness ?? 0) >= 3) flags.push("severe_soreness");
  const hard = recent
    .filter((c) => c.rpe !== undefined)
    .slice(0, 3)
    .filter((c) => (c.rpe ?? 0) >= 9).length;
  if (hard >= 2) flags.push("deload: two or more of the last three sessions at RPE 9+");
  const sleepFrom = addDays(today, -2);
  const sleep = recent.flatMap((c) =>
    c.date >= sleepFrom && c.sleepHours !== undefined ? [c.sleepHours] : [],
  );
  if (sleep.length >= 2 && sleep.reduce((a, b) => a + b, 0) / sleep.length < 6) {
    flags.push("low_sleep: under 6 hours on average lately");
  }
  const skipped = recent.filter((c) => c.workout === "skipped").length;
  if (skipped >= 3) flags.push("adherence: several skipped sessions, keep it short and doable");
  return flags;
}

function hasWorkoutFeedback(checkIn?: CheckIn): boolean {
  return Boolean(
    checkIn &&
    (checkIn.workout ||
      checkIn.pain?.trim() ||
      checkIn.soreness !== undefined ||
      checkIn.rpe !== undefined ||
      checkIn.extraSessions?.length),
  );
}

/**
 * The pain a check-in reports across the day's workouts: the main session's, then each extra
 * session's under its title. Empty when there was none.
 */
function reportedPain(checkIn: CheckIn): string {
  return [
    checkIn.pain?.trim(),
    ...(checkIn.extraSessions ?? []).map((s) =>
      s.pain?.trim() ? `${s.title}: ${s.pain.trim()}` : "",
    ),
  ]
    .filter(Boolean)
    .join("; ");
}

export type EquipmentCategory = "barbell" | "dumbbell" | "band" | "cable" | "machine";

export interface EquipmentContext {
  location: TrainingLocation;
  tier: Equipment;
  notes: string[];
  disallowed: Set<EquipmentCategory>;
}

const TIER_DISALLOWED: Record<Equipment, EquipmentCategory[]> = {
  bodyweight: ["barbell", "dumbbell", "band", "cable", "machine"],
  bands: ["barbell", "dumbbell", "cable", "machine"],
  dumbbells: ["barbell", "cable", "machine"],
  home_barbell: ["cable", "machine"],
  full_gym: [],
};

const EQUIPMENT_NOTES_ALLOW: [EquipmentCategory, RegExp][] = [
  ["barbell", /\b(barbells?|racks?|squat stands?|ez[- ]bars?|trap bars?)\b/i],
  ["dumbbell", /\b(dumbbells?|dbs?|kettlebells?|kbs?)\b/i],
  ["band", /\b(bands?|resistance bands?|mini[- ]bands?)\b/i],
  ["cable", /\b(cables?|pulleys?)\b/i],
  [
    "machine",
    /\b(machines?|leg press|lat pulldowns?|smith|rowing machines?|ergs?|treadmills?|bikes?)\b/i,
  ],
];

/**
 * Where the user trains: the place's gym or home, or, at a place with both, the one they'd rather
 * go to. With no preference ("either") a place with both stays both.
 */
export function trainingLocation(
  profile: Pick<Profile, "trainingLocation" | "trainingPreference">,
): TrainingLocation {
  const location = profile.trainingLocation ?? "gym";
  const preference = profile.trainingPreference ?? "either";
  return location === "both" && preference !== "either" ? preference : location;
}

/** Resolves available equipment for the user's training location and equipment tier. */
export function availableEquipment(profile: Profile): EquipmentContext {
  const location = trainingLocation(profile);
  const tier = profile.equipment;
  const rawNotes =
    location === "home"
      ? [profile.homeEquipment]
      : location === "gym"
        ? [profile.gymEquipment]
        : [profile.gymEquipment, profile.homeEquipment];
  const notes = rawNotes.map((n) => n?.trim()).filter((n): n is string => Boolean(n));
  const disallowed = new Set<EquipmentCategory>(TIER_DISALLOWED[tier]);
  if (location === "home" && tier === "full_gym") {
    disallowed.add("cable");
    disallowed.add("machine");
  }
  const noteText = notes.join(" ");
  if (noteText) {
    for (const [category, pattern] of EQUIPMENT_NOTES_ALLOW) {
      if (pattern.test(noteText)) disallowed.delete(category);
    }
  }
  return { location, tier, notes, disallowed };
}

/** The session length the coach picks when the user leaves workout time to it. */
export const COACH_SESSION_MINUTES: Record<Profile["experience"], number> = {
  beginner: 45,
  intermediate: 60,
  advanced: 75,
};

/**
 * How long today's session may run: the user's own limit, or the coach's pick for their
 * experience when they left it to the coach. `chosenBy` says which, for the prompt.
 */
export function sessionLength(profile: Pick<Profile, "sessionMinutes" | "experience">): {
  minutes: number;
  chosenBy: "user" | "coach";
} {
  return typeof profile.sessionMinutes === "number"
    ? { minutes: profile.sessionMinutes, chosenBy: "user" }
    : { minutes: COACH_SESSION_MINUTES[profile.experience] ?? 60, chosenBy: "coach" };
}

/**
 * How many sessions a day may hold, the main workout included: the user's own limit, or
 * MAX_SESSIONS_PER_DAY when they left it to the coach. `chosenBy` says which, for the prompt.
 */
export function sessionsPerDay(profile: Partial<Pick<Profile, "maxSessionsPerDay">>): {
  max: number;
  chosenBy: "user" | "coach";
} {
  return typeof profile.maxSessionsPerDay === "number"
    ? { max: profile.maxSessionsPerDay, chosenBy: "user" }
    : { max: MAX_SESSIONS_PER_DAY, chosenBy: "coach" };
}

/**
 * A key for each of a day's extra sessions, in order, that check-ins use to say which session
 * they report on. It comes from the title, so a rebuilt plan that keeps a session's title keeps
 * its key; a second session with the same title gets "-2", and so on. public/app.js has a copy.
 */
export function extraSessionKeys(sessions: Pick<ExtraSession, "title">[]): string[] {
  const used = new Set<string>();
  return sessions.map(({ title }) => {
    const base =
      String(title ?? "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .slice(0, 60)
        .replace(/^-+|-+$/g, "") || "session";
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
    used.add(key);
    return key;
  });
}

export interface RecentDay {
  date: string;
  plan?: DayPlan;
  checkIn?: CheckIn;
}

export interface RecentLoad {
  value: number;
  unit: "kg" | "lb";
  sets: number;
}

export interface WorkoutGuardrails {
  clearanceHold: boolean;
  deload: boolean;
  holdOrReduce: boolean;
  maxRpe: number;
  maxSetsPerExercise: number;
  maxTotalSets: number;
  recentLoads: Map<string, RecentLoad>;
  rules: string[];
}

function normalizeExerciseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseLoad(text: string): { value: number; unit: "kg" | "lb" } | null {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(kg|kgs|lb|lbs)\b/i);
  if (!match?.[1] || !match[2]) return null;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2].toLowerCase().startsWith("kg") ? "kg" : "lb";
  return { value, unit };
}

function parseRpe(text: string): number | null {
  if (/\b(1rm|max effort|to failure|all[- ]out)\b/i.test(text)) return 10;
  const match = text.match(
    /\brpe\s*[:@]?\s*(\d+(?:\.\d+)?)(?:\s*(?:[-–—]|to)\s*(\d+(?:\.\d+)?))?/i,
  );
  if (!match?.[1]) return null;
  const rpe = Math.max(Number(match[1]), Number(match[2] ?? match[1]));
  return Number.isFinite(rpe) ? rpe : null;
}

/** Computes progression bounds, deloads, and clinician-clearance holds from profile and history. */
export function workoutGuardrails(
  profile: Profile,
  flags: string[],
  recent: RecentDay[],
  recovery?: "reduced" | "recovery",
): WorkoutGuardrails {
  const clearanceHold = needsClearance(profile, flags) || flags.includes("needs_clearance");
  const deload = flags.some((f) => f.startsWith("deload"));
  const sorted = [...recent].sort((a, b) => b.date.localeCompare(a.date));
  const latestCheckIn = sorted.find((day) => hasWorkoutFeedback(day.checkIn))?.checkIn;
  const recentIssue = Boolean(
    latestCheckIn &&
    (latestCheckIn.workout === "skipped" ||
      latestCheckIn.workout === "partial" ||
      (latestCheckIn.rpe ?? 0) >= 9 ||
      (latestCheckIn.soreness ?? 0) >= 3 ||
      reportedPain(latestCheckIn)),
  );
  const holdOrReduce =
    recovery !== undefined ||
    clearanceHold ||
    deload ||
    recentIssue ||
    flags.some(
      (f) =>
        f.startsWith("reported_pain") ||
        f === "severe_soreness" ||
        f.startsWith("low_sleep") ||
        f.startsWith("adherence"),
    );

  const baseMaxRpe = clearanceHold ? 6 : deload ? 7 : holdOrReduce ? 8 : 9.5;
  const maxRpe =
    recovery === "recovery" ? 4 : recovery === "reduced" ? Math.min(6, baseMaxRpe) : baseMaxRpe;
  const maxSetsPerExercise =
    recovery === "recovery" ? 2 : recovery || clearanceHold || deload ? 3 : 6;
  const minutes = sessionLength(profile).minutes;
  const timeCapSets = Math.max(4, Math.floor(minutes / 2));
  const volumeCap =
    recovery === "recovery" ? 6 : recovery === "reduced" ? 10 : deload ? 12 : timeCapSets;
  const maxTotalSets = Math.min(timeCapSets, volumeCap);

  // The latest load of each exercise, from main sessions first. Extra sessions fill in only the
  // exercises no main session had, so a lighter evening variation doesn't cap the next workout.
  const recentLoads = new Map<string, RecentLoad>();
  const sessions = [
    ...sorted.map((day) => day.plan?.workout.exercises ?? []),
    ...sorted.flatMap((day) => (day.plan?.workout.extraSessions ?? []).map((s) => s.exercises)),
  ];
  for (const exercises of sessions) {
    for (const ex of exercises) {
      const key = normalizeExerciseName(ex.name);
      if (!key || recentLoads.has(key)) continue;
      const load = parseLoad(ex.intensity);
      if (load) {
        recentLoads.set(key, { value: load.value, unit: load.unit, sets: ex.sets });
      }
    }
  }

  const rules: string[] = [];
  if (clearanceHold) {
    rules.push(
      "Clinician-clearance hold active: keep RPE <= 6, max 3 sets/exercise, no high-impact or heavy axial lifts.",
    );
  }
  if (deload) {
    rules.push(
      "Deload active: reduce volume (max 3 sets/exercise, <= 12 total sets) and keep RPE <= 7.",
    );
  } else if (holdOrReduce && !recovery) {
    rules.push(
      "Hold or reduce progression due to recent pain, fatigue, or missed sessions (RPE <= 8, no load increases).",
    );
  } else if (!holdOrReduce) {
    rules.push(
      "Progression bound: increase load by at most 10% (or 5 kg / 10 lb) and sets by at most +2 over recent sessions.",
    );
  }
  if (recovery) {
    rules.push(
      `Readiness limit: RPE <= ${maxRpe}, max ${maxSetsPerExercise} sets/exercise, no load increases. ${
        recovery === "recovery"
          ? "Keep the session to easy recovery and prescribed OT/PT work."
          : "Use lighter loads and include an RPE in each working exercise's intensity."
      } Follow clinician restrictions in all cases.`,
    );
  }
  rules.push(`Time bound: fit within ${minutes} minutes (max ${maxTotalSets} total working sets).`);

  return {
    clearanceHold,
    deload,
    holdOrReduce,
    maxRpe,
    maxSetsPerExercise,
    maxTotalSets,
    recentLoads,
    rules,
  };
}

const STOP_WORDS = new Set([
  "with",
  "and",
  "for",
  "the",
  "per",
  "set",
  "sets",
  "rep",
  "reps",
  "hold",
  "holds",
  "time",
  "times",
  "min",
  "minute",
  "minutes",
  "sec",
  "second",
  "seconds",
  "daily",
  "week",
  "weeks",
  "each",
  "side",
  "both",
  "sides",
  "light",
  "gentle",
  "heavy",
  "deep",
  "high",
  "impact",
  "exercises",
  "exercise",
  "movements",
  "movement",
]);

/**
 * Reduces a lower-case word to the stem restrictions and exercise names are compared by, so
 * "running" and "run", "cycling" and "cycle", "presses" and "press" meet. After "-ing" comes off,
 * a doubled final consonant is undoubled ("runn" → "run") unless it is l, s, f or z, which English
 * doubles in the word itself ("press", "roll"). A final "e" comes off longer stems, because "-ing"
 * drops it ("cycle" → "cycl").
 */
export function restrictionStem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) {
    w = w.slice(0, -3);
    if (/([b-df-hj-np-tv-xz])\1$/.test(w) && !/(ll|ss|ff|zz)$/.test(w)) w = w.slice(0, -1);
  } else if (w.length > 3 && w.endsWith("s")) {
    w = w.slice(0, -1);
  }
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function keywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/\d/.test(w) && !STOP_WORDS.has(w))
    .map(restrictionStem)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

// A restriction about when to train, not which movement, can't be checked against exercise names.
const TIMING_RESTRICTION =
  /\b(time|period|hours?|minutes?|before|after|within|until|same day|schedule|separate)\b/i;

function matchesKeywords(haystack: string, targetWords: string[]): boolean {
  if (!targetWords.length) return false;
  const hayWords = new Set(keywords(haystack));
  // A stem also matches the start of a longer word ("press" in "presses"), but never the middle
  // of one, so "run" doesn't match "crunch" or "row" match "throw".
  const rawWords = haystack.toLowerCase().split(/[^a-z0-9]+/);
  const hits = targetWords.filter(
    (w) => hayWords.has(w) || rawWords.some((h) => h.startsWith(w)),
  ).length;
  return hits >= Math.min(2, targetWords.length);
}

const EXERCISE_EQUIPMENT_PATTERNS: [EquipmentCategory, RegExp][] = [
  ["barbell", /\b(barbells?|bb|ez[- ]bars?|trap bars?|hex bars?|smith machines?)\b/i],
  ["dumbbell", /\b(dumbbells?|dbs?|kettlebells?|kbs?)\b/i],
  ["band", /\b(resistance bands?|banded|mini[- ]bands?|band pulls?|band[- ]assisted)\b/i],
  ["cable", /\b(cables?|pulleys?|rope pushdowns?)\b/i],
  [
    "machine",
    /\b(machines?|leg press|leg extensions?|leg curls?|hack squats?|pec deck|lat pulldowns?|seated row machines?|chest press machines?|smith machines?|assisted pull[- ]ups?)\b/i,
  ],
];

const FLAG_FORBIDDEN_EXERCISES: [string, RegExp, string][] = [
  [
    "knee",
    /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|jump squats?|jumping lunges?)\b/i,
    "knee restriction (no jumping/plyometrics)",
  ],
  [
    "ankle",
    /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|jump squats?)\b/i,
    "ankle restriction (no jumping/plyometrics)",
  ],
  [
    "shoulder",
    /\b(behind[- ]the[- ]neck|dips?|upright rows?)\b/i,
    "shoulder restriction (no behind-the-neck press, dips, or upright rows)",
  ],
  [
    "osteoporosis",
    /\b(sit[- ]ups?|crunch(es)?|russian twists?|toe touch(es)?)\b/i,
    "osteoporosis restriction (no loaded spinal flexion/twisting)",
  ],
  [
    "elbow_wrist",
    /\b(skull[- ]?crushers?|straight[- ]bar curls?|preacher curls?)\b/i,
    "elbow/wrist restriction (use neutral grips, avoid skull crushers/straight-bar curls)",
  ],
];

/** Validates a generated workout against OT/PT and injury restrictions, equipment, time, and safety guardrails. */
export function checkWorkoutSafety(
  profile: Profile,
  plan: WorkoutPlan,
  ctx: {
    trainingDay: boolean;
    flags: string[];
    recent: RecentDay[];
    recovery?: "reduced" | "recovery";
  },
): string[] {
  const problems: string[] = [];
  const guardrails = workoutGuardrails(profile, ctx.flags, ctx.recent, ctx.recovery);
  const equip = availableEquipment(profile);
  // Extra sessions at other times of day follow the same rules as the main one.
  const extras = plan.extraSessions ?? [];
  const allExercises = [...plan.exercises, ...extras.flatMap((s) => s.exercises)];

  // 1. Time limits, per session
  const minutes = sessionLength(profile).minutes;
  if (plan.durationMinutes > minutes) {
    problems.push(
      `durationMinutes (${plan.durationMinutes} min) exceeds available workout time (${minutes} min)`,
    );
  }
  for (const extra of extras) {
    if (extra.durationMinutes > minutes) {
      problems.push(
        `"${extra.title}" session (${extra.durationMinutes} min) exceeds available workout time (${minutes} min)`,
      );
    }
  }
  const totalSets = plan.exercises.reduce((sum, e) => sum + e.sets, 0);
  if ((ctx.trainingDay || ctx.recovery) && totalSets > guardrails.maxTotalSets) {
    problems.push(
      `total working sets (${totalSets}) exceeds time/volume limit (${guardrails.maxTotalSets} sets for ${minutes} min)`,
    );
  }

  // 2. Equipment constraints
  for (const ex of allExercises) {
    const isBand = /\bband(ed)?\b/i.test(ex.name);
    for (const [category, pattern] of EXERCISE_EQUIPMENT_PATTERNS) {
      if (!equip.disallowed.has(category)) continue;
      if ((category === "cable" || category === "machine") && isBand) continue;
      if (pattern.test(ex.name)) {
        problems.push(
          `exercise "${ex.name}" requires ${category} which is unavailable for ${equip.location} (${equip.tier})`,
        );
      }
    }
  }

  // 3. Clinician & injury restrictions. Which therapy exercises are due today is left to the
  //    model, which reads each note whole: frequencies, optional sections and phases.
  const therapies = activeTherapies(profile);
  const restrictionSources = [...therapies.map((t) => t.clinicianRestrictions), profile.injuries]
    .filter(Boolean)
    .join("\n");
  const restrictionPhrases: string[] = [];
  const restrictRe = /\b(?:no|avoid|do not|don't|limit|skip|exclude)\s+([^,.;\n]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = restrictRe.exec(restrictionSources)) !== null) {
    const phrase = m[1]?.trim();
    if (phrase && !TIMING_RESTRICTION.test(phrase)) restrictionPhrases.push(phrase);
  }

  const movementNames = [...allExercises.map((e) => e.name), ...plan.warmup, ...plan.cooldown];
  for (const name of movementNames) {
    for (const phrase of restrictionPhrases) {
      const words = keywords(phrase);
      if (words.length && matchesKeywords(name, words)) {
        problems.push(`breaks clinician/injury restriction ("${phrase}"): "${name}"`);
      }
    }
    for (const [flag, pattern, reason] of FLAG_FORBIDDEN_EXERCISES) {
      if (ctx.flags.includes(flag) && pattern.test(name)) {
        problems.push(`breaks ${reason}: "${name}"`);
      }
    }
    if (
      ctx.flags.includes("lower_back") &&
      !profile.doctorCleared &&
      /\b(barbell back squat|back squat|conventional deadlift|barbell deadlift|good morning)\b/i.test(
        name,
      )
    ) {
      problems.push(`breaks lower_back restriction (heavy axial loading): "${name}"`);
    }
    if (
      guardrails.clearanceHold &&
      /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|sprints?|hiit|1rm|cleans?|snatch(es)?|barbell back squats?|conventional deadlifts?)\b/i.test(
        name,
      )
    ) {
      problems.push(`breaks clinician-clearance hold (high-impact/heavy lift): "${name}"`);
    }
  }

  // 4. Safety guardrails: progression bounds, deloads, clearance holds
  const main = new Set(plan.exercises);
  for (const ex of allExercises) {
    const rpe = parseRpe(ex.intensity);
    if (ctx.recovery === "reduced" && ctx.trainingDay && main.has(ex) && rpe === null) {
      problems.push(`"${ex.name}" needs an RPE to check the readiness limit`);
    }
    if (rpe !== null && rpe > guardrails.maxRpe) {
      const why = ctx.recovery
        ? `readiness limit (max RPE ${guardrails.maxRpe})`
        : guardrails.clearanceHold
          ? "clinician-clearance hold (max RPE 6)"
          : guardrails.deload
            ? "deload (max RPE 7)"
            : `safety guardrail (max RPE ${guardrails.maxRpe})`;
      problems.push(`"${ex.name}" intensity (${ex.intensity}) exceeds ${why}`);
    }
    if (ex.sets > guardrails.maxSetsPerExercise) {
      problems.push(
        `"${ex.name}" sets (${ex.sets}) exceeds limit (${guardrails.maxSetsPerExercise} sets)`,
      );
    }
    const prev = guardrails.recentLoads.get(normalizeExerciseName(ex.name));
    if (prev) {
      const load = parseLoad(ex.intensity);
      if (load && load.unit === prev.unit) {
        if (guardrails.holdOrReduce && load.value > prev.value) {
          problems.push(
            `"${ex.name}" load (${load.value} ${load.unit}) increases over recent (${prev.value} ${prev.unit}) during hold/deload`,
          );
        } else {
          const maxJump = Math.max(prev.unit === "kg" ? 5 : 10, prev.value * 0.1);
          if (load.value > prev.value + maxJump) {
            problems.push(
              `"${ex.name}" load (${load.value} ${load.unit}) exceeds progression bound from ${prev.value} ${prev.unit}`,
            );
          }
        }
      }
      if (guardrails.holdOrReduce && ex.sets > prev.sets) {
        problems.push(
          `"${ex.name}" sets (${ex.sets}) increases over recent (${prev.sets}) during hold/deload`,
        );
      } else if (ex.sets > prev.sets + 2) {
        problems.push(
          `"${ex.name}" sets (${ex.sets}) exceeds progression bound from ${prev.sets} sets`,
        );
      }
    }
  }

  return problems;
}

const exerciseKey = (names: string[]): string =>
  [
    ...new Set(
      names.map((n) =>
        n
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim(),
      ),
    ),
  ]
    .sort()
    .join("|");

/**
 * Problems when a training session is identical to the previous training session (the same
 * exercises, whatever the order), worded for the model to fix. `history` is oldest first;
 * rest days don't count, so the check looks at the latest earlier session before `date`.
 */
export function checkWorkoutRotation(
  plan: Pick<WorkoutPlan, "rest" | "exercises">,
  history: Pick<HistoryDay, "date" | "workout">[],
  date: string,
): string[] {
  if (plan.rest || !plan.exercises.length) return [];
  const previous = history.filter((d) => d.date < date && d.workout).at(-1);
  if (!previous?.workout) return [];
  const key = exerciseKey(plan.exercises.map((e) => e.name));
  if (key !== exerciseKey(previous.workout.exercises)) return [];
  return [
    `this session repeats the exercises of the previous session ("${previous.workout.title}", ${previous.date}); back-to-back sessions must not be identical. Change the exercises or variations.`,
  ];
}
