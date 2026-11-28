import type { CheckIn, Profile, Split, SplitId } from "./types.ts";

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
};

/** Flags that call for a clinician's go-ahead before hard training. */
const NEEDS_CLEARANCE = new Set(["heart_condition", "pregnancy", "recent_surgery", "concussion"]);

/** Flags from the profile's conditions and medical free text, deduplicated and sorted. */
export function medicalFlags(profile: Profile): string[] {
  const flags = new Set<string>();
  for (const condition of profile.conditions) {
    flags.add(condition.endsWith("_diabetes") ? "diabetes" : condition);
  }
  const text = [profile.injuries, profile.medications, profile.medicalNotes].join("\n");
  for (const [pattern, flag] of TEXT_FLAGS) if (pattern.test(text)) flags.add(flag);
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
  const days = profile.trainingDays.length;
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

export function isTrainingDay(profile: Profile, iso: string): boolean {
  return profile.trainingDays.includes(parseDate(iso).getDay());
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

/** Recovery signals from recent check-ins that should lighten the next session. */
export function recoveryFlags(checkIns: CheckIn[], today: string): string[] {
  const recent = checkIns
    .filter((c) => c.date <= today)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 7);
  const flags: string[] = [];
  const last = recent[0];
  if (last?.pain?.trim()) flags.push(`reported_pain: ${last.pain.trim()}`);
  if (last && (last.soreness ?? 0) >= 3) flags.push("severe_soreness");
  const hard = recent.slice(0, 3).filter((c) => (c.rpe ?? 0) >= 9).length;
  if (hard >= 2) flags.push("deload: two or more of the last three sessions at RPE 9+");
  const sleep = recent.slice(0, 3).flatMap((c) => (c.sleepHours ? [c.sleepHours] : []));
  if (sleep.length >= 2 && sleep.reduce((a, b) => a + b, 0) / sleep.length < 6) {
    flags.push("low_sleep: under 6 hours on average lately");
  }
  const skipped = recent.filter((c) => c.workout === "skipped").length;
  if (skipped >= 3) flags.push("adherence: several skipped sessions, keep it short and doable");
  return flags;
}
