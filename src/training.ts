import type {
  CheckIn,
  DayPlan,
  Equipment,
  ExerciseItem,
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
import { SIGNS_OF, withoutDenials } from "./denials.ts";
import { nameGestationalDiabetes, withoutPastGestational } from "./gestational.ts";
import { withoutOthers } from "./others.ts";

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

/** Words that start like a disc problem but aren't one, such as discontinued and discomfort. */
const NOT_DISC = "harg|ern|iplin|lo[su]|o[lmnruv]|re[et]|repan|rimin|us";

/** The swimming stroke in two words. "Bad back stroke in 2020" may be two notes, so it still counts. */
const SWIMS_BACK_STROKE =
  " strokes?\\b((?<=(^|[.,;:!?(\\n]) ?back strokes?)(?= ?([.,;!)\\n]|$))|" +
  "(?<=\\b(sw[iau]m(s|ming)?|do(es|ing)?|practi[cs](e|es|ing)|loves?|likes?|enjoys?|learn(s|ing)?|(breast|butterfly|crawl|freestyle)( ?strokes?)?( and| or|,)?) ((the|some|my) )?back strokes?)|" +
  "(?= (laps?|drills?|technique|sets?|swim(s|ming)?|once|twice|days?)\\b))";

/** High blood pressure in either order: "high BP" or "BP runs high". */
const HIGH_BP =
  "(high|elevated|raised)[ -]?(bp\\b|blood[ -]pressure)|(bp|blood[ -]pressure)( is| runs)? (high|elevated|raised)\\b";

/**
 * Heart terms that don't start with "heart". A bare "cardio" is left out because it usually means
 * exercise.
 */
const HEART_TERMS =
  "cardiac|cardio(my|meg|log|vascular (disease|condition|problem|event))|(myo|peri|endo|tachy|brady)card|arrhythmi|angina|atrial|a[ -]?fib\\b|pacemaker|defibrillator|coronary|aort";

/** What says a kidney word isn't the person's: "no kidney disease", "no heart or kidney disease". */
const NO_KIDNEY =
  "\\b(no|denies|negative for|family) (?!(kidney|renal) function|kidneys? left)([\\w, ]{0,60}\\bor )?((known|prior|past|previous|current|chronic|significant|history of|evidence of|signs? of) )*";

/** Before "kidney": a pie, a stone, or a normal result that isn't "below normal". */
const NOT_KIDNEY_BEFORE =
  "steak and |stones? in ((my|the|a|one|both|left|right) )+|(?<!\\b(below|not|than|of) )\\b(normal|healthy) ";

/** After "kidney": a food, a stone or an infection, or a normal result. */
const NOT_KIDNEY_AFTER =
  "[ -]?(beans?|pie|pudding|stones?|calcul|colic|infection)|( (function|panel|labs?|tests?|profile|ultrasound))?( (is|are|was|were|came back|results?|looks?)|:)* (within )?(normal|fine|healthy|good|ok(ay)?)\\b";

/** Kidney disease in the person's or a clinician's words, or an eGFR under 60. */
const KIDNEY_TERMS = [
  `(?<!${NO_KIDNEY})\\b(ckd|esrd|eskd|(ad)?pkd|glomerul|ura?emi[ac]|nephr(?!o?lith|ologist))`,
  `(?<!${NO_KIDNEY}|${NOT_KIDNEY_BEFORE})\\b(kidneys?|renal)\\b(?!${NOT_KIDNEY_AFTER})`,
  "\\bnephrologist|\\b(ha?emo)?dialy[sz]",
  "\\begfr\\b( (is|was|of|at|about|around|now))*[ :=~]*(<[ =]*60\\b|<?[ =]*[1-5]?\\d\\b(?![.,]?\\d))",
].join("|");

/** A month's name in full or short, but not a place such as Novi. */
const MONTH =
  "(?:Jan(uary)?|Feb(ruary)?|Mar(ch)?|Apr(il)?|May|June?|July?|Aug(ust)?|Sept?(ember)?|Oct(ober)?|Nov(ember)?|Dec(ember)?)\\b";

/** When something happened, which makes "MI" after a place a heart attack: "in Novi, MI last year". */
const WHEN = "(?:last|this|in \\d|(?:19|20)\\d\\d\\b|\\d+ (?:day|week|month|year))";

/** What comes before "MI" when it means Michigan: "Detroit, MI", "in MI" or "in Novi, MI". */
const MICHIGAN = [
  "(?:Detroit|Ann Arbor|Grand Rapids|Lansing|Flint|Kalamazoo|Dearborn|Troy|Traverse City),? ",
  "(?<!result(?:s|ed|ing)? )[Ii]n ",
  "(?:[Mm]ov(?:ed?|ing)|[Tt]rip|[Tt]ravel(?:ed|ing)?) to ",
  `(?:[Ii]n|[Nn]ear) (?!${MONTH})[A-Z][a-z]+(?: (?!Hospital)[A-Z][a-z]+)?,? (?!MI ${WHEN})`,
];

/** A heart attack as "MI", in capitals because "mi" is also miles, and not Michigan. */
const HEART_ATTACK = new RegExp(
  `\\b(?:N?STEMI|${MICHIGAN.map((place) => `(?<!\\b${place})`).join("")}MI(?! \\d{5}\\b))\\b`,
);

/** Heart wordings beside HEART_TERMS. Stents outside the heart's vessels are left out. */
const HEART_EVENTS =
  "chest (pain|hurts)|pain in (my |the )?chest|chest (tightness|pressure|discomfort)[^.;\\n]{0,30}\\b(exert|exercis|effort|climb|stairs|walk|run)|" +
  "(?<!\\b(ureter(al|ic)|urinary|kidney|renal|biliary|bile duct|pancreatic|prostatic) )stent(s|ed|ing)?\\b(?! in (my |the )?(ureter|kidney|bile duct|pancreas|prostate))|" +
  "(an|acute|post)[ -]mi\\b|chf\\b";

const BABY = "(baby|babies|child|twins|triplets)\\b";

/** What "weeks along" can count besides a pregnancy, as in "8 weeks along in my program". */
const PROGRAM =
  "\\b(training|program|programme|plan|block|course|challenge|diet|prep|rehab|recovery|physio|therapy|treatment)\\b";

/** A pregnancy that isn't called one: "expecting a baby", "I'm expecting" or "20 weeks along". */
const EXPECTING =
  `expecting ((?!to )\\w+ ){0,3}${BABY}(?! (support|to (?!arrive|be born)))|expecting in ${MONTH}|i( a|['’]?)m expecting\\s*([.,;!)]|$)|` +
  `(?<!${PROGRAM}( is|'s|:)? )\\d+ (weeks?|wks?|months?) along\\b(?! (in|into|on|with|through) [^.,;\\n]{0,25}${PROGRAM})|` +
  "\\d+ (weeks?|wks?)( of)? gestation\\b|expectant m|trimester";

/** How much of a sentence can say that a denial isn't one: "when I'm not pregnant", "I hope I'm ...". */
const DOUBT_BEFORE =
  "\\b((if|when(ever)?|while|unless|until|whether|before|than|true|wish)\\b[^.,;\\n]{0,40}|" +
  "(as far as i know|afaik|sure|certain|think|hop(e|ing)|hopefully|doubt|probably|possibly|perhaps|maybe|might|may be|could|don['’]?t know|guess|assum(e|ing))\\b[^.;\\n]{0,40})";

/** The same after a denial: "not pregnant, but I might be", "my wife isn't pregnant, I am". */
const DOUBT_AFTER =
  "[^.;\\n]*\\b(maybe|perhaps|possibly|probably|unsure|sure|certain|i (think|hope|guess)|as far as i know|afaik|(might|may|could) be|until|till|now \\d|(period|cycle)[^.;\\n]* late|(late|missed) (period|cycle)|due (in|on)|with (twins|triplets|multiples)|i am( now)? ?([.,;!)\\n]|$))";

/** The end of a clause. A question mark or a colon is left out: "no pregnancy: yes". */
const CLAUSE_END = " ?([.,;!()\\n]|[-–—] |$)";
const RIGHT_NOW = "( (now|yet|currently|today|right now|at (the moment|present|this time|all)))?";
const OTHER_TEST = "\\b(positive|false|faint|repeat|re-?test)";
const NURSING = "(breast[ -]?feeding|nursing|lactating)";

/**
 * A pregnancy mention that is plainly a denial, such as "not pregnant", "pregnancy: no" or
 * "pregnancy test negative". Each needs the denial right beside the mention and the clause to end
 * there, so "no pregnancy complications", "not pregnant with twins" and anything unclear still
 * count as a pregnancy.
 */
const DENIED_PREGNANCY = new RegExp(
  [
    // "was not pregnant" says nothing about now.
    `(?<!${DOUBT_BEFORE}|\\b(was|were|been|not) )\\b(not|isn['’]?t|ain['’]?t|aren['’]?t) ((currently|presently|now|yet|actually|definitely|${NURSING} (or|and)) )?` +
      `(pregnant${RIGHT_NOW}(?=${CLAUSE_END}| (and|or|nor|but|so)\\b)|expecting (a|another) (baby|child)${RIGHT_NOW}(?=${CLAUSE_END}))`,
    `(?<!${DOUBT_BEFORE})\\bnever (been |was )?pregnant(?=${CLAUSE_END})`,
    // "No pregnancy, birth or delivery complications" is about how one went.
    `(?<!${DOUBT_BEFORE})\\b(no|(den(ies|ied|y)( being)?)) ((any|current|known|evidence of|chance of|possibility of) )*(\\w+ (\\w+ )?or )?` +
      `(pregnanc(y|ies)|(?<=\\bden[^.,;\\n]*)pregnant)${RIGHT_NOW}(?! ?[,(] ?(or )?(birth|labou?r|deliver|post))(?=${CLAUSE_END}| (or|and) (${NURSING}|diabetes|surger(y|ies)|allergies|medications?)${CLAUSE_END}| and no\\b)`,
    // An answer on a form. "First pregnancy: no" and "pregnancy no. 2" aren't one.
    `(?<=(^|[.,;!?(\\n]|\\n ?[-*•]) ?)(are you )?((any|current|currently) )?pregnan(t|cy)(( or | ?\\/ ?)${NURSING})?( ?[:=?]| [-–—]| \\(|) ?` +
      `(no(?!\\.? ?(#?\\d|of\\b))|none|n\\/a|not (currently|applicable|now)|negative)(?=${CLAUSE_END})`,
    // A positive or doubtful test anywhere in the notes keeps the flag.
    `(?<!${DOUBT_BEFORE}|${OTHER_TEST}[^]*)\\b(pregnancy tests?( results?)?( (is|was|were|are|came back)| ?:| \\()? ?neg(ative)?|neg(ative)? (pregnancy tests?|for pregnancy))` +
      `( (today|yesterday|this (morning|week)))?(?=${CLAUSE_END})(?![^]*${OTHER_TEST})`,
  ]
    .map((denial) => `(${denial})(?!${DOUBT_AFTER})`)
    .join("|"),
  "gi",
);

/** The text without its denied pregnancies, so any mention left is one to plan around. */
const withoutDeniedPregnancy = (text: string): string =>
  text.replace(/[^\S\n]+/g, " ").replace(DENIED_PREGNANCY, ";");

/** Birth in the last months. "Two years postpartum" and "gave birth in 2010" are left out. */
const POSTPARTUM =
  "(?<!\\byears? )post[ -]?(partum|natal)|gave birth[^.,;\\n]{0,20}\\b(days?|weeks?|months?) ago";

/** Words around "stroke" that make it a swimming, rowing, racket or engine stroke, or heat stroke. */
const NOT_STROKE_BEFORE =
  "heat|sun|breast|(?<!\\b(bad|sore|lower|upper|stiff|weak|injured) )back|(?<!left[ -]|right[ -])side|butterfly|freestyle|crawl|swim|swimming|rowing|paddle|golf|tennis|power";
const NOT_STROKE_AFTER =
  "rate|volume|technique|length|count|play|drill|mechanics|coach|engine|gained|per|a minute|in (rowing|swimming)|of (luck|genius)";
const STROKE =
  `(?<!\\b(${NOT_STROKE_BEFORE})[ -])(post)?strokes?\\b(?![ -](${NOT_STROKE_AFTER})\\b)|aneur[iy]s|cerebrovascular|` +
  "transient isch|brain bleed|(brain|cerebral|intracranial|subarachnoid) ha?emorrh";

/** Fits and losses of consciousness. "Faint" alone is left out: "a faint scar". */
const SEIZURE_OR_FAINTING =
  "seizures?\\b|epilep|convuls|faint(ed|ing|s)\\b|(feel(s|ing)?|felt) faint\\b(?![ -]hearted)|faint (when|if|after|during|easily|at the sight)\\b|" +
  "(pre-?)?syncop(e|al)\\b|vasovagal|pass(es|ed|ing)? out\\b(?! (of|flyers|leaflets))|black(s|ed|ing)? out\\b|" +
  "(loss of|los(t|es|ing)) consciousness";

/**
 * Free-text words that mean a condition the coach should plan around. Each matches the start of a
 * word and leaves out only known unrelated words, because a missed condition is worse than a false
 * flag.
 */
const TEXT_FLAGS: [RegExp, string][] = [
  [/\b(knee|acl|mcl(?![aeou])|meniscus|patell)/i, "knee"],
  [/\b(shoulder|rotator|labrum|impingement)/i, "shoulder"],
  [
    new RegExp(
      `\\b(back(?!ground|-?up\\b|-?strokes?\\b|${SWIMS_BACK_STROKE})|spin(e|al)|spondyl|scolio|dis[ck](?!${NOT_DISC})|hernia|sciatica|lumbar)`,
      "i",
    ),
    "lower_back",
  ],
  [/\b(hip(?!aa\b|pa\b)|labral)/i, "hip"],
  [/\b(wrist|elbow|tend[io]n(itis|osis|opath)|epicondyl)/i, "elbow_wrist"],
  [/\b(ankle|achilles|plantar)/i, "ankle"],
  [/\b(surgery|post-?op|operation(?!al))/i, "recent_surgery"],
  [/\b(c[ -]?sections?\b|ca?esar[ei]an)/i, "recent_surgery"],
  [/\b(pregnan)/i, "pregnancy"],
  [new RegExp(`\\b(${EXPECTING})`, "im"), "pregnancy"],
  [new RegExp(`\\b(${POSTPARTUM})`, "i"), "postpartum"],
  [new RegExp(`\\b(hypertensi|${HIGH_BP})`, "i"), "hypertension"],
  [
    new RegExp(
      `\\b((?<!\\bfaint of )heart(?!-?burn|break|broken|ed(ly|ness)?\\b|felt\\b|y\\b|ily\\b)|${HEART_TERMS})`,
      "i",
    ),
    "heart_condition",
  ],
  [HEART_ATTACK, "heart_condition"],
  [new RegExp(`\\b(${HEART_EVENTS})`, "i"), "heart_condition"],
  [new RegExp(`\\b(${STROKE})`, "i"), "stroke_or_aneurysm"],
  // Capitals only: Tia is a name.
  [/\b(TIAs?\b|CVA\b(?! tender))/, "stroke_or_aneurysm"],
  [new RegExp(`\\b(${SEIZURE_OR_FAINTING})`, "i"), "seizure_or_fainting"],
  [/\b((pre)?diabet|gdm\b)/i, "diabetes"],
  [new RegExp(KIDNEY_TERMS, "i"), "kidney_disease"],
  [/\b(osteopor|osteopen)/i, "osteoporosis"],
  [/\b(osteo)?arthrit/i, "arthritis"],
  [/\b(asthma)/i, "asthma"],
  [/\b(concussion|tbi\b|brain injur|head (injur|trauma))/i, "concussion"],
];

/** Conditions ticked on the profile whose flag has another name, shared with the free-text flags. */
const CONDITION_FLAGS: Record<string, string> = {
  type1_diabetes: "diabetes",
  type2_diabetes: "diabetes",
  lower_back_pain: "lower_back",
};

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
    "Pregnancy: moderate intensity only (can hold a conversation, RPE 6 or below), no lying flat on the back after the first trimester, no contact or fall risk, no breath holding.",
  postpartum:
    "Postpartum: start light and pain-free, rebuild the core and pelvic floor first, no jumping, heavy axial loading or breath holding until a clinician clears it, stop on bleeding, pain, leaking or pelvic heaviness.",
  hypertension:
    "High blood pressure: no maximal lifts or breath holding (Valsalva), keep RPE at 7 or below, longer rests, include aerobic work.",
  heart_condition:
    "Heart condition: moderate intensity only, RPE 6 or below, long warm-up and cool-down, stop on chest pain, dizziness or unusual breathlessness.",
  stroke_or_aneurysm:
    "Stroke or aneurysm history: no maximal lifts or breath holding (Valsalva), long warm-up and cool-down, supported positions if balance or one side is weak, stop on sudden headache, weakness, numbness, or vision or speech changes.",
  seizure_or_fainting:
    "Seizures or fainting: no exercise where a sudden blackout would cause injury (climbing, swimming alone, treadmill sprints, unspotted weights over the head or face), avoid overheating and rapid position changes, stop on any warning sign.",
  diabetes:
    "Diabetes: note glucose checks before and after training, have fast carbs on hand, avoid long fasted sessions.",
  kidney_disease:
    "Kidney disease: follow any effort or fluid limit in the medical notes, progress gradually, and never suggest more protein, creatine or other supplements.",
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
    "Clinician-clearance hold: keep intensity at RPE 6 or below, avoid heavy axial loading, maximal lifts, and plyometrics (jumps, hops, bounds, skipping) until a clinician clears harder training.",
};

/** The highest RPE each condition allows, cleared or not. Keep in step with FLAG_RULES. */
const FLAG_MAX_RPE: Record<string, number> = {
  hypertension: 7,
  heart_condition: 6,
  pregnancy: 6,
};

/** The lowest RPE cap among the flags' conditions; Infinity when none has one. */
const conditionMaxRpe = (flags: string[]): number =>
  Math.min(...flags.map((flag) => FLAG_MAX_RPE[flag] ?? Infinity));

/** Flags that call for a clinician's go-ahead before hard training. */
const NEEDS_CLEARANCE = new Set([
  "heart_condition",
  "pregnancy",
  "postpartum",
  "recent_surgery",
  "concussion",
  "stroke_or_aneurysm",
  "seizure_or_fainting",
]);

/** Everything the person wrote about their health, a field to a line. Gestational diabetes reads "GDM". */
function medicalText(profile: Profile): string {
  const therapyText = activeTherapies(profile).flatMap((t) => [
    t.condition,
    t.clinicianRestrictions,
  ]);
  const fields = [profile.injuries, profile.medications, profile.medicalNotes, ...therapyText];
  return nameGestationalDiabetes(fields.join("\n"));
}

/**
 * Flags a blood relative's condition still sets, because a family history can matter for training.
 * Fainting and seizures are here since some inherited heart trouble shows that way.
 */
const RUNS_IN_FAMILIES = new Set([
  "heart_condition",
  "hypertension",
  "stroke_or_aneurysm",
  "seizure_or_fainting",
  "diabetes",
  "kidney_disease",
  "osteoporosis",
]);

/** Notes as written, and without what they deny. */
const reading = (written: string) => ({
  written,
  pregnancy: withoutDeniedPregnancy(withoutPastGestational(written)),
  undenied: withoutDenials(written),
});

/** Flags from the profile's conditions and medical free text, deduplicated and sorted. */
export function medicalFlags(profile: Profile): string[] {
  const flags = new Set<string>();
  for (const condition of profile.conditions) {
    flags.add(CONDITION_FLAGS[condition] ?? condition);
  }
  const therapies = activeTherapies(profile);
  const text = medicalText(profile);
  const all = reading(text);
  const ownText = withoutOthers(text);
  const own = ownText === text ? all : reading(ownText);
  const ownAndFamily = ownText === text ? all : reading(withoutOthers(text, true));
  for (const [pattern, flag] of TEXT_FLAGS) {
    // Treatment for it, or a due date, may be theirs whoever the notes say has it.
    const signs = SIGNS_OF[flag]?.test(text) ?? false;
    const maybeTheirs = signs || (flag === "pregnancy" && profile.pregnancyDueDate);
    const notes = maybeTheirs ? all : RUNS_IN_FAMILIES.has(flag) ? ownAndFamily : own;
    // The notes must have it both as written and without their denials, so that taking a denial out
    // can only drop a flag.
    if (!pattern.test(flag === "pregnancy" ? notes.pregnancy : notes.written)) continue;
    if (signs || pattern.test(notes.undenied)) flags.add(flag);
  }
  // Only someone who is pregnant has gestational diabetes. This reads its own denials.
  const gestational = profile.pregnancyDueDate ? all : own;
  if (/\bGDM\b/.test(gestational.pregnancy)) flags.add("pregnancy");
  if (therapies.length) flags.add("ot_pt");
  if (profile.age >= 65) flags.add("older_adult");
  return [...flags].sort();
}

export function needsClearance(profile: Profile, flags = medicalFlags(profile)): boolean {
  return !profile.doctorCleared && flags.some((flag) => NEEDS_CLEARANCE.has(flag));
}

/** Diabetes by name or as "T2D", "T1DM", "DM2" or "GDM". */
const DIABETES = /\b(?:diabet\w*|gdm\b|t[12]dm?\b|dm ?[12]\b)/gi;

const DIABETES_TYPE =
  "(?:(?:(?:type[ -]?(?:[12]|one|two|ii?)|t[12]|gestational)\\b[ -]*)(?:(?:or|and|/) *)?)*";
const RELATIVE =
  "(?:mother|father|mom|mum|dad|parent|(?:step|half)?-?(?:brother|sister)|sibling|grand\\w+|wife|husband|spouse|partner|son|daughter|child|uncle|aunt|cousin|friend|relative)s?";

/** Before "diabetes" when it isn't the person's own: prediabetes, a risk or a relative's. */
const NOT_THEIR_DIABETES = new RegExp(
  "\\b(?:" +
    [
      "(?:pre|borderline|non)[ -]?",
      "(?:risk (?:of|for)|prevent|avoid|screen(?:ed|ing)? for) (?:(?:getting|developing) )?",
      "family (?:(?:medical|health) )?(?:history|hx)(?: of|:)? (?:(?:(?!i |my |have )[\\w-]+ ){1,6}(?:or|and) )?",
      `${RELATIVE}(?: (?:and|or) (?:my )?${RELATIVE})?(?:['’]s)? (?:(?:is|has|had|have|was|were|are|both|all|a) )*`,
    ].join("|") +
    `)${DIABETES_TYPE}$`,
  "i",
);

/** Before "diabetes" when it is ruled out: "no history of", "not", "no heart disease or". */
const NO_DIABETES = new RegExp(
  "\\b(?:no|not|without|never|denies|denied|negative for|(?:do|does|did|is|was|am|are|has|have)n['’]?t) " +
    "(?:[\\w,/ -]{0,60}\\b(?:or|nor) )?" +
    "(?:(?:an?|any|known|prior|past|previous|current|chronic|have|had|has|been|diagnosed with|(?:history|evidence|signs?) of) )*" +
    `${DIABETES_TYPE}$`,
  "i",
);
/** "No asthma, diabetes or heart disease", where what follows shows that the list goes on. */
const IN_NO_LIST = /\bno (?:(?!(?:have|has|with|but|take|on|i) )[\w-]+,? ){1,8}$/i;

/** After "diabetes" when it isn't the person's own, or is another illness of the same name. */
const NOT_THEIR_DIABETES_AFTER = new RegExp(
  `^(?: insipidus|[ -]friendly|(?: ${DIABETES_TYPE})?(?: ?[:(–-] ?| )(?:no|none|negative|denie[sd]|(?:in )?(?:my )?(?:family(?: history)?|${RELATIVE}))[ )]*(?:[.,;\\n]|$)|(?: runs)? (?:in|on) (?:the|my|our) (?:family|${RELATIVE})\\b)`,
  "i",
);
/** "No diabetic neuropathy" and "no diabetes medication" are said of people who have diabetes. */
const DIABETES_CARE = /^ (?:complic|retino|neuro|nephro|keto|foot|feet|eye|ulcer|med)/i;

/**
 * Whether the person has diabetes themselves. The "diabetes" flag is wider: it also covers
 * prediabetes and any other mention, which only add a rule or a note.
 */
function hasDiabetes(profile: Profile): boolean {
  if (profile.conditions.some((c) => CONDITION_FLAGS[c] === "diabetes")) return true;
  const text = medicalText(profile);
  return [...text.matchAll(DIABETES)].some((mention) => {
    const before = text.slice(Math.max(0, mention.index - 120), mention.index);
    const after = text.slice(mention.index + mention[0].length).slice(0, 60);
    if (NOT_THEIR_DIABETES.test(before) || NOT_THEIR_DIABETES_AFTER.test(after)) return false;
    if (DIABETES_CARE.test(after)) return true;
    return !NO_DIABETES.test(before) && !(IN_NO_LIST.test(before) && /^,? or\b/i.test(after));
  });
}

/**
 * Whether diabetes keeps the person off vigorous training until a clinician clears it. Unlike
 * needsClearance it limits effort only: ACSM's screening guidance asks for clearance before
 * vigorous exercise, so the split, sets and lifts stay as they are.
 */
export function needsClearanceForVigorous(profile: Profile): boolean {
  return !profile.doctorCleared && hasDiabetes(profile);
}

/**
 * The top of moderate effort. ACSM counts 60% of heart-rate reserve and up as vigorous, and on a
 * 0-10 effort scale the CDC puts moderate at 5 or 6 and vigorous from 7.
 */
const MODERATE_MAX_RPE = 6;

/** Work that is vigorous whatever RPE it is given. */
const VIGOROUS =
  /(?<!\b(?:no|not|without|avoid) )\b(?:sprint(?:s|ing)?|hiit|high[- ]intensity|tabata|vigorous|vo2[- ]?max|1rm|max(?:imal)?[- ]effort|all[- ]out)\b/i;
/** Conditioning that may be easy or hard, so only its RPE tells. */
const CONDITIONING = /\b(?:intervals?|conditioning|circuits?|metcon|amrap|emom)\b/i;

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
      days === 1
        ? "1 training day a week: a full-body session hits each muscle once a week."
        : days <= 3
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
 * the rotation, so a missed leg day comes back. A type the rotation holds twice, such as
 * conditioning, is placed by the different session done before it; when that one isn't known, it
 * counts as the first of the two.
 */
export function nextSessionType(split: Split, recent: RecentSession[]): string {
  const done = recent
    .filter((s) => s.status !== "skipped" && s.status !== "rest" && s.sessionType !== "rest")
    .sort((a, b) => a.date.localeCompare(b.date));
  const last = done.at(-1);
  const before = done.findLast((s) => s.sessionType !== last?.sessionType);
  const { rotation } = split;
  const placed = rotation.findIndex(
    (type, i) => type === last?.sessionType && rotation.at(i - 1) === before?.sessionType,
  );
  const index = placed >= 0 ? placed : rotation.indexOf(last?.sessionType ?? "");
  return rotation[(index + 1) % rotation.length] ?? "full_body_a";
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

/**
 * How far back sessions count toward a deload or the adherence flag. Ten days hold the last three
 * sessions of someone who trains twice a week; longer ago, the time off has been rest enough.
 */
const RECENT_SESSION_DAYS = 10;

/** The effort (RPE) from which a session counts as hard. */
const HARD_RPE = 9;

/** Whether the day's main session was trained. A day saved with only an effort was. */
const trainedMain = ({ workout, rpe }: CheckIn): boolean =>
  workout === "done" || workout === "partial" || (!workout && rpe !== undefined);

/** How many of the day's extra sessions were trained at RPE 9 or above. */
const hardExtras = ({ extraSessions = [] }: CheckIn): number =>
  extraSessions.filter((s) => s.status !== "skipped" && (s.rpe ?? 0) >= HARD_RPE).length;

/**
 * Whether two or more of the last three sessions in newest-first check-ins were hard. Easier extra
 * sessions are left out, so a nightly stretch never hides the hard sessions before it.
 */
function needsDeload(newestFirst: CheckIn[]): boolean {
  const lastThree = newestFirst
    .flatMap((c) => [
      ...Array.from({ length: hardExtras(c) }, () => true),
      ...(trainedMain(c) ? [(c.rpe ?? 0) >= HARD_RPE] : []),
    ])
    .slice(0, 3);
  return lastThree.filter(Boolean).length >= 2;
}

/** The skipped main sessions in newest-first check-ins since the third-last one trained. */
function recentSkips(newestFirst: CheckIn[]): number {
  const thirdLast = newestFirst.filter(trainedMain)[2];
  const since = thirdLast ? newestFirst.slice(0, newestFirst.indexOf(thirdLast)) : newestFirst;
  return since.filter((c) => c.workout === "skipped").length;
}

/** Recovery signals from recent check-ins that should lighten the next session. */
export function recoveryFlags(checkIns: CheckIn[], today: string): string[] {
  const newestFirst = checkIns
    .filter((c) => c.date <= today)
    .sort((a, b) => b.date.localeCompare(a.date));
  const recent = newestFirst.slice(0, 7);
  const sessionsFrom = addDays(today, -RECENT_SESSION_DAYS);
  const flags: string[] = [];
  const open = sinceLastSession(recent);
  // Oldest first, so a later "easing off" reads as an update to the pain before it.
  const pain = [...new Set(open.map(reportedPain).filter(Boolean).reverse())].join("; ");
  if (pain) flags.push(`reported_pain: ${pain}`);
  if (latestSoreness(open) >= 3) flags.push("severe_soreness");
  if (needsDeload(newestFirst.filter((c) => c.date >= sessionsFrom))) {
    flags.push("deload: two or more of the last three sessions at RPE 9+");
  }
  const sleepFrom = addDays(today, -2);
  const sleep = recent.flatMap((c) =>
    c.date >= sleepFrom && c.sleepHours !== undefined ? [c.sleepHours] : [],
  );
  if (sleep.length >= 2 && sleep.reduce((a, b) => a + b, 0) / sleep.length < 6) {
    flags.push("low_sleep: under 6 hours on average lately");
  }
  const skipped = recentSkips(recent.filter((c) => c.date >= sessionsFrom));
  if (skipped >= 3) flags.push("adherence: several skipped sessions, keep it short and doable");
  return flags;
}

/**
 * The check-ins that still count for the next session, from newest-first ones: the last main session
 * the user trained and every day since. Only training again shows that pain or a missed session is
 * behind them, so a rest day, a skipped session or an easy extra session never hides what came
 * before it.
 */
function sinceLastSession(newestFirst: CheckIn[]): CheckIn[] {
  const last = newestFirst.findIndex(trainedMain);
  return last < 0 ? newestFirst : newestFirst.slice(0, last + 1);
}

/** The latest soreness answer in newest-first check-ins, 0 when there is none. */
function latestSoreness(newestFirst: CheckIn[]): number {
  return newestFirst.find((c) => c.soreness !== undefined)?.soreness ?? 0;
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

/** Everything but bodyweight, for a home where only the listed equipment counts. */
const ALL_EQUIPMENT = TIER_DISALLOWED.bodyweight;

const EQUIPMENT_NOTES_ALLOW: [EquipmentCategory, RegExp][] = [
  [
    "barbell",
    /\b(barbells?|racks?|squat stands?|power cages?|olympic bars?|ez[- ]bars?|trap bars?|hex bars?)\b/i,
  ],
  ["dumbbell", /\b(dumbbells?|dbs?|hand weights?|kettlebells?|kbs?)\b/i],
  ["band", /\b(bands?|resistance bands?|mini[- ]bands?)\b/i],
  ["cable", /\b(cables?|pulleys?|functional trainers?)\b/i],
  [
    "machine",
    /\b(machines?|leg press|leg extensions?|leg curls?|hack squats?|pec deck|lat pulldowns?|smith|rowing machines?|ergs?|treadmills?|bikes?)\b/i,
  ],
];

/**
 * Resolves available equipment for the user's training location and equipment tier. A full gym at
 * home is only what the home equipment list names, so an empty list means bodyweight work.
 */
export function availableEquipment(profile: Profile): EquipmentContext {
  const location = profile.trainingLocation ?? "gym";
  const tier = profile.equipment;
  const rawNotes =
    location === "home"
      ? [profile.homeEquipment]
      : location === "gym"
        ? [profile.gymEquipment]
        : [profile.gymEquipment, profile.homeEquipment];
  const notes = rawNotes.map((n) => n?.trim()).filter((n): n is string => Boolean(n));
  const disallowed = new Set<EquipmentCategory>(
    location === "home" && tier === "full_gym" ? ALL_EQUIPMENT : TIER_DISALLOWED[tier],
  );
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

/** Every day before `date`, however old, to find the last load of each exercise. */
export interface LoadHistory {
  date: string;
  days: RecentDay[];
}

type LoadUnit = "kg" | "lb";

interface Load {
  value: number;
  unit: LoadUnit;
}

export interface RecentLoad extends Load {
  /** The sets done with this load. `recentSets` has the latest number, with a load or without. */
  sets: number;
}

/**
 * What a rest day may hold, whatever the reason for the rest. Effort is what keeps lifting out: the
 * sets leave room for a therapy program written as 3 sets of each exercise. They aren't cut to the
 * session length, because easy sets are short and durationMinutes is checked by itself.
 */
const REST_DAY = { maxRpe: 4, maxSetsPerExercise: 3, maxTotalSets: 18 };

/**
 * The heaviest weight an exercise may use without an RPE to show that it is easy, on a rest day or
 * in an extra session on a reduced day.
 */
const REST_DAY_LIGHT_LOAD = { kg: 5, lb: 10 };

export interface WorkoutGuardrails {
  restDay: boolean;
  clearanceHold: boolean;
  /** Diabetes no clinician has cleared: no vigorous training, everything else as usual. */
  vigorousHold: boolean;
  /** A condition or a clearance hold limits RPE, so each working exercise must show its effort. */
  medicalCap: boolean;
  deload: boolean;
  holdOrReduce: boolean;
  /** Two weeks or more without training: no load goes above the last one done. */
  timeOff: boolean;
  maxRpe: number;
  maxSetsPerExercise: number;
  maxTotalSets: number;
  recentLoads: Map<string, RecentLoad>;
  /** The sets of each exercise the last time it was done, whether or not it had a load. */
  recentSets: Map<string, number>;
  /** Every load of an exercise in the history window, from sessions like the one that set its last. */
  windowLoads: Map<string, Load[]>;
  rules: string[];
}

/** The singular of an English word, so "rows" and "row", "raises" and "raise" meet. */
function singular(word: string): string {
  if (/^fl(?:ye|ie)s?$/.test(word)) return "fly";
  if (/^[a-z]{2,}ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/^[a-z]+(?:ch|sh|ss|x)es$/.test(word)) return word.slice(0, -2);
  return /^[a-z]+[^\Ws]s$/.test(word) ? word.slice(0, -1) : word;
}

/** Other spellings of the same words, after the words are singular. */
const SPELLINGS: [RegExp, string][] = [
  [/\bdbs?\b|\bdumb bell\b/g, "dumbbell"],
  [/\bkbs?\b|\bkettle bell\b/g, "kettlebell"],
  [/\bbb\b|\bbar bell\b/g, "barbell"],
  [/\brdl\b/g, "romanian deadlift"],
  [/\bohp\b/g, "overhead press"],
  [/\b(push|pull|chin|sit|step) up\b/g, "$1up"],
  [/\b(push|pull) down\b/g, "$1down"],
  [/\b(bent|pull) over\b/g, "$1over"],
  [/\bdead lift\b/g, "deadlift"],
  [/\bkick back\b/g, "kickback"],
  [/\bskull crusher\b/g, "skullcrusher"],
  [/\bbody weight\b/g, "bodyweight"],
  [/\b(?:one|single|1) (arm|leg)(?:ed|ged)?\b/g, "single $1"],
  [/\b(?:resistance band|banded)\b/g, "band"],
];

/** Words about equipment, angle, position or grip, which people put before or after the lift. */
const QUALIFIERS =
  /(?<!\S)(?:barbell|dumbbell|kettlebell|(?:ez|trap|hex) bar|cable|smith|machine|band|bodyweight|incline|decline|seated|standing|lying|single (?:arm|leg)|(?:close|wide|narrow|medium|neutral|reverse|mixed|overhand|underhand|supinated|pronated|hammer|snatch) grip)(?!\S)/g;

/**
 * The key that one exercise has under small changes of its name: case, accents, plurals, hyphens
 * and word order, as in "Barbell bench press" and "Bench press (barbell)". Every word that could
 * make it another lift stays, so an incline, dumbbell or close-grip press keeps its own key.
 */
function normalizeExerciseName(name: string): string {
  const plain = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\ufe0e\ufe0f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’](?=s\b)|(?<=s)['’]/g, "");
  // What stands in brackets, or after a comma or a dash, describes the lift: "Press, incline".
  const inBrackets: string[] = [];
  const outside = plain.replace(/\(([^()]*)\)/g, (_, inside: string) => {
    inBrackets.push(inside);
    return " ";
  });
  const [lift = "", ...described] = outside.split(/,\s|\s[-–—]\s/);
  const words = [...inBrackets, ...described, lift]
    .join(" ")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    // A flat bench is the usual one, so naming it changes nothing.
    .filter((word) => word && !/^(?:with|using|the|flat)$/.test(word))
    .map(singular)
    .join(" ");
  const spelled = SPELLINGS.reduce((text, [from, to]) => text.replace(from, to), words);
  const qualifiers = [...new Set(spelled.match(QUALIFIERS))].sort();
  const rest = spelled.replace(QUALIFIERS, " ").split(" ").filter(Boolean);
  return [...qualifiers, ...rest].join(" ") || plain.trim();
}

const LB_PER_KG = 2.20462;

/** The steps people round a converted weight to: whole numbers, and the plates and dumbbells there are. */
const LOAD_STEPS = { kg: [0.5, 1, 2.5], lb: [1, 2.5, 5] };

/**
 * The most a load may read as in another unit and still be the same load: converted, then rounded
 * to a weight someone would write or could pick up. So 60 kg (132.3 lb) may read as 132.5 lb, but
 * not as 135 lb.
 */
function loadInUnit(value: number, from: LoadUnit, to: LoadUnit): number {
  if (from === to) return value;
  const exact = to === "lb" ? value * LB_PER_KG : value / LB_PER_KG;
  // The 0.05 is for a conversion written with one or two decimals.
  return Math.max(exact + 0.05, ...LOAD_STEPS[to].map((step) => Math.round(exact / step) * step));
}

/** A weight as people write it: "60", "102.5", "102,5" or "1,300". */
const WEIGHT = String.raw`\d+(?:[.,]\d+)*`;
const WEIGHTS = new RegExp(
  // Alternatives share the unit after the last: "100-60 kg", "100/80 kg", "100, 80, 60 kg".
  String.raw`(?<![\d.,])(${WEIGHT}(?:(?:-|–|—|\s*/\s*|\s+to\s+|,\s+)${WEIGHT})*)\s*(kgs?|kilos?|kilograms?|lbs?|pounds?)\b`,
  "gi",
);

/**
 * The numbers in a list of weights. A comma before three digits marks thousands, else a decimal.
 * Two parts with a comma between are more likely reps or an RPE and a load: "8-12, 10 kg".
 */
function weightNumbers(list: string, afterTimes: boolean): number[] {
  const parts = list.split(/,\s+/);
  const weights = parts.length === 2 ? (parts[1] ?? "") : list;
  return (weights.match(new RegExp(WEIGHT, "g")) ?? []).flatMap((text) => {
    if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(text)) {
      // In "5x5,100 kg" the comma ends the reps.
      return Number(afterTimes ? text.slice(text.indexOf(",") + 1) : text.replaceAll(",", ""));
    }
    if (/^\d+,\d+$/.test(text)) return Number(text.replace(",", "."));
    return text.split(",").map((part) => Number.parseFloat(part));
  });
}

/** Words between a change and its amount: "add another 5 kg", "increase the load by 5 kg". */
const BY = String.raw`(?:\s+(?:by|another|an?|the|extra|additional|load|weight|bar|about|around|it))*?`;
const ADDED_BEFORE = new RegExp(
  String.raw`(?:\b(?:add(?:s|ing)?|plus|increas(?:e|es|ing)|rais(?:e|es|ing)|go(?:ing)?\s+up)${BY})\s*$`,
  "i",
);
const REMOVED_BEFORE = new RegExp(
  String.raw`(?:\b(?:drop(?:s|ping)?|reduc(?:e|es|ing)|decreas(?:e|es|ing)|minus|remov(?:e|es|ing))${BY}|\blower\s+by)\s*$`,
  "i",
);
const ADDED_AFTER = /^\s*(?:more|heavier|extra|increases?|jumps?)\b/i;
const REMOVED_AFTER = /^\s*(?:less|lighter)\b/i;

/**
 * The heaviest load the text names, with any "add 2.5 kg" on top. When the text gives only what to
 * add, that goes on `base` (the last load), and without one there is no load to read.
 */
function parseLoad(text: string, base?: Load): Load | null {
  const loads: Load[] = [];
  const plus: Load[] = [];
  const added: Load[] = [];
  let last: { load: Load; end: number } | undefined;
  for (const match of text.matchAll(WEIGHTS)) {
    const before = text.slice(Math.max(0, match.index - 80), match.index);
    const end = match.index + match[0].length;
    const after = text.slice(end);
    const unit: LoadUnit = match[2]?.toLowerCase().startsWith("k") ? "kg" : "lb";
    let value = Math.max(...weightNumbers(match[1] ?? "", /[x×]\s*$/i.test(before)));
    if (!Number.isFinite(value) || value <= 0) continue;
    // "60 kg (132 lb)" is one load in two units.
    const restated =
      last &&
      last.load.unit !== unit &&
      /^\s*[(/=≈~]\s*$/.test(text.slice(last.end, match.index)) &&
      value <= loadInUnit(last.load.value, last.load.unit, unit);
    if (restated) continue;
    // "70% of 100 kg" is 70 kg, and "1RM: 100 kg" isn't today's load, unlike "70% 1RM = 70 kg".
    const percent = /(\d+(?:[.,]\d+)?)\s*%\s*of\s+(?:(?:a|the|my|your)\s+)?$/i.exec(before)?.[1];
    if (percent) value = (value * Number(percent.replace(",", "."))) / 100;
    else if (
      /(?<!%\s*(?:of\s+)?(?:[a-z]+\.?\s+){0,3})\b1\s?RM\s*(?:is|of|=|:|≈|~)?\s*$/i.test(before)
    )
      continue;
    const load = { value, unit };
    last = { load, end };
    if (REMOVED_BEFORE.test(before) || REMOVED_AFTER.test(after)) continue;
    if (/\+\s*$/.test(before)) plus.push(load);
    else if (!ADDED_BEFORE.test(before) && !ADDED_AFTER.test(after)) loads.push(load);
    // What to add another day isn't part of today's load.
    else if (!/^[^.;]*?\bnext\s+(?:time|week|session|workout)\b/i.test(after)) added.push(load);
  }
  // Without a load to add to, "+10 kg" is the weight itself, as in "bodyweight + 10 kg".
  if (!loads.length) loads.push(...plus.splice(0));
  if (!loads.length && /\b(?:body\s?-?weight|bw)\b/i.test(text)) loads.push(...added.splice(0));
  const extra = heaviest([...added, ...plus]);
  const load = heaviest(loads) ?? (extra && base);
  if (!load) return null;
  const value = load.value + (extra ? inUnit(extra, load.unit) : 0);
  return { value: Math.round(value * 100) / 100, unit: load.unit };
}

const inUnit = ({ value, unit }: Load, to: LoadUnit): number =>
  unit === to ? value : to === "lb" ? value * LB_PER_KG : value / LB_PER_KG;

/**
 * One step up where weights come in set sizes: a pair of small plates or the next dumbbell. Under
 * twice that weight, a step is half the load, but never less than the closest sizes light
 * dumbbells come in.
 */
const SIZE_STEP = { kg: { usual: 2.5, least: 1 }, lb: { usual: 5, least: 2.5 } };

/** The most a load may be, in `unit`, after `prev`: 10% more, or one size up if that is more. */
function progressionLimit(prev: Load, unit: LoadUnit): number {
  const last = inUnit(prev, unit);
  const { usual, least } = SIZE_STEP[unit];
  const oneSizeUp = last + Math.max(least, Math.min(usual, last / 2));
  const limit = Math.max(loadInUnit(prev.value * 1.1, prev.unit, unit), oneSizeUp);
  return Math.round(limit * 100) / 100;
}

/**
 * The load that caps `unit` during a hold: `prev`, or one of `windowLoads` that `prev` only
 * restates in the other unit. Without the second, rounding up at each change of unit would add
 * weight: 2 kg, 5 lb, 2.5 kg and so on.
 */
function holdBaseline(prev: Load, unit: LoadUnit, windowLoads: Load[]): Load {
  if (unit === prev.unit) return prev;
  const restated = windowLoads.filter(
    (load) =>
      load.unit === unit &&
      load.value <= loadInUnit(prev.value, prev.unit, unit) &&
      prev.value <= loadInUnit(load.value, unit, prev.unit),
  );
  return restated.sort((a, b) => a.value - b.value)[0] ?? prev;
}

const heaviest = (loads: Load[]): Load | undefined =>
  [...loads].sort((a, b) => inUnit(b, "kg") - inUnit(a, "kg"))[0];

// A comma counts as a decimal before a single digit, as in "RPE 7,5".
const EFFORT = String.raw`\d+(?:\.\d+|,\d(?!\d))?`;
const EFFORT_RANGE = String.raw`(${EFFORT})(?:\s*(?:[-–—]|to)\s*(${EFFORT}))?`;

/**
 * Every number an effort scale is given, such as "RPE 7-8", "7-8 RPE" or "8/10 RPE". A number after
 * the scale's name wins over one before it, so "3x10 RPE 7" reads as 7.
 */
function effortNumbers(text: string, scale: string): number[] {
  const after = new RegExp(String.raw`\b(?:${scale})\s*[:@]?\s*${EFFORT_RANGE}`, "gi");
  const before = new RegExp(
    String.raw`(?<![\d.,])${EFFORT_RANGE}(?:\s*/\s*10|\+)?\s*(?:${scale})\b(?!\s*[:@]?\s*\d)`,
    "gi",
  );
  return [...text.matchAll(after), ...text.matchAll(before)]
    .flatMap((match) => [match[1], match[2]])
    .filter((number) => number !== undefined)
    .map((number) => Number(number.replace(",", ".")));
}

const ONE_RM = String.raw`(?:1\s?rm|(?:1|one)[- ]rep[- ]max)`;
/** All that a set can take. "Not to failure" and "without going to failure" say the opposite. */
const MAXIMAL =
  /(?<!\b(?:not|no|never|without|avoid|avoiding|don['’]t|prior|short)\s+(?:(?:an?|at|any|all the way|go|going|taken|taking|train|training|push|pushing|work|working|sets?|close)\s+){0,4})\b(?:(?:to|until|till) failure|max(?:imum|imal)?[- ]effort|all[- ]out|100\s?% effort)\b/i;
const ONE_RM_WORK = new RegExp(
  String.raw`(?<!\b(?:not|no|never|avoid)\s+(?:an?\s+)?)\b${ONE_RM}\b`,
  "i",
);
/** A share of a one-rep max, which is a load and not an attempt, unless it is all of it. */
const ONE_RM_SHARE = new RegExp(
  String.raw`(?<![\d.,])\d{1,2}(?:[.,]\d+)?\s*%\s*(?:of\s+)?(?:(?:your|the|current|estimated|est\.?)\s+)*${ONE_RM}\b(?!\s*(?:attempt|test))`,
  "gi",
);

/** The hardest effort the text gives as an RPE. Reps in reserve (RIR) count as 10 minus the number. */
function parseRpe(text: string): number | null {
  if (MAXIMAL.test(text) || ONE_RM_WORK.test(text.replace(ONE_RM_SHARE, ""))) return 10;
  const efforts = [
    ...effortNumbers(text, "rpe"),
    ...effortNumbers(text, String.raw`rir|reps?\s+in\s+reserve`).map((rir) => 10 - rir),
  ];
  if (efforts.length) return Math.max(...efforts);
  // How hard "70% 1RM" is depends on the reps, so without an RPE it counts as the most it can be.
  return ONE_RM_WORK.test(text) ? 10 : null;
}

/** Effort words that need an RPE to tell how hard is meant. */
const HARD =
  /(?<!\b(?:not|no|nothing|never|without|avoid) (?:too |very )?)\b(?:hard|heavy|challenging|tough|difficult|intense|strenuous|vigorous|near[- ]?max\w*|max\w*|amrap|sprints?|hiit)\b/i;
const EASY =
  /(?<!\b(?:not|isn['’]t|never) (?:too |very )?)\b(?:easy|light|gentle|comfortable|relaxed|conversational|moderate)(?:ly)?\b/i;
/** Movements that aren't work against a load, such as a stretch, so they need no effort given. */
const NOT_WORKING =
  /\b(?:stretch(?:es|ing)?|mobility|range of motion|breath(?:s|ing|work)?|foam roll(?:s|ing|er)?|meditation|relaxation)\b/i;

/** Whether an exercise gives no RPE and nothing else that shows it stays under a medical limit. */
function effortUnknown({ name, intensity }: Pick<ExerciseItem, "name" | "intensity">): boolean {
  if (parseRpe(intensity) !== null) return false;
  return HARD.test(intensity) || !(EASY.test(intensity) || NOT_WORKING.test(name));
}

/** The days without training after which loads don't go up. */
const TIME_OFF_DAYS = 14;

/** Whether the main session wasn't done. "Rest" is the usual answer to a planned rest day. */
const missedMain = ({ workout }: DayPlan, checkIn?: CheckIn): boolean =>
  checkIn?.workout === "skipped" || (checkIn?.workout === "rest" && !workout.rest);

/** Whether a day's main session was trained. A planned one with no answer counts as done. */
function trainedDay({ plan, checkIn }: RecentDay): boolean {
  if (!plan) return checkIn !== undefined && trainedMain(checkIn);
  return !plan.workout.rest && !missedMain(plan, checkIn);
}

/** Whether the last session trained before the history's date was two weeks ago or more. */
function hadTimeOff({ date, days }: LoadHistory): boolean {
  const trained = days.filter((day) => day.date < date && trainedDay(day)).map((day) => day.date);
  const last = trained.sort().at(-1);
  return last !== undefined && last <= addDays(date, -TIME_OFF_DAYS);
}

/** Whether a plan was kept light: a rest day, a deload, or a day readiness reduced. */
const isLightDay = ({
  workout,
  flags = [],
}: Pick<DayPlan, "workout"> & Partial<Pick<DayPlan, "flags">>): boolean =>
  workout.rest || flags.some((f) => f.startsWith("deload") || f.startsWith("readiness"));

/** The most sets of each exercise in the first of `days` that has it. */
function lastSets(days: ExerciseItem[][]): Map<string, number> {
  const last = new Map<string, number>();
  for (const exercises of days) {
    const sets = new Map<string, number>();
    for (const ex of exercises) {
      const key = normalizeExerciseName(ex.name);
      if (key) sets.set(key, Math.max(ex.sets, sets.get(key) ?? 0));
    }
    for (const [key, most] of sets) if (!last.has(key)) last.set(key, most);
  }
  return last;
}

/**
 * The load and sets of each exercise that the next ones are measured from: the latest from a
 * session that wasn't reported skipped. A session with no answer counts as done, as in the rotation. Loads from
 * light days count only for exercises no normal day had, so a deload never lowers the usual load.
 * Main sessions come before extra ones, so a lighter evening variation doesn't cap the next
 * workout, and days in `recent` come before `older` ones. Sets take the higher of the two, so an
 * exercise in both can be repeated as it was.
 */
function lastDone(
  recent: RecentDay[],
  older: RecentDay[],
): Pick<WorkoutGuardrails, "recentLoads" | "recentSets" | "windowLoads"> {
  const sessionsOf = (days: RecentDay[], light: boolean) => {
    const planned = [...days]
      .sort((a, b) => b.date.localeCompare(a.date))
      .flatMap(({ plan, checkIn }) =>
        plan && isLightDay(plan) === light ? [{ plan, checkIn }] : [],
      );
    const main = planned
      .filter(({ plan, checkIn }) => !missedMain(plan, checkIn))
      .map(({ plan }) => plan.workout.exercises);
    const extra = planned.flatMap(({ plan, checkIn }) => {
      const extraSessions = plan.workout.extraSessions ?? [];
      const keys = extraSessionKeys(extraSessions);
      const skipped = new Set(
        checkIn?.extraSessions?.filter((s) => s.status === "skipped").map((s) => s.key),
      );
      return [
        extraSessions.filter((_, i) => !skipped.has(keys[i] ?? "")).flatMap((s) => s.exercises),
      ];
    });
    return { main, extra };
  };
  const recentLoads = new Map<string, RecentLoad>();
  const recentSets = new Map<string, number>();
  const windowLoads = new Map<string, Load[]>();
  const fromLight = new Map<string, boolean>();
  for (const light of [false, true]) {
    for (const days of [recent, older]) {
      const { main, extra } = sessionsOf(days, light);
      const sets = [lastSets(main), lastSets(extra)];
      for (const key of sets.flatMap((last) => [...last.keys()])) {
        if (recentSets.has(key)) continue;
        recentSets.set(key, Math.max(...sets.map((last) => last.get(key) ?? 0)));
      }
      for (const ex of [...main, ...extra].flat()) {
        const key = normalizeExerciseName(ex.name);
        if (!key) continue;
        const load = parseLoad(ex.intensity);
        if (!load) continue;
        if (!recentLoads.has(key)) {
          recentLoads.set(key, { ...load, sets: ex.sets });
          fromLight.set(key, light);
        }
        if (days === recent && fromLight.get(key) === light) {
          const loads = windowLoads.get(key);
          if (loads) loads.push(load);
          else windowLoads.set(key, [load]);
        }
      }
    }
  }
  return { recentLoads, recentSets, windowLoads };
}

/**
 * Computes progression bounds, deloads, clinician-clearance holds and rest-day limits from profile
 * and history. A recovery day is always a rest day. `past` adds the days before the history window,
 * for the last loads and time off.
 */
export function workoutGuardrails(
  profile: Profile,
  flags: string[],
  recent: RecentDay[],
  recovery?: "reduced" | "recovery",
  trainingDay = true,
  past?: LoadHistory,
): WorkoutGuardrails {
  const restDay = !trainingDay || recovery === "recovery";
  const clearanceHold = needsClearance(profile, flags) || flags.includes("needs_clearance");
  const vigorousHold = needsClearanceForVigorous(profile);
  const deload = flags.some((f) => f.startsWith("deload"));
  const sorted = [...recent].sort((a, b) => b.date.localeCompare(a.date));
  const open = sinceLastSession(sorted.flatMap((day) => day.checkIn ?? []));
  const recentIssue =
    latestSoreness(open) >= 3 ||
    open.some(
      (c) =>
        c.workout === "skipped" ||
        c.workout === "partial" ||
        (c.rpe ?? 0) >= HARD_RPE ||
        hardExtras(c) > 0 ||
        reportedPain(c) !== "",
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
  const dayMaxRpe = restDay ? REST_DAY.maxRpe : recovery ? 6 : Infinity;
  const maxRpe = Math.min(
    baseMaxRpe,
    dayMaxRpe,
    conditionMaxRpe(flags),
    vigorousHold ? MODERATE_MAX_RPE : Infinity,
  );
  const medicalCap = clearanceHold || conditionMaxRpe(flags) < Infinity;
  const maxSetsPerExercise = restDay
    ? REST_DAY.maxSetsPerExercise
    : recovery || clearanceHold || deload
      ? 3
      : 6;
  const minutes = sessionLength(profile).minutes;
  const timeCapSets = Math.max(4, Math.floor(minutes / 2));
  const volumeCap = recovery ? 10 : deload ? 12 : timeCapSets;
  const maxTotalSets = restDay ? REST_DAY.maxTotalSets : Math.min(timeCapSets, volumeCap);

  const inRecent = new Set(recent.map((day) => day.date));
  const older = past?.days.filter((day) => day.date < past.date && !inRecent.has(day.date)) ?? [];
  const done = lastDone(recent, older);
  const timeOff = past !== undefined && hadTimeOff(past);

  const rules: string[] = [];
  if (clearanceHold) {
    rules.push(
      `Clinician-clearance hold active: keep RPE <= ${maxRpe}, max ${maxSetsPerExercise} sets/exercise, no high-impact or heavy axial lifts.`,
    );
  }
  if (vigorousHold) {
    rules.push(
      `Diabetes not yet cleared for vigorous exercise: keep RPE <= ${maxRpe}, with no sprints, HIIT, max-effort or other vigorous work, until a clinician clears it. Low and moderate training is fine. Always give intervals, circuits and conditioning an RPE in their intensity.`,
    );
  }
  if (medicalCap) {
    rules.push(
      `Medical effort limit: give every working exercise, in extra sessions too, an RPE of ${maxRpe} or below in its intensity, beside any load. A load, "bodyweight", "AMRAP" or "hard" alone isn't enough.`,
    );
  }
  if (deload) {
    rules.push(
      `Deload active: reduce volume (max ${maxSetsPerExercise} sets/exercise, <= ${maxTotalSets} total sets in the main session) and keep RPE <= ${maxRpe}, in extra sessions too.`,
    );
  } else if (holdOrReduce && !recovery) {
    rules.push(
      `Hold or reduce progression due to recent pain, fatigue, or missed sessions (RPE <= ${maxRpe}, no load increases, no added sets).`,
    );
  } else if (!holdOrReduce && timeOff) {
    rules.push(
      "Two weeks or more without training: no load above the last one done, and at most +2 sets.",
    );
  } else if (!holdOrReduce) {
    rules.push(
      "Progression bound: increase load by at most 10%, or by one size (2.5 kg / 5 lb) where 10% is less than that, and sets by at most +2 over recent sessions. For a load under 5 kg / 10 lb, one size is half the load or 1 kg / 2.5 lb, whichever is more.",
    );
  }
  if (restDay) {
    const { kg, lb } = REST_DAY_LIGHT_LOAD;
    rules.push(
      `Rest day: no lifting, only easy recovery and prescribed OT/PT work. RPE <= ${maxRpe}, max ${maxSetsPerExercise} sets/exercise${recovery ? ", no load increases, no added sets" : ""}. Include an RPE in the intensity of any exercise using more than ${kg} kg (${lb} lb). Follow clinician restrictions in all cases.`,
    );
  } else if (recovery) {
    const { kg, lb } = REST_DAY_LIGHT_LOAD;
    rules.push(
      `Readiness limit: RPE <= ${maxRpe}, max ${maxSetsPerExercise} sets/exercise, no load increases, no added sets. Use lighter loads and include an RPE in each working exercise's intensity, and in an extra session's for any lift or weight over ${kg} kg (${lb} lb). Follow clinician restrictions in all cases.`,
    );
  }
  rules.push(`Time bound: fit within ${minutes} minutes (max ${maxTotalSets} total working sets).`);

  return {
    restDay,
    clearanceHold,
    vigorousHold,
    medicalCap,
    deload,
    holdOrReduce,
    timeOff,
    maxRpe,
    maxSetsPerExercise,
    maxTotalSets,
    ...done,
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
  } else if (w.length > 3 && /[^s]s$/.test(w)) {
    w = w.slice(0, -1);
  }
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function keywords(text: string): string[] {
  // "Push-up", "push ups" and "pushups" all become "push ups", or they wouldn't meet.
  return text
    .toLowerCase()
    .replace(/([a-z]{3})[- ]?ups?\b/g, "$1 ups")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/\d/.test(w) && !STOP_WORDS.has(w))
    .map(restrictionStem)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

// A restriction about when to train, not which movement, can't be checked against exercise names.
const TIMING_RESTRICTION =
  /\b(time|period|hours?|minutes?|before|after|within|until|same day|schedule|separate)\b/i;

// Names for a movement that is another one by a second name or a kind of it: a push press is an
// overhead press. The wider name is added after each, so restrictions on either still find it.
const PRESS_KIND = String.raw`(?:(?:seated|standing|single|one|arm|barbell|dumbbell|db|kettlebell|kb|machine|cable|band|smith)[\s-]+){0,3}press(?:es|ing)?\b(?![\s-]?(?:ups?|downs?|outs?)\b)`;
const WIDER_NAMES: [RegExp, string][] = [
  [
    new RegExp(
      String.raw`\b(?:(?:military|shoulder|strict|push|arnold|z)[\s-]+${PRESS_KIND}|ohps?\b)`,
      "gi",
    ),
    "overhead press",
  ],
  [/\brdls?\b/gi, "romanian deadlift"],
  [/\bsldls?\b/gi, "stiff leg deadlift"],
  [/\bjog(?:s|ging)?\b/gi, "run"],
];
const SPRINT = /\bsprint(?:s|ing)?\b/gi;
const SPRINT_ON_MACHINE =
  /\b(?:\w*bikes?|cycl(?:e|es|ing)|spin|row(?:s|ing|er)?|erg|swim(?:s|ming)?|ski|elliptical|battle)\b/i;

function withWiderNames(text: string): string {
  const named = WIDER_NAMES.reduce((t, [name, wider]) => t.replace(name, `$& ${wider}`), text);
  return SPRINT_ON_MACHINE.test(named) ? named : named.replace(SPRINT, "$& run");
}

// The same movement by two names. "No jogging" rules out a run, but "no sprints" doesn't, so only
// names that mean the same are here.
const SAME_MOVEMENT = [
  ["shoulder press", "overhead press"],
  ["military press", "overhead press"],
  ["ohp", "overhead press"],
  ["rdl", "romanian deadlift"],
  ["jog", "run"],
].map((names) => names.map((name) => name.split(" ").map(restrictionStem)));

/** A restriction's keywords, and again by the movement's other name when it has one. */
function namings(words: string[]): string[][] {
  for (const [name = [], other = []] of SAME_MOVEMENT) {
    const at = words.findIndex((_, i) => name.every((word, j) => words[i + j] === word));
    if (at >= 0) return [words, words.toSpliced(at, name.length, ...other)];
  }
  return [words];
}

// "Runner's lunge" is a stretch, not a run.
const PERSON = /^(?:runner|jogger|sprinter)s?$/;

function matchesKeywords(name: string, words: string[]): boolean {
  const haystack = withWiderNames(name);
  return namings(words).some((targetWords) => sharesKeywords(haystack, targetWords));
}

function sharesKeywords(haystack: string, targetWords: string[]): boolean {
  if (!targetWords.length) return false;
  const hayWords = new Set(keywords(haystack));
  // A stem also matches the start of a longer word ("press" in "presses"), but never the middle
  // of one, so "run" doesn't match "crunch" or "row" match "throw".
  const rawWords = haystack.toLowerCase().split(/[^a-z0-9]+/);
  const hits = targetWords.filter(
    (w) => hayWords.has(w) || rawWords.some((h) => h.startsWith(w) && !PERSON.test(h)),
  ).length;
  return hits >= Math.min(2, targetWords.length);
}

const stems = (words: string): Set<string> => new Set(words.split(" ").map(restrictionStem));

// Words that say nothing about which movement is meant.
const FILLER = stems(
  "any all other such like also especially including include involving involve that do doing perform performing use using your kind kinds type types tolerate",
);
// Words for training or therapy as a whole. On their own they name no movement.
const GENERIC = stems(
  "train training workout workouts session sessions therapy therapies occupational physical routine program",
);
const BODY_PARTS = stems(
  "knee shoulder hip ankle wrist elbow neck spine hand foot chest back leg arm body upper lower left right",
);
// Words that describe a movement named after them: "barbell or dumbbell rows".
const MODIFIERS = new Set([
  ...BODY_PARTS,
  ...stems(
    "barbell dumbbell kettlebell band banded cable machine smith front overhead side lateral reverse incline decline flat single double box broad wide narrow close bent seated standing weighted loaded goblet sumo romanian bulgarian",
  ),
]);

// Something that happens on most days. "Before" or "after" one of these is about when to train,
// unless it goes on to an assessment ("before PT clears it"), which ends the restriction for good.
const DAILY_EVENT =
  "(?:(?:or|and|before|after|the|your|my|an?|any|each|every|doing|completing|finishing|hand|leg|strength)\\s+)*" +
  "(?:ot|pt|occupational therapy|physical therapy|physio|therapy|workouts?|work(?:ing)? out|train(?:ing)?|lifting|exercis(?:e|es|ing)|sessions?|meals?|eating|breakfast|lunch|dinner|bed|bedtime|sleep|noon|\\d{1,2}(?::\\d\\d)?\\s*[ap]m)\\b" +
  "(?!\\s+(?:clear|approv|ok|sign|allow|say|agree|eval|assess|review|discharge))";

// Where a restriction turns to how long it lasts, why, or what lifts it. The movement before that
// is off limits today, so this part is dropped and the movement is still checked.
const LIMIT = new RegExp(
  [
    "\\b(?:for|during|in|over|through|within|until|till|before|after)\\s+(?:(?!hours?\\b|minutes?\\b)\\S+\\s+){0,5}(?:weeks?|months?|years?)\\b",
    "\\bfor\\s+(?:(?!hours?\\b|minutes?\\b)\\S+\\s+){0,5}days?\\b",
    `\\bfor\\s+(?!more\\b|longer\\b|over\\b)(?:\\S+\\s+){0,4}hours?\\b(?!.*\\b(?:before|after)\\s+${DAILY_EVENT})`,
    `\\b(?:until|till)\\b(?!.*\\b(?:before|after)\\s+${DAILY_EVENT})`,
    `\\b(?:before|after|following|since)\\b(?!\\s+(?:\\S+\\s+){0,2}(?:hours?|minutes?)\\b)(?!\\s+${DAILY_EVENT})`,
    "\\b(?:for (?:now|the moment|the time being|a while|some time)|at (?:the moment|this time|any time|all)|right now|currently|yet|any ?more|this (?:week|month|year))\\b",
    "\\b(?:due to|because|unless|except|without (?:\\S+\\s+){0,3}(?:clearance|approval|permission))\\b",
  ].join("|"),
  "i",
);

function withoutLimit(text: string): string {
  const at = text.search(LIMIT);
  return at < 0 ? text : text.slice(0, at);
}

// "No pain with squats", "no more than 3 sets" and "don't skip" don't forbid what they go on to
// list, so these are only compared as one phrase.
const NOT_A_BAN =
  /^(?:(?:known|current|new|major|significant|real|other|recent|past|be|have|cause|feel|any|an?)\s+)*(?:pain|(?<=be |feel )(?:painful|sore)|hurt|cause|issues?|problems?|trouble|difficulty|discomfort|symptoms?|swelling|injur(?:y|ies)|surger(?:y|ies)|conditions?|concerns?|history|restrictions?|limitations?|limits?|need|reason|longer|more than|exceed|skip|miss|forget|neglect|avoid|stop)\b/i;
// Two negatives that allow what follows: "don't avoid squats", "no need to skip lunges", "should
// not only squat". "Don't skip rope" is still a ban on skipping.
const ALLOWS =
  /^(?:(?:any|real|good|medical|be)\s+)*(?:need|reason|avoid|skip(?!\s+rope)|miss|neglect|exceed|stop|hesitate|worry|afraid|scared|only|just|(?:stay|keep|steer) (?:away|clear)|refrain|abstain)\b/i;

// What an exercise's name can't show: the condition, depth or surface a restriction is about.
const QUALIFIER = new RegExp(
  [
    "\\b(?:if|when|whenever|while)\\b",
    "\\bwith(?:out)?\\s+(?:(?:any|knee|back|shoulder)\\s+)?(?:pain|discomfort|symptoms?|swelling)\\b",
    "\\b(?:below|past|beyond|above|(?:deeper|lower|higher|further|farther) than)\\b",
    "\\b(?:to|at|through)\\s+(?:(?:a|the|full|end|maximum)\\s+)*(?:parallel|depth|range)\\b",
    "\\bon\\s+(?:[^\\s,]+\\s+){0,3}(?:surfaces?|ground|terrain|concrete|cement|pavement|asphalt|roads?|grass|sand|gravel|trails?|hills?|slopes?|inclines?|stairs?|floors?|track|treadmills?)\\b",
  ].join("|"),
  "i",
);

/** Where the part a name can't show starts, or the end of the text. */
function qualifierStart(text: string): number {
  const at = text.search(QUALIFIER);
  return at < 0 ? text.length : at;
}

// "Should not be loaded" is about how to do a movement named before it, so it starts no list.
const FORBIDDING =
  "(?:should|must)(?: not|n't|nt)(?! be (?!\\w+ing\\b))|unable to|(?:not|(?:is|are|was|were|has|have)n't) (?:yet )?(?:been )?(?:able to|allowed to|permitted to|supposed to|cleared (?:to|for))";
const RESTRICTION_CUE = new RegExp(
  `\\b(no|avoid|do not|don't|dont|cannot|can not|can't|cant|never|limit|skip|exclude|${FORBIDDING}|(?:stay|keep|steer) (?:away from|clear of)|(?:refrain|abstain)(?:ing)? from)\\b:?\\s+`,
  "gi",
);
const NEGATION = new RegExp(`^(?:no|do not|don't|dont|never|${FORBIDDING})$`, "i");
// "If unable to squat, do step-ups" gives a choice, not a ban.
const IF_UNABLE =
  /\bif\s+(?:(?:(?:i|you|he|she|they|we)(?:'m|'re|'s)?|am|are|is|still|currently)\s+)*$/i;
const LIST_SEPARATOR = /\b(?:and|or|nor|plus)\b|[&+]|(?<=[a-z]{3})\/(?=[a-z]{3})/i;
const PERMITTED =
  /\b(?:instead|ok(?:ay)?|allowed|(?:is|are) (?:fine|safe|good|encouraged)|(?<!\b(?:not|yet|been|until|till|unless|once|when|if|being) )cleared (?:to|for))\b/i;
const INSTRUCTION =
  /^\s*(?:(?:then|so|please|also)\s+)*(?:keep|focus|only|just|try|start|continue|prefer|stick|substitute|swap|replace|switch|choose)\b/i;

// Why a movement is off limits: a complaint, a diagnosis, surgery or who said so.
const REASON = new RegExp(
  [
    "^[\\s(]*my\\b",
    "\\bpain(?:ful|s)?\\b(?![- ]free)",
    "\\b(?:sore|soreness|hurt(?:s|ing)?|ach(?:es?|ing|y)|bad|weak(?:ness)?|stiff(?:ness)?|tight(?:ness)?|tender|sensitive|swell(?:s|ing)?|swollen|unstable|instability|inflam\\w*|irritat\\w*|aggravat\\w*|flar(?:es?|ing)|wors\\w*|dizz\\w*|pregnan\\w*|risk\\w*)\\b",
    "\\b(?:injur\\w*|surger\\w*|operation|post-?op\\w*|recover\\w*|healing|replace(?:d|ment)|repair\\w*|damaged?|strain\\w*|sprain\\w*|tear|torn|tore|fractur\\w*|broken?|slipped|bulging|dis[ck]s?|herni\\w*|arthr\\w*|osteo\\w*|tend[io]n\\w*|\\w+itis|sciatica|syndrome|splints?|acl|mcl|pcl|menisc\\w*|concussion|condition|problems?|issues?)\\b",
    "\\b(?:doctors?|dr|surgeons?|physio\\w*|therapists?|orders|advice|advised|says|said|told|per (?:my )?(?:pt|ot))\\b",
    "\\b(?:causes?|makes?|can't|cannot|too (?:much|hard)|not (?:ready|safe|cleared))\\b",
  ].join("|"),
  "i",
);
// "(including box jumps)" adds to a restriction, so what comes before it is restricted whole.
const ADDITION = /^[\s,(]*(?:including|especially|particularly|such as|like)\b/i;
// A bracketed aside, which a full stop or a "no" inside it may have cut short.
const ASIDE = /\([^()]*(?:\)|$)/g;
// A reason that follows without brackets: ": sore knee", "as my knee is sore", "with a bad knee".
const TRAILING_REASON =
  /(?::\s|\b(?:(?<!such )as (?:my|the|it|i|i'm|he|she|they)|given|owing to|with (?:[^\s,()]+ ){1,3}(?:knees?|shoulders?|hips?|ankles?|wrists?|elbows?|neck|spine|hands?|foot|feet|chest|back|legs?|arms?))\b)[^,()]*/gi;

/** Whether an aside says why, before it turns to a condition, a time or an amount. */
function isReason(aside: string): boolean {
  const ends = [QUALIFIER, TIMING_RESTRICTION, EXCESS].map((end) => aside.search(end));
  return REASON.test(aside.slice(0, Math.min(aside.length, ...ends.filter((at) => at >= 0))));
}

/** The text without its reasons, whose words would otherwise count as part of the movement. */
function withoutReasons(text: string): string {
  return text
    .replace(ASIDE, (aside) => (isReason(aside) || ADDITION.test(aside) ? " " : aside))
    .replace(TRAILING_REASON, (reason) => (isReason(reason) ? " " : reason));
}

interface Restriction {
  /** What the note says after "no", "avoid" and the like, for the problem message. */
  text: string;
  /** The movements it names. */
  movements: RestrictedMovement[];
}

interface RestrictedMovement {
  /** Its keywords, with those of any condition, depth or surface. */
  words: string[];
  /** The movement's own keywords, when a condition, depth or surface follows it. */
  qualified?: string[];
}

/** The cues in a sentence that each start a restriction. */
function restrictionCues(sentence: string): RegExpExecArray[] {
  // A later cue starts its own restriction, except one that is part of the wording before it,
  // such as "no need to avoid" or "never skip". "Can't" may only explain the next one: "I can't
  // walk far so avoid running".
  const cues = [...sentence.matchAll(RESTRICTION_CUE)].filter(
    (cue) =>
      !(
        /^(?:unable|not|\w+n't) /i.test(cue[1] ?? "") &&
        IF_UNABLE.test(sentence.slice(0, cue.index))
      ),
  );
  return cues.filter((cue, i) => {
    const previous = cues[i - 1];
    if (!previous || /^can|able to$/i.test(previous[1] ?? "")) return true;
    const between = sentence.slice(previous.index + previous[0].length, cue.index);
    return (
      // "No reason she should not squat" allows squats.
      (NEGATION.test(cue[1] ?? "") && !/^(?:[^\s,]+\s+)?reason\b[^,]*$/i.test(between)) ||
      /(?:[,:(/&\u2013\u2014-]|\b(?:and|or|so|but|then|please|such as))\s*$/i.test(
        sentence.slice(0, cue.index),
      )
    );
  });
}

// The marker of a list item: "-", "*", "•", "1." or "a)".
const BULLET =
  /^(\s*)(?:[-+\u2022\u2023\u25e6\u25aa\u25cf\u00b7\u2013\u2014]|\*(?!\*)|(?:\d{1,2}|[a-z])[.)](?=\s))\s*(?=\S)/i;
// How the text after "avoid" and the like ends when what it forbids comes next.
const LIST_INTRO =
  /(?:^|\b(?:do|doing|perform|performing|any|all|of|the|these|those|following|exercises?|movements?|activit(?:y|ies)|things?|work|lifts?|sports?|impact|loading|including|includes?|such as|like|especially))$/i;
const RESTRICTION_HEADING =
  /\b(?:restrictions?|restricted(?!\s+to\b)|contraindicat(?:ed|ions?)|off[- ]limits|not (?:allowed|permitted|safe|ok(?:ay)?)|prohibited|forbidden)\b/i;
const NO_RESTRICTION =
  /\b(?:no|none|without|lifted|removed|ended|resolved|former|previous|past|old|isn't|aren't)\b/i;

// "Knee: running" is about running.
const BODY_PART_LABEL =
  /^(?:(?:left|right|upper|lower)\s+)?(?:knees?|shoulders?|hips?|ankles?|wrists?|elbows?|neck|spine|hands?|foot|feet|chest|back|legs?|arms?|body):\s+/i;

interface ListHeading {
  /** The condition, depth or surface the heading gives for the whole list. */
  qualifier: string;
  /** Whether it forbids in so many words ("avoid:"), rather than naming a topic ("restrictions:"). */
  isCue: boolean;
  /** Whether it is only "do not:" or "cannot:", so a line such as "do jumps" goes on from it. */
  isBare: boolean;
  /** Whether lines without bullets can be its list. "Running not allowed" may be a whole note. */
  allowsPlain: boolean;
}

/** Reads a line that says the list after it is restricted, or null. */
function listHeading(line: string, bulleted: boolean): ListHeading | null {
  const last =
    line
      .trim()
      .split(/[.;]\s/)
      .at(-1) ?? "";
  if (last.length > 200) return null;
  const colon = /:$/.test(last);
  // Between bullets, only a colon tells a heading from an item of the same list.
  if (!colon && bulleted) return null;
  const body = last.replace(/[\s:,\u2013\u2014-]+$/, "");

  const cue = restrictionCues(`${body} `).at(-1);
  if (cue) {
    const tail = withoutLimit(body.slice(cue.index + cue[0].length)).trim();
    const at = qualifierStart(tail);
    const object = tail.slice(0, at).replace(/[\s,]+$/, "");
    const introduces = colon
      ? LIST_INTRO.test(object)
      : !/^no$/i.test(cue[1] ?? "") &&
        /^(?:(?:do|perform)\s*)?(?:(?:these|those|the following)(?:\s+(?:exercises|movements|activities|things))?)?$/i.test(
          object,
        );
    const switches = object
      .split(",")
      .slice(1)
      .some((part) => INSTRUCTION.test(part) || /^\s*(?:do|use|perform)\b/i.test(part));
    if (
      introduces &&
      !switches &&
      !NOT_A_BAN.test(object) &&
      !PERMITTED.test(tail) &&
      !TIMING_RESTRICTION.test(tail)
    ) {
      const isBare =
        !object &&
        /^(?:do not|don't|dont|can.*|never|(?:should|must).*|.* to)$/i.test(cue[1] ?? "");
      return { qualifier: tail.slice(at), isCue: true, isBare, allowsPlain: true };
    }
  }

  const heading = RESTRICTION_HEADING.exec(body);
  if (
    !heading ||
    body.split(/\s+/).length > (colon ? 8 : 3) ||
    NO_RESTRICTION.test(body) ||
    PERMITTED.test(body.replace(RESTRICTION_HEADING, "")) ||
    TIMING_RESTRICTION.test(withoutLimit(body.slice(heading.index)))
  ) {
    return null;
  }
  const topic = keywords(body.replace(RESTRICTION_HEADING, " "));
  const allowsPlain =
    colon || topic.every((w) => FILLER.has(w) || GENERIC.has(w) || BODY_PARTS.has(w));
  return { qualifier: "", isCue: false, isBare: false, allowsPlain };
}

// Without bullets, only the wording tells the next item from the rest of the note. These are a
// heading with no colon, "none", an exercise's sets or schedule, and a sentence.
const PLAIN_HEADING =
  /^(?:\S+\s+){0,3}(?:program(?:me)?|routine|plan|hep|goals?|(?:home|prescribed|recommended|daily|rehab|pt|ot|therapy)\s+(?:exercises?|stretches))$/i;
const NOTHING_RESTRICTED =
  /^(?:none|n\/?a|nil|no (?:[a-z]+ )?(?:restrictions?|limitations?|contraindications?))\b/i;
const DOSE =
  /\d\s*[x\u00d7]\s*\d|\b\d+\s*(?:sets?|reps?|times?|min(?:ute)?s?|sec(?:ond)?s?)\b|\b(?:daily|once|twice)\b|\b(?:every|each|per|a) (?:day|week|morning|evening|night)\b/i;
const EXCESS = /\b(?:more|longer|over)\b/i;
const SENTENCE =
  /\b(?:i|he|she|they|we|you|is|are|was|were|has|have|had|can|may|should|will|enjoys?|likes?|loves?|feels?|wants?)\b/i;
const PLAIN_ITEM_WORDS = 8;

/** Whether a line after a list typed without bullets is no longer part of it. */
function endsPlainList(line: string, isBare: boolean): boolean {
  const text = line.trim();
  if (NOTHING_RESTRICTED.test(text)) return true;
  // A line with its own "no" or "avoid" is read by itself, and the list goes on after it.
  if (restrictionCues(`${text} `)[0]?.index === 0) return false;
  const item = text.replace(BODY_PART_LABEL, "");
  const label = /^([^:]*):(?!\d)/.exec(item)?.[1];
  if (label !== undefined && !restrictionCues(`${label} `).length) return true;
  if (PLAIN_HEADING.test(item) || (DOSE.test(item) && !EXCESS.test(item))) return true;
  if (!isBare && (INSTRUCTION.test(item) || /^(?:do|use|perform)\b/i.test(item))) return true;
  const first = withoutLimit(item.split(/[,(;.]|\bbut\b/i)[0] ?? "");
  const movement = first.slice(0, qualifierStart(first)).trim();
  if (movement.split(/\s+/).length > PLAIN_ITEM_WORDS) return true;
  return (SENTENCE.test(movement) || PERMITTED.test(first)) && !/\bnot\b|n't\b/i.test(first);
}

interface OpenList {
  heading: ListHeading;
  headingIndent: number;
  indent?: number;
  /** Whether a bulleted line is an item: until a line with neither a bullet nor an indent. */
  bulleted: boolean;
  /** Whether a line without a bullet is an item: from straight after the heading, with no gap. */
  plain: boolean;
}

/** Adds a restriction of its own for each item of a list under a restriction heading. */
function spellOutLists(notes: string): string[] {
  let list: OpenList | null = null;
  return notes.split("\n").flatMap((line) => {
    if (!line.trim()) {
      if (list) list.plain = false;
      return line;
    }
    const bullet = BULLET.exec(line);
    const indent = bullet?.[1]?.length ?? 0;
    const text = bullet ? line.slice(bullet[0].length) : line;

    const heading = listHeading(text, Boolean(bullet));
    if (heading) {
      list = {
        heading,
        headingIndent: bullet ? indent : -1,
        bulleted: true,
        plain: heading.allowsPlain,
      };
      return line;
    }
    if (!list) return line;
    // An indented line goes on with the bullet above it. Any other ends a bulleted list.
    if (!bullet && !/^\s/.test(line)) list.bulleted = false;
    const inBullets = Boolean(bullet) && list.bulleted;
    if (
      inBullets ||
      endsPlainList(text, list.heading.isBare) ||
      (bullet && indent <= list.headingIndent)
    ) {
      list.plain = false;
    }
    if (!inBullets && !list.plain) return line;
    if (bullet) list.indent ??= indent;
    // Back at the level of a heading that is itself a bullet, the list under it is over.
    if (bullet && indent <= list.headingIndent && (list.indent ?? 0) > list.headingIndent) {
      list = null;
      return line;
    }
    const first = text.split(/[,(;.]|\bbut\b/i)[0] ?? "";
    if (PERMITTED.test(first) && !/\bnot\b|n't\b/i.test(first)) {
      if (/:\s*$/.test(text)) list = null;
      return line;
    }
    const { qualifier, isCue } = list.heading;
    if (!isCue && (INSTRUCTION.test(first) || /^\s*(?:do|use|perform)\b/i.test(first))) return line;
    // "Squats no deeper than parallel" restricts only the squats beyond it.
    const wording = text
      .replace(/^(?:start|try|continue)(?:ing)?\s+(?:to\s+)?/i, "")
      .replace(/\bno (?:more|deeper|lower|further|farther|higher|longer) than\b/gi, "beyond");
    // The line itself is still read, so from its own "no" or "avoid" on it needs nothing added.
    const ownCue = restrictionCues(`${wording} `)[0]?.index;
    const before = wording.slice(0, ownCue);
    if (ownCue !== undefined && /^$|:\s*$/.test(before)) return line;
    const item = before.replace(BODY_PART_LABEL, "").replace(/[\s.;:,]+$/, "");
    return [line, `avoid ${item} ${qualifier}`];
  });
}

const SURELY = String.raw`(?:(?:also|still|currently|now|yet|strictly|absolutely|completely|totally|entirely|definitely|generally|really|clearly|medically|therefore|always|best|temporarily|both|all|at all|considered|ever)\s+){0,3}`;
const NOT_DONE = String.raw`(?:done|performed|attempted|tried|used|included|programmed|prescribed|assigned|given|trained|practi[cs]ed|started|resumed|restarted|continued|allowed|permitted)`;
const LEFT_OUT = String.raw`(?:avoided|skipped|excluded|omitted|stopped|eliminated|left out|ruled out)`;
const NOT_ALLOWED = String.raw`(?:contraindicated|off[- ]limits|prohibited|forbidden|banned|(?:not|never)\s+${SURELY}(?:been\s+)?(?:allowed|permitted|cleared|approved|recommended|advis(?:ed|able)|safe|ok(?:ay)?)(?!\s+to\b|\s+for\b(?!\s+(?:now|at|me|my|him|her|them|the|an?other|\d))))`;
/**
 * A ban whose movement comes first: "squats should not be done", "deadlifts are to be avoided",
 * "running is off limits", "overhead pressing: not allowed".
 */
const BANNED_BEFORE = new RegExp(
  [
    String.raw`\s(?:(?:should|must|can|may|will|is|are)\s+(?:not|never|no longer)|(?:should|must|ca|wo|is|are)n'?t|cannot)\s+${SURELY}(?:to\s+)?be\s+${SURELY}${NOT_DONE}\b`,
    String.raw`\s(?:should|must|needs?\s+to|ha(?:s|ve)\s+to|ought\s+to|(?:is|are)\s+to|to)\s+${SURELY}be\s+${SURELY}${LEFT_OUT}\b`,
    String.raw`\s(?:(?:is|are)\s+)?best\s+(?:avoided|left out)\b`,
    String.raw`(?:\s*[:\u2013\u2014]\s*|\s-+\s+|\s)(?:(?:is|are|was|were|has|have|remains?|stays?|(?:has|have)\s+been|(?:should|must)\s+(?:be|remain|stay))\s+)?${SURELY}${NOT_ALLOWED}(?![\w-])`,
    String.raw`\s(?:(?:is|are|has|have)n't)\s+${SURELY}(?:been\s+)?(?:allowed|permitted|cleared|approved|recommended|advis(?:ed|able)|safe|ok(?:ay)?)\b(?!\s+(?:to|for)\b(?!\s+(?:now|at|me|my|\d)))`,
    String.raw`\s(?:is|are|remains?|(?:has|have)\s+been)\s+${SURELY}(?:unsafe|ruled out|excluded|restricted(?!\s+to\b)|a\s+no[- ]go|not\s+an\s+option|out(?:\s+of\s+the\s+question|(?=\s*(?:$|[,(!?]|(?:for|until|till|right now|at the moment|today|this|and|but)\b))))\b`,
    String.raw`(?:\s*[:\u2013\u2014]\s*|\s-+\s+)avoid(?=\s*(?:$|[,(!]|(?:if|when|whenever|while|for|until|till|unless|below|past|beyond|above|completely|entirely|altogether|at all)\b))`,
  ].join("|"),
  "gi",
);
// Where another clause ends and the banned movement may start.
const NEW_CLAUSE =
  /[:!?\u2013\u2014]|\s-+\s|\b(?:but|so|then|however|although|though|because|while|whereas|since(?=\s+\S+ing\b))\b|(?<!\b(?:such|well) )\bas\b(?! well\b)|\b(?:says?|said|told|advised|thinks?|believes?|recommends?|warned|confirmed|agreed|mentioned|means?|notes?|noted)\b(?:\s+(?:me|us|him|her|them)\b)?(?:\s+that\b)?/gi;
const REPORTED = /\b(?:says?|said|told|advised|warned|confirmed|agreed|mentioned)\b/i;
const NOT_REPORTED =
  /(?:\b(?:not|never|nobody|nothing|none|no one|no longer)|n't)(?:\s+\w+){0,2}\s+(?:says?|said|told|advised|thinks?|believes?|recommends?|warned|confirmed|agreed|mentioned|means?)\b(?!.*,)/i;
const SUPPOSED = /\b(?:if|whether|unless|in case|suppose)\b[^,]*$/i;
const ALL_BUT =
  /\b(?:other than|except|apart from|aside from|besides|(?:every|any|all|no)\w* but)\b/i;
// What a list of banned movements before the wording doesn't go back past: another statement, what
// is allowed or prescribed, or leaving a movement out ("skipping squats is not recommended").
const NOT_LISTED = new RegExp(
  [
    SENTENCE.source,
    PERMITTED.source,
    INSTRUCTION.source,
    DOSE.source,
    String.raw`\b(?:no|not|none|nothing|never|neither|without|formerly|previously|initially|originally|once|used to|instead|only|fine|good|enjoy|prefer)\b|n't\b`,
    String.raw`^\s*(?:do|use|perform|if|when|until|till|before|after|due|given|with|for|from|in|on|at|during|following|who|which)\b`,
    String.raw`^\s*(?:avoid\w*|limit\w*|stopping|quitting|missing|neglecting|giving up|cutting|skip(?:ping)?(?=\s+(?!rope|with|and|or)\S))\b`,
    String.raw`\bthrough (?:the |any )?pain\b|\S\s+your\b`,
  ].join("|"),
  "i",
);
// Words before the movement that say when, why or that it starts again, not which it is.
const LEAD_REASON =
  "(?:surgery|injury|pain|replacement|repair|operation|arthritis|knees?|shoulders?|hips?|ankles?|wrists?|elbows?|neck|spine|back)";
const LEAD_IN = new RegExp(
  String.raw`^\s*(?:(?:and|or|also|like|such as|including|especially|please|note|unfortunately|sadly|apparently|obviously|currently|still|today|now|again|for now|right now|at the moment|doing|performing|resuming|starting|trying|(?:returning|going back) to|(?:per|according to)\s+(?:(?:my|the|her|his|their)\s+)?\S+|for \S+ (?:weeks?|months?)|(?:due to|because of|after|since|following|with|given|for|post)\s+(?:\S+\s+){0,4}${LEAD_REASON}(?!\s+${LEAD_REASON}\b))\s+)+`,
  "i",
);
// "For me" and "by my surgeon" leave a ban as it is.
const WHOSE_BAN =
  /^(?:for (?:me|him|her|them|us|my|his|their|this|the|people|patients|anyone|someone|everyone)\b|(?:by|per|according to|given)\s+(?!\w+sel(?:f|ves)\b)|as of\b|(?:at|in) this (?:stage|phase|point)\b|(?:ever|again|still|either|too|today|now|here|completely|entirely|altogether|permanently|temporarily|indefinitely|please)\b)/i;
const HOW_DONE = /^too\b|\b(?:form|technique|posture)\b/i;
const HOW_OFTEN =
  /^(?:any )?(?:more|longer|over|every|each|daily|once|twice)\b|\b(?:in a row|consecutive|back[- ]to[- ]back)\b/i;

/** The movements listed at the end of a text, before wording that bans them, or null if it bans none. */
function bannedBefore(text: string): string | null {
  if (SUPPOSED.test(text) || NOT_REPORTED.test(text) || ALL_BUT.test(text)) return null;
  // Commas and "and" inside brackets, or in ", which I love,", separate nothing here.
  const masked = text
    .replace(/\([^()]*\)/g, (aside) => "_".repeat(aside.length))
    .replace(/,\s*which\b[^,]*,/gi, (aside) => "_".repeat(aside.length));
  const clause = [...masked.matchAll(NEW_CLAUSE)].at(-1);
  let start = masked.lastIndexOf("(") + 1;
  if (clause) start = Math.max(start, clause.index + clause[0].length);

  // Back from the last movement for as long as the list goes on.
  let from: number | null = null;
  let end = masked.length;
  const separators = [
    ...masked.slice(start).matchAll(/,|\b(?:and|or|nor|plus|as well as|along with)\b|[&+]/gi),
  ];
  for (let i = separators.length; i >= 0; i--) {
    const separator = separators[i - 1];
    const at = separator ? start + separator.index + separator[0].length : start;
    const lead = LEAD_IN.exec(masked.slice(at, end))?.[0].length ?? 0;
    const item = masked.slice(at + lead, end);
    // ", for 6 weeks after surgery," between the movements and the ban names none.
    const isLimit = from === null && !withoutLimit(item).trim();
    if (!isLimit && NOT_LISTED.test(item)) {
      // "No squats or lunges are off limits" bans neither.
      if (/^n?or$/i.test(separators[i]?.[0] ?? "") && /\b(?:no|none|neither|not)\b/i.test(item)) {
        return null;
      }
      break;
    }
    if (!isLimit) from = at + lead;
    end = separator ? start + separator.index : start;
  }
  if (from === null) return null;
  return text
    .slice(from)
    .replace(/,\s*which\b[^,]*,/gi, " ")
    .replace(/\b(?:as well as|along with)\b/gi, "and")
    .replace(/[\s,]+$/, "");
}

/** The restrictions in a sentence that name the movement first. */
function movementFirstRestrictions(sentence: string): Restriction[] {
  const bans = [...sentence.matchAll(BANNED_BEFORE)];
  return bans.flatMap((ban, i) => {
    const previous = bans[i - 1];
    const before = sentence.slice(previous ? previous.index + previous[0].length : 0, ban.index);
    const after = sentence.slice(ban.index + ban[0].length, bans[i + 1]?.index);
    // "Squats were off limits" is over, unless someone said so.
    if (/^\s*(?:was|were)\b/i.test(ban[0]) && !REPORTED.test(before)) return [];
    const subject = bannedBefore(before);
    if (subject === null) return [];

    const aside = /^\s*\(([^()]*)/.exec(after)?.[1] ?? "";
    const [rest = ""] = (aside && qualifierStart(aside) === 0 ? aside : after).split(
      /[,:!?()\u2013\u2014]|\s-+\s|\b(?:and|but|so|or|however|although|though)\b/i,
    );
    if (/^[^,:!()]*\?/.test(after) || /^\s*no (?:longer|more)\b/i.test(after)) return [];
    const limit = withoutLimit(rest).trim();
    if (TIMING_RESTRICTION.test(limit) || HOW_OFTEN.test(limit)) return [];
    const isWhole =
      !limit ||
      (!HOW_DONE.test(limit) &&
        qualifierStart(limit) > 0 &&
        (isReason(limit) || WHOSE_BAN.test(limit)) &&
        qualifierStart(limit) === limit.length);

    const bare = withoutReasons(subject);
    const movements = [subject, ...(bare === subject ? [] : [bare])]
      .flatMap(restrictedMovements)
      .filter(({ words }) => !words.every((w) => BODY_PARTS.has(w)))
      // "Squats should not be done to failure" is about each movement named, and only that way.
      .map(({ words, qualified }) =>
        isWhole
          ? { words, ...(qualified ? { qualified } : {}) }
          : { words: [...words, ...keywords(limit)], qualified: qualified ?? words },
      );
    return movements.length ? [{ text: isWhole ? subject : `${subject} ${limit}`, movements }] : [];
  });
}

/** The movements that injury and clinician notes forbid. Limits on when to train name none. */
function parseRestrictions(notes: string): Restriction[] {
  const restrictions: Restriction[] = [];
  const text = notes
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/\r\n?/g, "\n")
    .replace(/\*\*|__/g, "")
    // Square brackets are read as round ones, but not a checkbox ("[ ]" or "[x]").
    .replace(/\[([^[\]\n]{2,})\]/g, "($1)")
    // The full stops in "e.g." don't end a sentence. What follows is a list of its own, unless it
    // comes straight after "avoid" and the like.
    .replace(/\b(?:e\.[ \t]?g|i\.[ \t]?e)\b\.?,?/gi, (_, at: number, all: string) =>
      /\b(?:no|avoid|not|don't|dont|cannot|can't|cant|never|limit|skip|exclude|(?:should|must)n'?t|(?:able|allowed|permitted|supposed|cleared) to|cleared for|(?:away|refrain|abstain) from|clear of):?[ \t]{1,9}\(?$/i.test(
        all.slice(Math.max(0, at - 24), at),
      )
        ? "such as"
        : ", such as",
    );
  for (const sentence of spellOutLists(text).flatMap((line) => line.split(/[.;]+/))) {
    const cues = restrictionCues(sentence);
    cues.forEach((cue, i) => {
      const text = sentence
        .slice(cue.index + cue[0].length, cues[i + 1]?.index)
        .replace(/(?:[\s,(/&\u2013\u2014-]|\b(?:and|or|but|then|please)\s*$)+$/i, "")
        .trim();
      // The reason is read too, because it may name a movement: "(bad knee, or running)".
      const bare = withoutReasons(text);
      const movements = [text, ...(bare === text ? [] : [bare])].flatMap(restrictedMovements);
      if (movements.length) restrictions.push({ text, movements });
    });
    restrictions.push(...movementFirstRestrictions(sentence));
  }
  return restrictions;
}

/**
 * Where brackets start that may give a reason or a variety ("jumping (knee)"), or the end of the
 * text. "Pressing (overhead)" clearly names a variety, which an exercise's name does show.
 */
function unclearAsideStart(item: string): number {
  const at = item.indexOf("(");
  const named = (part: string) => keywords(part).filter((w) => !FILLER.has(w));
  if (at < 0 || !named(item.slice(0, at)).length) return item.length;
  const words = named(item.slice(at));
  const isVariety = words.every((w) => MODIFIERS.has(w)) && words.some((w) => !BODY_PARTS.has(w));
  return !words.length || isVariety ? item.length : at;
}

// Words that on their own say which kind of a movement is meant, where it's done or what it works:
// "running (treadmill, outdoors)". Other exercises have them in their names too.
const VARIETY = new Set([
  ...MODIFIERS,
  ...stems(
    "bench military conventional trap hex hack rope treadmill indoor indoors outdoor outdoors outside road track trail hill stairs interval tempo long short fast slow static dynamic explosive hamstring hamstrings calf calves quad glute groin bicep tricep lat pec",
  ),
]);
// Brackets that say what to do, or leave out, instead of what is off limits.
const NOT_EXAMPLES =
  /\b(?:not|other than|apart from|aside from|excluding|besides|unlike|can|may|only|better|rather|prefer\w*|recommended)\b/i;

/**
 * The first movement of a list in brackets, given the text before and after the bracket that opens
 * it: "squats" in "heavy lifting (squats, overhead press)". The rest of the list is split off and
 * read anyway. Null if the brackets don't list what is restricted.
 */
function firstExample(before: string, after: string): string | null {
  const [contents = "", rest = ""] = after.split(")");
  const first = withoutLimit(
    contents.split(/,|\s-+\s|[\u2013\u2014]/)[0]?.split(LIST_SEPARATOR)[0] ?? "",
  );
  if (
    first.trim() === contents.trim() ||
    PERMITTED.test(contents) ||
    // "Lifting (squats, rows) is fine".
    PERMITTED.test(rest.split(",")[0] ?? "") ||
    NOT_EXAMPLES.test(contents) ||
    NOT_A_BAN.test(first.trim()) ||
    INSTRUCTION.test(first) ||
    /^\s*(?:do|use|perform)\b/i.test(first) ||
    EXCESS.test(first) ||
    isReason(first) ||
    // "(squats, rows) within 2 hours of OT" is about when to do them.
    `${contents}${rest.split(",")[0]}`
      .split(",")
      .some((part) => TIMING_RESTRICTION.test(withoutLimit(part)))
  ) {
    return null;
  }
  // "Bench" is short for the press in a list of lifts, but not in "dips (bench, ring)".
  const movement =
    /^\s*bench\s*$/i.test(first) && /\b(?:lift|press|weight)/i.test(before) ? "bench press" : first;
  // "(squats, rows) if it hurts" puts the condition on both.
  const shared = withoutLimit(rest.split(",")[0]?.split(LIST_SEPARATOR)[0] ?? "");
  return `${movement} ${shared.slice(qualifierStart(shared))}`.trim();
}

function restrictedMovements(text: string): RestrictedMovement[] {
  const clause =
    text
      .replace(/\([^()]*\)/g, (aside) => (PERMITTED.test(aside) ? " " : aside))
      .split(/\b(?:but|however|although)\b/i)[0] ?? "";
  const segments = clause.split(/,|\s-+\s|[\u2013\u2014]/);
  const isList = /\b(?:or|nor)\b/i.test(clause);
  const isAllowed = (item: string) =>
    PERMITTED.test(item) ||
    INSTRUCTION.test(item) ||
    // "Do not run, do squats or jump" goes on forbidding; "no running, do yoga" doesn't.
    (!isList && /^\s*(?:do|use|perform)\b/i.test(item));

  if (ALLOWS.test(clause)) return [];
  const isBan = !NOT_A_BAN.test(clause);
  const items: { text: string; isExample?: boolean }[] = [];
  if (!isBan) {
    const phrase = withoutLimit(segments[0] ?? "");
    if (!TIMING_RESTRICTION.test(phrase)) items.push({ text: phrase });
  } else {
    const bracketed = clause.split("(");
    let opened = 0;
    segments: for (const [i, segment] of segments.entries()) {
      if (i > 0 && isAllowed(withoutLimit(segment))) break;
      if (TIMING_RESTRICTION.test(withoutLimit(segment))) {
        // ", within 2 hours of OT" is about everything listed before it.
        if (/^\s*(?:(?:on|at) )?(?:the same|before|after|within|until|till)\b/i.test(segment)) {
          return [];
        }
        break;
      }
      for (const part of segment.split(LIST_SEPARATOR)) {
        const item = withoutLimit(part);
        if (items.length && isAllowed(item)) break segments;
        items.push({ text: item });
        // A list that starts in this part, as in "lifting (squats", goes on into the next.
        const brackets = part.split("(").length - 1;
        opened += brackets;
        if (brackets && part.lastIndexOf(")") < part.lastIndexOf("(") && item.includes("(")) {
          const example = firstExample(item, bracketed[opened] ?? "");
          if (example) items.push({ text: example, isExample: true });
        }
      }
    }
  }

  const movements: (RestrictedMovement & { plural: boolean; isExample?: boolean })[] = [];
  for (const { text: item, isExample } of items) {
    let words = keywords(item).filter((w) => !FILLER.has(w));
    if (words.every((w) => GENERIC.has(w))) continue;
    // "Loading knees and shoulders" is about loading both.
    const previous = movements.findLast((m) => !m.isExample)?.words ?? [];
    if (words.every((w) => BODY_PARTS.has(w)) && BODY_PARTS.has(previous.at(-1) ?? "")) {
      words = [...previous.filter((w) => !BODY_PARTS.has(w)), ...words];
    }
    const at = isBan ? Math.min(qualifierStart(item), unclearAsideStart(item)) : item.length;
    const own = keywords(item.slice(0, at)).filter((w) => !FILLER.has(w));
    const named = at < item.length && !own.every((w) => GENERIC.has(w) || BODY_PARTS.has(w));
    movements.push({
      words,
      ...(named ? { qualified: own } : {}),
      plural: /s\s*$/i.test(item),
      ...(isExample ? { isExample } : {}),
    });
  }
  // "Barbell or dumbbell rows" is about rows with either, but "barbells or dumbbell rows" isn't.
  for (let i = movements.length - 2; i >= 0; i--) {
    const movement = movements[i];
    // An example is read on its own, so it changes nothing about the movements around it.
    const next = movements.slice(i + 1, i + 3).find((m) => !m.isExample)?.words ?? [];
    if (!movement || movement.plural || !movement.words.every((w) => MODIFIERS.has(w))) continue;
    if (next.some((w) => MODIFIERS.has(w))) {
      movement.words = [...movement.words, ...next.filter((w) => !MODIFIERS.has(w))];
    }
  }
  // "Pressing (overhead, incline)" doesn't restrict everything overhead.
  return movements.filter(
    ({ isExample, words, qualified }) =>
      !isExample || !(qualified ?? words).every((w) => VARIETY.has(w)),
  );
}

// Words too common in how-to notes to say which movement is meant: "lift slowly", "add load".
const VAGUE = stems("lift load weight weights work move force effort strain impact activity");
// Words between "do" or "no" and the movement it is about: "do 10 slow squats", "no more squats".
const LINKING = new Set([
  ...FILLER,
  ...VARIETY,
  ...stems(
    "a an of to in on more some few extra easy quick hard full half partial bodyweight air pause paused tempo walking strict push arnold z ohp rdl sldl stiff shoulder jog sprint usual normal regular just only today now here round rounds s x kg lb lbs m km meters metres yards miles",
  ),
]);
const NOTE_VERB =
  /\b(?:alternat(?:e|ing)|supersets?|pair(?:ed)?|do|doing|perform(?:ing)?|complete|add|include|finish|follow(?:ed)?|start|begin|combine|mix|cycle|try|repeat|circuit|rounds?)\b/gi;
// "Press your heels down", "jump to 10 kg" and "run through the checklist" are not the movement.
const FIGURE_OF_SPEECH =
  /\b(?:press|push|pull|lift|raise|step|drive|twist|curl|dip)\s+(?:(?:up|down|back|out|through|into|onto|against|away|from|the|your|both|each|lower|upper)\s+)*(?:heels?|feet|foot|toes?|hips?|knees?|legs?|back|spine|palms?|hands?|elbows?|arms?|shoulders?|(?:shoulder )?blades?|chest|core|belly|navel|ribs?|chin|head|glutes?|floor|wall|ground|mat)\b|\b(?:jump|step|move)\s+(?:up\s+)?to\s+\d|\brun\s+through\s+(?:the|this|each|all)\b/gi;
// "Press" alone may be a cue ("press 3 seconds"), but "bench press" and "presses" are movements.
const CUE_VERB = /^(?:press|push|pull|raise|step|reach|twist)$/;
// "No rest" and "no weight" say how to do what follows. They rule nothing out.
const HOW_TO = /^(?:rest|paus(?:e|es|ing)|breaks?|weights?|equipment|loads?|added|extra)\b/i;
const COMPARING =
  "instead of|rather than|in place of|in lieu of|replac(?:e|es|ing|ements? for)|substitutes? for|alternatives? to|than(?!\\s+\\d)|unlike|compared (?:to|with)|as if|like an?|without|until|not";
// "Limit squats to 10" still has the person squat.
const RULING_OUT = new RegExp(
  `${RESTRICTION_CUE.source.replace("|limit|", "|")}|\\b(${COMPARING})\\b\\s+`,
  "gi",
);
// "Squats are out today", "squat-free", "a squat alternative", "a squat rack".
const RULED_OUT_AFTER =
  /^(?:[\s-]+free\b|\s+(?:alternatives?|substitutes?|replacements?|patterns?|racks?|stance|shoes?|restrictions?|ban)\b|\s+(?:is|are|stays?|remains?)\s+(?:still\s+)?(?:out|off|not|banned|restricted|excluded|paused|on hold)\b)/i;

const NOTE_SENTENCE = /[.!?](?=\s|$)|[;\n]|\b(?:but|then|however)\b|\s-+\s|[\u2013\u2014)]/;

const isLinking = (text: string): boolean =>
  text
    .split(/[^a-z0-9]+/)
    .every((w) => !w || /^\d/.test(w) || STOP_WORDS.has(w) || LINKING.has(restrictionStem(w)));

/**
 * Whether an exercise's notes have the person do a movement: "done", or "unclear" when they
 * mention it in some other way. Null if they don't name it, or only to leave it out or compare.
 */
function movementInNotes(notes: string, words: string[]): "done" | "unclear" | null {
  const uses = namings(words).flatMap((target) => movementUses(notes, target));
  return uses.includes("done") ? "done" : (uses[0] ?? null);
}

function movementUses(notes: string, target: string[]): ("done" | "unclear")[] {
  const specific = target.filter((w) => !BODY_PARTS.has(w) && !VAGUE.has(w));
  const movement = specific.filter((w) => !MODIFIERS.has(w));
  const core = movement.length ? movement : specific;
  if (!core.length) return [];
  const uses: ("done" | "unclear")[] = [];
  const text = withWiderNames(notes.replace(/[\u2018\u2019\u02bc`]/g, "'"))
    .toLowerCase()
    .replace(/([a-z]{3})[- ]?ups?\b/g, "$1 ups")
    .replace(FIGURE_OF_SPEECH, " cue ");
  for (const sentence of text.split(NOTE_SENTENCE)) {
    // What a "no" or an "instead of" earlier in the sentence means for the rest of its list.
    let listed: "ban" | "comparison" | "unclear" | null = null;
    const parts = sentence.split(/([,:(]|\b(?:and|or|nor|plus)\b|[&+/])/);
    for (let i = 0; i < parts.length; i += 2) {
      const part = parts[i] ?? "";
      const separator = parts[i - 1] ?? "";
      if (listed && /[,:(]/.test(separator)) {
        // "No squats, lunges or jumps" is one list. "No jumping, squats" may be two things.
        const isOneList = parts.slice(i).some((p) => /^n?or$/.test(p));
        if (listed === "comparison" || !isOneList) listed = "unclear";
      }
      const cues = [...part.matchAll(RULING_OUT)].filter(
        (cue) => !HOW_TO.test(part.slice(cue.index + cue[0].length)),
      );
      const verbs = [...part.matchAll(NOTE_VERB)];
      const tokens = [...part.matchAll(/[a-z0-9]+/g)].map((token) => ({
        text: token[0],
        stem: restrictionStem(token[0]),
        start: token.index,
        end: token.index + token[0].length,
      }));
      const found = new Set(tokens.map((token) => token.stem));
      const isNamed =
        core.every((w) => found.has(w)) &&
        target.filter((w) => found.has(w)).length >= Math.min(2, target.length);
      for (const [at, token] of tokens.entries()) {
        if (!isNamed || !core.includes(token.stem)) continue;
        const lead = part.slice(0, token.start);
        const rest = part.slice(token.end);
        const leadCues = cues.filter((cue) => cue.index + cue[0].length <= token.start);
        const cue = leadCues.at(-1);
        const first = leadCues[0];
        const verb = verbs.findLast((v) => v.index + v[0].length <= token.start);
        if (RULED_OUT_AFTER.test(rest)) continue;
        if (cue) {
          const gap = lead.slice(cue.index + cue[0].length).replace(NOTE_VERB, " ");
          const isAllowed =
            first !== undefined &&
            first !== cue &&
            NOT_A_BAN.test(part.slice(first.index + first[0].length));
          if (!isLinking(gap) || isAllowed) uses.push("unclear");
          continue;
        }
        const isOrder = verb !== undefined && isLinking(lead.slice(verb.index + verb[0].length));
        const isItem = isLinking(lead) && (/\d/.test(part) || isLinking(rest));
        if (!isOrder && isItem && !/\d/.test(part) && listed) {
          if (listed === "unclear") uses.push("unclear");
          continue;
        }
        const isCueVerb =
          CUE_VERB.test(token.text) &&
          !VARIETY.has(tokens[at - 1]?.stem ?? "") &&
          core.length === 1;
        uses.push((isOrder || isItem) && !isCueVerb ? "done" : "unclear");
      }
      const last = cues.at(-1);
      if (last) {
        const object = part.slice(last.index + last[0].length).trim();
        // "Avoid rounding your back, squats" doesn't make squats part of what to avoid.
        const isManner = object.split(/\s+/).length > 4 || /\byour\b/.test(object);
        listed = isManner ? "unclear" : last[1] ? "ban" : "comparison";
      } else if (verbs.length) listed = null;
    }
  }
  return uses;
}

const EXERCISE_EQUIPMENT_PATTERNS: [EquipmentCategory, RegExp][] = [
  ["barbell", /\b(barbells?|bb|ez[- ]bars?|trap bars?|hex bars?)\b/i],
  ["dumbbell", /\b(dumbbells?|dbs?|kettlebells?|kbs?)\b/i],
  ["band", /\b(resistance bands?|banded|mini[- ]bands?|band pulls?|band[- ]assisted)\b/i],
  ["cable", /\b(cables?|pulleys?|rope pushdowns?)\b/i],
  [
    "machine",
    /\b(machines?|leg press|leg extensions?|leg curls?|hack squats?|pec deck|lat pulldowns?|seated row machines?|chest press machines?|smith machines?|assisted pull[- ]ups?)\b/i,
  ],
];

/**
 * Hops, bounds, leaps, drops and rope skipping: jumping under other names. "Bike, skip if sore",
 * "skip the last set", "no hopping", "hop on the bike", hip-hop and yoga's bound angle pose aren't.
 */
const HOPPING = new RegExp(
  String.raw`(?<!\b(?:no|non|not|don['’]?t|never|without|avoid(?:ing)?|instead of|rather than)[- ](?:(?:[\w-]+,? ){1,3}or )?)\b(?:` +
    [
      String.raw`(?<!\bhip[- ])hop(?:s|ping)?(?![- ]free\b)` +
        String.raw`(?! (?:back )?(?:on|onto|off|in|into) (?:(?:the|a|an|your) )?(?:[\w-]+ )?(?:bike|cycle|treadmill|rower|elliptical|cross[- ]?trainer|machine|stepper|pool|shower|scales?)\b)`,
      String.raw`hopscotch|pogos?|leap(?:s|ing)?|bounding`,
      String.raw`(?<!\btime[- ])bounds?(?! (?:\w+ ){0,2}(?:angle|pose|lotus)\b)`,
      String.raw`depth[- ]?drops?|(?:single|double|triple)[- ]?unders?|speed[- ]ropes?`,
      String.raw`(?:jump|skip)rop(?:es?|ing)|skip(?=[- ]rop(?:e|ing)\b)`,
      // The movement, not leaving something out: "rope skipping", "skipping 2 min", "A-skips".
      String.raw`(?:skipping|skips)(?! (?:the|any|this|that|it)\b)(?!(?<=, \w+) (?:if|when)\b)`,
      String.raw`(?<=\b(?:rope|power|high|knees?|[abc])[- ])skip`,
      // "Skip" alone may be either, so it has to start the text, maybe after "3 x 5", or come with
      // how to do it.
      String.raw`(?<=^[\s\d.)x×*•-]{0,12}|\b(?:light|easy|gentle|slow|fast|quick|forward|backward|lateral|side|min|mins|minutes?|s|secs?|seconds?|and|or|then)[- ])skip` +
        String.raw`(?! (?:if|when|unless|the|any|all|this|that|these|those|it|your|today|as|entirely|to (?:the|step|next))\b| (?:(?:a|an|one|last|next|first|final|second|third|extra) )+(?:\w+ )?(?:sets?|rounds?|reps?|exercises?|days?|sessions?)\b)`,
      String.raw`skip(?= (?:for (?:\d|an?\b|one\b)|in place\b|on the spot\b|(?:for|back)wards?\b))`,
    ].join("|") +
    String.raw`)\b`,
  "i",
);

/** The barbell lifts that load the spine most, by names that can't mean a lighter one. */
const HEAVY_AXIAL_LIFT =
  /\b(back[- ]squats?|(barbell|bb)[- ](squats?|dead[- ]?lifts?)|conventional dead[- ]?lifts?)\b|^\s*squats? \(barbell\)/i;

/** A deadlift is the barbell one unless its name says otherwise, as in "Romanian deadlift". */
const DEADLIFT = /\bdead[- ]?lifts?\b/i;
const OTHER_DEADLIFT =
  /\b(romanian|rdls?|sumo|stiff|straight[- ]leg(ged)?|(single|one|1)[- ](leg(ged)?|arm)|unilateral|b[- ]stance|(split|staggered)[- ]stance|kickstand|suitcase|(trap|hex)[- ]?bar|dumbbells?|dbs?|kettlebells?|kbs?|bands?|banded|cables?|landmine|machine|sandbag|backpack|rucksack|medicine ball|jugs?|body[- ]?weight|dowel|pvc|pattern|drill|stretch(es)?)\b/i;

const isHeavyAxialLift = (name: string): boolean =>
  HEAVY_AXIAL_LIFT.test(name) || (DEADLIFT.test(name) && !OTHER_DEADLIFT.test(name));

const FLAG_FORBIDDEN_EXERCISES: [string, RegExp, string][] = [
  [
    "knee",
    /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|jump squats?|jumping lunges?)\b/i,
    "knee restriction (no jumping/plyometrics)",
  ],
  ["knee", HOPPING, "knee restriction (no jumping/plyometrics)"],
  [
    "ankle",
    /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|jump squats?)\b/i,
    "ankle restriction (no jumping/plyometrics)",
  ],
  ["ankle", HOPPING, "ankle restriction (no jumping/plyometrics)"],
  [
    "shoulder",
    /\b(behind[- ]the[- ]neck|dips?|upright rows?)\b|^(?!.*\bstretch).*\bbehind[- ]neck\b/i,
    "shoulder restriction (no behind-the-neck press, dips, or upright rows)",
  ],
  [
    "osteoporosis",
    /\b(sit[- ]?ups?|v[- ]?ups?|wood[- ]?chop(s|pers?)?|crunch(es)?|russian twists?|toe touch(es)?)\b/i,
    "osteoporosis restriction (no loaded spinal flexion/twisting)",
  ],
  [
    "elbow_wrist",
    /\b(skull[- ]?crushers?|straight[- ]bar curls?|preacher curls?)\b/i,
    "elbow/wrist restriction (use neutral grips, avoid skull crushers/straight-bar curls)",
  ],
  ["pregnancy", /\bkick[- ]?boxing\b/i, "pregnancy restriction (no contact or fall risk)"],
];

/**
 * Whether an exercise lifts more than a light weight: one its text gives, or an unstated one on a
 * barbell, dumbbell, cable or machine. Bodyweight, band and light therapy work isn't loaded.
 */
function isLoaded({ name, reps, intensity }: ExerciseItem): boolean {
  const loads = [name, reps, intensity].flatMap((text) => parseLoad(text) ?? []);
  if (loads.length) return loads.some(({ value, unit }) => value > REST_DAY_LIGHT_LOAD[unit]);
  return (
    isHeavyAxialLift(name) ||
    EXERCISE_EQUIPMENT_PATTERNS.some(([kind, pattern]) => kind !== "band" && pattern.test(name))
  );
}

interface SafetyContext {
  trainingDay: boolean;
  flags: string[];
  recent: RecentDay[];
  recovery?: "reduced" | "recovery";
  past?: LoadHistory;
}

/** Validates a generated workout against OT/PT and injury restrictions, equipment, time, and safety guardrails. */
export function checkWorkoutSafety(
  profile: Profile,
  plan: WorkoutPlan,
  ctx: SafetyContext,
): string[] {
  return inspectWorkout(profile, plan, ctx).problems;
}

/**
 * The problems checkWorkoutSafety finds, cautions for the person about restrictions an exercise's
 * name can't show were kept ("no squats below parallel"), and whether any problem breaks an injury,
 * clinician or intensity (RPE or load) limit, rather than only time, equipment or number of sets.
 */
export function inspectWorkout(
  profile: Profile,
  plan: WorkoutPlan,
  ctx: SafetyContext,
): { problems: string[]; cautions: string[]; unsafe: boolean } {
  const problems: string[] = [];
  const cautions: string[] = [];
  let unsafe = false;
  const breaksLimit = (problem: string) => {
    unsafe = true;
    problems.push(problem);
  };
  const guardrails = workoutGuardrails(
    profile,
    ctx.flags,
    ctx.recent,
    ctx.recovery,
    ctx.trainingDay,
    ctx.past,
  );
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
  if (totalSets > guardrails.maxTotalSets) {
    const limit = guardrails.restDay
      ? `rest-day limit (${guardrails.maxTotalSets} sets)`
      : `time/volume limit (${guardrails.maxTotalSets} sets for ${minutes} min)`;
    problems.push(`total working sets (${totalSets}) exceeds ${limit}`);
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
  const restrictions = [...therapies.map((t) => t.clinicianRestrictions), profile.injuries].flatMap(
    (notes) => parseRestrictions(notes ?? ""),
  );

  const movementNames = [...allExercises.map((e) => e.name), ...plan.warmup, ...plan.cooldown];
  for (const name of movementNames) {
    for (const { text, movements } of restrictions) {
      if (movements.some(({ words }) => matchesKeywords(name, words))) {
        breaksLimit(`breaks clinician/injury restriction ("${text}"): "${name}"`);
      }
    }
    for (const [flag, pattern, reason] of FLAG_FORBIDDEN_EXERCISES) {
      if (ctx.flags.includes(flag) && pattern.test(name)) {
        breaksLimit(`breaks ${reason}: "${name}"`);
      }
    }
    if (
      ctx.flags.includes("lower_back") &&
      !profile.doctorCleared &&
      (isHeavyAxialLift(name) || /\bgood[- ]mornings?\b/i.test(name))
    ) {
      breaksLimit(`breaks lower_back restriction (heavy axial loading): "${name}"`);
    }
    if (
      guardrails.clearanceHold &&
      (isHeavyAxialLift(name) ||
        HOPPING.test(name) ||
        /\b(jumps?|jumping|plyo|plyometrics?|burpees?|box jumps?|sprints?|hiit|1rm|cleans?|snatch(es)?)\b/i.test(
          name,
        ))
    ) {
      breaksLimit(`breaks clinician-clearance hold (high-impact/heavy lift): "${name}"`);
    }
    if (guardrails.vigorousHold && VIGOROUS.test(name)) {
      breaksLimit(
        `breaks the limit for diabetes not cleared for vigorous exercise (no sprints, HIIT or max effort): "${name}"`,
      );
    }
  }

  // A condition, depth or surface isn't in a name, so the person is told instead of the model
  // being made to drop a movement the note may allow.
  for (const { text, movements } of restrictions) {
    const unclear = movementNames.filter(
      (name) =>
        !movements.some(({ words }) => matchesKeywords(name, words)) &&
        movements.some(({ qualified }) => qualified && matchesKeywords(name, qualified)),
    );
    if (unclear.length) {
      const names = [...new Set(unclear)].map((name) => `"${name}"`).join(", ");
      cautions.push(
        `Your notes restrict "${text}". The app can't tell from an exercise's name whether that applies, so check before doing ${names}.`,
      );
    }
  }

  // A movement may be named only in an exercise's notes: "Leg circuit", "alternate squats and jumps".
  for (const { text, movements } of restrictions) {
    const unclear = new Set<string>();
    for (const { name, notes } of allExercises) {
      const inName = movements.some(
        ({ words, qualified }) =>
          matchesKeywords(name, words) || (qualified && matchesKeywords(name, qualified)),
      );
      if (inName || !notes) continue;
      if (movements.some(({ words }) => movementInNotes(notes, words) === "done")) {
        breaksLimit(
          `breaks clinician/injury restriction ("${text}"): the notes of "${name}" include it`,
        );
      } else if (
        movements.some(
          ({ words, qualified }) =>
            movementInNotes(notes, words) ?? (qualified && movementInNotes(notes, qualified)),
        )
      ) {
        unclear.add(`"${name}"`);
      }
    }
    if (unclear.size) {
      cautions.push(
        `Your notes restrict "${text}", and the instructions for ${[...unclear].join(", ")} mention it. Check them before you start, and leave out anything your notes rule out.`,
      );
    }
  }

  // 4. Safety guardrails: rest days, progression bounds, deloads, clearance holds
  const main = new Set(plan.exercises);
  for (const ex of allExercises) {
    const rpe = parseRpe(ex.intensity);
    const problemsBefore = problems.length;
    const needsRpe = main.has(ex) || isLoaded(ex);
    if (ctx.recovery === "reduced" && ctx.trainingDay && needsRpe && rpe === null) {
      breaksLimit(`"${ex.name}" needs an RPE to check the readiness limit`);
    }
    if (guardrails.vigorousHold && rpe === null && !VIGOROUS.test(ex.name)) {
      if (VIGOROUS.test(ex.intensity)) {
        breaksLimit(
          `"${ex.name}" intensity (${ex.intensity}) exceeds the limit for diabetes not cleared for vigorous exercise (max RPE ${guardrails.maxRpe})`,
        );
      } else if (CONDITIONING.test(`${ex.name} ${ex.intensity}`) || HARD.test(ex.intensity)) {
        breaksLimit(
          `"${ex.name}" needs an RPE to check the limit for diabetes not cleared for vigorous exercise (max RPE ${guardrails.maxRpe})`,
        );
      }
    }
    const key = normalizeExerciseName(ex.name);
    const prev = guardrails.recentLoads.get(key);
    const load = parseLoad(ex.intensity, prev);
    if (guardrails.restDay && rpe === null && load && load.value > REST_DAY_LIGHT_LOAD[load.unit]) {
      breaksLimit(`"${ex.name}" (${ex.intensity}) needs an RPE to check the rest-day limit`);
    }
    // One request for an RPE is enough.
    if (guardrails.medicalCap && problems.length === problemsBefore && effortUnknown(ex)) {
      breaksLimit(
        `"${ex.name}" (${ex.intensity || "no intensity"}) needs an RPE to check the medical limit (max RPE ${guardrails.maxRpe})`,
      );
    }
    if (rpe !== null && rpe > guardrails.maxRpe) {
      const why = guardrails.restDay
        ? `rest-day limit (max RPE ${guardrails.maxRpe})`
        : ctx.recovery
          ? `readiness limit (max RPE ${guardrails.maxRpe})`
          : guardrails.clearanceHold
            ? "clinician-clearance hold (max RPE 6)"
            : guardrails.vigorousHold
              ? `the limit for diabetes not cleared for vigorous exercise (max RPE ${guardrails.maxRpe})`
              : conditionMaxRpe(ctx.flags) === guardrails.maxRpe
                ? `medical condition limit (max RPE ${guardrails.maxRpe})`
                : guardrails.deload
                  ? "deload (max RPE 7)"
                  : `safety guardrail (max RPE ${guardrails.maxRpe})`;
      breaksLimit(`"${ex.name}" intensity (${ex.intensity}) exceeds ${why}`);
    }
    if (ex.sets > guardrails.maxSetsPerExercise) {
      problems.push(
        `"${ex.name}" sets (${ex.sets}) exceeds limit (${guardrails.maxSetsPerExercise} sets)`,
      );
    }
    if (prev && load) {
      const held = holdBaseline(prev, load.unit, guardrails.windowLoads.get(key) ?? []);
      const noIncrease = guardrails.holdOrReduce || guardrails.timeOff;
      if (noIncrease && load.value > loadInUnit(held.value, held.unit, load.unit)) {
        breaksLimit(
          `"${ex.name}" load (${load.value} ${load.unit}) increases over recent (${held.value} ${held.unit}) ${guardrails.holdOrReduce ? "during hold/deload" : "after two weeks or more without training"}`,
        );
      } else if (!noIncrease && load.value > progressionLimit(prev, load.unit)) {
        breaksLimit(
          `"${ex.name}" load (${load.value} ${load.unit}) exceeds progression bound from ${prev.value} ${prev.unit}`,
        );
      }
    }
    // Sets are limited without a load too, as for push-ups, planks and runs.
    const setsBefore = guardrails.recentSets.get(key);
    if (setsBefore === undefined) continue;
    if (guardrails.holdOrReduce && ex.sets > setsBefore) {
      problems.push(
        `"${ex.name}" sets (${ex.sets}) increases over recent (${setsBefore}) during hold/deload`,
      );
    } else if (ex.sets > setsBefore + 2) {
      problems.push(
        `"${ex.name}" sets (${ex.sets}) exceeds progression bound from ${setsBefore} sets`,
      );
    }
  }

  return { problems, cautions, unsafe };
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
