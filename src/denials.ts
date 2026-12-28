/**
 * Reads plain denials out of medical notes: "no surgery", "denies chest pain", "never had a heart
 * attack", "no heart disease, diabetes or surgery", "Stroke: none".
 *
 * A missed condition is worse than a false one, so only what is recognised from start to end counts
 * as a denial: the "no", every item after it, and the end of the clause. Anything else, and any
 * word nearby that could take the denial back ("yet", "at rest", "but", "scheduled"), leaves the
 * mention in the text.
 */

export const BODY =
  "(?:(?:lower|upper|left|right|low) )?(?:knee|shoulder|back|spine|spinal|hip|wrist|elbow|ankle|foot|hand|neck|joint)s?";
/** What can be wrong with something. */
const TROUBLE = "(?:disease|condition|problem|issue|trouble|disorder)s?";

/** How a person feels. An earlier or a recent one is no denial of one now, or the reverse. */
export const SYMPTOMS = [
  "(?:chest|heart) (?:pains?|tightness|pressure|discomfort)",
  "pain in (?:my |the )?chest",
  `${BODY} (?:pains?|injur(?:y|ies)|${TROUBLE})`,
  "palpitations|shortness of breath|dizziness|dizzy spells|headaches",
];

/** What a person has or once had, so "no previous ..." denies it too. */
export const CONDITIONS = [
  `(?:heart|cardiac|cardiovascular|coronary(?: artery)?) (?:${TROUBLE}|attacks?|failure|events?)`,
  "angina|arrhythmias?|atrial fibrillation|a-?fib|cardiomyopathy|pacemaker|stents?",
  "high (?:blood[ -]pressure|bp)|hypertension",
  "(?:mini-?)?strokes?|tias?|(?:(?:brain|cerebral|aortic) )?aneurysms?",
  "seizures?|epilepsy|faint(?:ing)?(?: (?:spells?|episodes?))?|blackouts?|(?:loss of|losing) consciousness|passing out|syncope",
  // GDM is gestational diabetes, and "No GDM, type 2" has another kind.
  "(?:pre-?)?diabetes|gdm(?! ?[,(] ?(?:type|t[12]))|pre-?eclampsia|asthma|osteoporosis|osteopenia|(?:osteo|rheumatoid )?arthritis",
  "concussions?|tbi|(?:traumatic )?brain injur(?:y|ies)|head (?:injur(?:y|ies)|trauma)",
  "sciatica|scoliosis|hernias?|herniated dis[ck]s?|tend[io]nitis",
  "(?:kidney|renal|liver|lung|thyroid) (?:disease|failure|problems?|issues?)|ckd",
  // Named in the same lists, and nothing to train around by themselves.
  "(?:(?:food|drug) )?allergies|medications?|meds|injur(?:y|ies)|illness(?:es)?|cancer|high cholesterol|blood clots",
  "pregnancy|(?:(?:other|medical|health|chronic) ){1,2}(?:conditions?|problems?|issues?|illness(?:es)?)",
];
export const OPERATIONS = `(?:(?:${BODY}|heart|cardiac) )?(?:surger(?:y|ies)|operations?)|c-?[ -]?sections?`;

const HISTORY_OF = "(?:(?:(?:personal|medical|past|prior|previous) )*(?:history|hx) of )?";
const ITEM = new RegExp(
  `(?:(?:any|known|a|an) )*${HISTORY_OF}(?:(?:any|a|an) )?(?:${SYMPTOMS.join("|")}|` +
    `(?:(?:past|prior|previous) )?(?:${CONDITIONS.join("|")})|(?:(?:past|prior|previous|recent) )*(?:${OPERATIONS}))(?![\\w-])`,
  "iy",
);

/** The same as adjectives: "not diabetic or asthmatic". */
const ADJECTIVE =
  /(?:(?:pre-?)?diabetic|asthmatic|epileptic|hypertensive|arthritic|osteoporotic|postpartum)(?![\w-])/iy;

const SUBJECT = "(?:(?:i|he|she|they|patient|pt|the patient) )?";
const NO = [
  `${SUBJECT}(?:(?:have|has|there (?:is|are)|there['’]s|i['’]ve(?: had)?) )?no`,
  // "Denied surgery" may be an insurer's answer.
  `${SUBJECT}(?:den(?:y|ies)|denied(?! (?:\\w+ ){0,3}(?:surg|oper|c-?[ -]?sec)))(?: having)?`,
  `(?:${SUBJECT}(?:(?:have|has) )?|i['’]ve )never (?:had|suffered|experienced)`,
  `${SUBJECT}(?:do|does)(?: not|n['’]?t) have`,
].join("|");
const NOT = `${SUBJECT}(?:(?:am|is|i['’]m|he['’]s|she['’]s) )?(?:not|isn['’]?t)`;

const SAYS_NO = new RegExp(`(?:${NO}) `, "iy");
const SAYS_NOT = new RegExp(`(?:${NOT}) `, "iy");

/** Where a clause can start, and so a denial. */
const CLAUSE_START = /(?:[.;!\n(]|, and|,| and| [-–—]|^)(?: ?[-–*•])? ?/gi;
/** The end of a clause. A colon or question mark is left out: "no surgery: false". */
const CLAUSE_END = new RegExp(
  `(?: (?:at all|whatsoever|ever))?(?= ?(?:[.,;!)\\n]|$)| [-–—] | and (?:${NO}|${NOT}) )`,
  "iy",
);
/** An answer on a form: "Heart disease: no", "Stroke or seizures? None". */
const ANSWER =
  /(?: ?[:?=]| [-–—]) ?(?:no|none|nil|never|negative|n\/a|denie[sd])(?= ?(?:[.,;!\n]|$))/iy;
/**
 * After the first item, a list whose end wasn't understood, as in "no surgery, birth or stent
 * issues".
 */
const OPEN_LIST = /(?:, ?(?!i )[\w-]+(?: (?!n?or )[\w-]+){0,2}){1,12},? n?or\b/iy;
const OR = /,? (?:or|nor) (?:(?:any|no) other )?/iy;
const COMMA = /, ?/y;
const MAX_ITEMS = 12;

/** Where a sticky pattern that matches at `from` ends, or -1. */
function endOf(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/**
 * The end of one item, or of a list that "or" or "nor" closes, or -1. In "no allergies, asthma" the
 * asthma may be another note, so without the "or" only the first item is denied.
 */
function endOfList(item: RegExp, text: string, from: number): number {
  const first = endOf(item, text, from);
  let closed = -1;
  let end = first;
  for (let count = 1; end >= 0 && count < MAX_ITEMS; count++) {
    const or = endOf(OR, text, end);
    const next = or >= 0 || closed >= 0 ? or : endOf(COMMA, text, end);
    end = next < 0 ? -1 : endOf(item, text, next);
    if (or >= 0 && end >= 0) closed = end;
  }
  if (closed >= 0) return closed;
  return first >= 0 && endOf(OPEN_LIST, text, first) >= 0 ? -1 : first;
}

/** Where the denial that starts at `from` ends, and whether it is an answer; null if there is none. */
function readDenial(text: string, from: number): { end: number; answer: boolean } | null {
  for (const [says, item] of [
    [SAYS_NO, ITEM],
    [SAYS_NOT, ADJECTIVE],
  ] as const) {
    const start = endOf(says, text, from);
    const listEnd = start < 0 ? -1 : endOfList(item, text, start);
    const end = listEnd < 0 ? -1 : endOf(CLAUSE_END, text, listEnd);
    if (end >= 0) return { end, answer: false };
  }
  const listEnd = endOfList(ITEM, text, from);
  const end = listEnd < 0 ? -1 : endOf(ANSWER, text, listEnd);
  return end < 0 ? null : { end, answer: true };
}

/** Anywhere in the sentence, these can take a denial back or limit it. */
const DOUBT = new RegExp(
  "\\b(?:yet|until|till?|since|unless|except\\w*|but|though|although|however|only|just|apart from|other than|besides|" +
    "schedul\\w*|plan(?:ned|ning)?|book(?:ed|ing)|upcoming|await\\w*|waiting|soon|tomorrow|tonight|(?:mon|tues|wednes|thurs|fri|satur|sun)day|" +
    "if|when(?:ever)?|while|whether|at rest|sometimes|occasional\\w*|usually|mostly|any ?more|no longer|" +
    "controlled|managed|treated|due (?:in|on|for|to)|late|missed|overdue|" +
    "maybe|perhaps|possibl[ey]|probably|might|may be|could|unsure|sure|certain|think|guess|hop(?:e|ing)|hopefully|suspect\\w*|suppos\\w*|" +
    "don['’]?t know|(?:not|never|un)[ -]?(?:diagnosed|tested|checked)|as far as|afaik|aware|told|says?|said|claims?|wish|pretend\\w*|wrong|untrue|false|not true|lie|used to|stairs|exertion|hurts?|worse|hard|flares?|brings?|triggers?|causes?)\\b",
  "i",
);
/** What starts the words right after a denial when they go on about it: "no surgery, it's in May". */
const GOES_ON =
  "(?:it|they|that|this|these|those|one|some|or|yes|on|at|in|for|from|to|with|without|under|after|before|during|because|thanks|due|happen\\w*|comes?|came|now|then|again|still|today|last|next|recently|\\d+ (?:days?|weeks?|months?|years?)(?! old))\\b";
const GOES_ON_IN_SENTENCE = new RegExp(
  `^ ?(?:[,)!]|[-–—] ) ?\\(?(?:${GOES_ON}|(?:was|were|had|has|have|got|takes?|taking|started|stopped)\\b)`,
  "i",
);
const NEXT_SENTENCE = new RegExp(
  "^[ \\n]*(?:[-*•] ?)?\\(?(?:(?:yet|but|except|only|just|unless|until|though|although|however|when|while|if|since|sometimes|apart|other than|besides|scheduled|planned|booked|used to|not (?:yet|true|sure))\\b|" +
    "[^.;!\\n]*\\b(?:brings?|triggers?|causes?) (?:it|them|that)\\b|" +
    `${GOES_ON})`,
  "i",
);
/** The end of a line or clause that the next words belong to: "not cleared after\nsurgery: no". */
const RUNS_ON =
  /\b(?:after|before|since|of|from|for|with|without|about|and|or|nor|if|when|while|at|on|in|to|by|my|the|a|an|is|not|(?<![:?=–—-] ?)no|than|until|whether|that)[ \n]*(?:[-*•] ?)?$/i;
/** A long line with no end mark, which a small letter on the next line carries on. */
const WRAPPED = /[^\n]{40,}[^.:;!?\n]\n$/;
/** What limits a denial after it: "on beta blockers, no chest pain", "at rest: ...". */
const LIMITED_BEFORE =
  /^ ?(?:[-*•] ?)?(?:on|at|in|with|without|under|after|before|during|by|for|now|today|currently|once|as|thanks|because|last|this|stopped|resting)\b/i;
/** A heading that turns its answers around: "Have you recovered from:", "Cleared after:". */
const TURNED_HEADING =
  /\b(?:recover|clear|resolv|heal|control|treat|absen|exclu|rule|deny|denie|unknown|untrue)[^\n]*[:?] ?\n/i;
/** An operation still to come, wherever the notes say so. */
const OPERATION_AHEAD =
  /\b(?:schedul|upcoming|planned|booked|await|waiting|pre-?op|surgeon|surgical|operat(?:e|ing)|replace|reconstruct|arthroscop|postpone|refer)/i;
const OPERATION = /surger|operation|section/i;
/** The part an operation was denied for, which may still be a problem: "no knee surgery". */
const OPERATED_PART = new RegExp(`(${BODY}|heart|cardiac) (?:surger|operation)`, "gi");

/** Whether the words around a denial undo it. */
function isDoubtful(denial: string, answer: boolean, before: string, after: string): boolean {
  const sentenceBefore = /[^.;!\n]*$/.exec(before)?.[0] ?? "";
  const sentenceAfter = after.slice(0, 400).split(/[.;!\n]/, 1)[0] ?? "";
  const next = after.slice(sentenceAfter.length, sentenceAfter.length + 60);
  return (
    DOUBT.test(`${sentenceBefore} ; ${sentenceAfter}`) ||
    LIMITED_BEFORE.test(sentenceBefore) ||
    GOES_ON_IN_SENTENCE.test(sentenceAfter) ||
    NEXT_SENTENCE.test(next.replace(/^[.;!]+/, "")) ||
    RUNS_ON.test(before.slice(-30).replace(/, and $| and $/i, "")) ||
    TURNED_HEADING.test(before.slice(-300)) ||
    // The first test only saves time: WRAPPED is slow to rule out in a long line.
    (before.endsWith("\n") && WRAPPED.test(before) && /^[a-z]/.test(denial)) ||
    // An answer belongs to all the words before it: "Cleared after stroke, surgery: no".
    (answer &&
      /,(?: and)? ?$|[^\s] (?:[–—-]|and) $/.test(before) &&
      !/: ?\w+, ?$/.test(sentenceBefore))
  );
}

/** The text without its plainly denied conditions, so any mention left is one to plan around. */
export function withoutDenials(notes: string): string {
  // A tab may part two columns, so "Smoker no\tHeart disease" isn't "no heart disease".
  const text = notes
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, (space) => (space.includes("\t") ? " | " : " "));
  const operationAhead = OPERATION_AHEAD.test(text);
  let kept = "";
  let read = 0;
  for (const start of text.matchAll(CLAUSE_START)) {
    const from = start.index + start[0].length;
    const found = from < read ? null : readDenial(text, from);
    if (!found) continue;
    const denial = text.slice(from, found.end);
    if (operationAhead && OPERATION.test(denial)) continue;
    const before = text.slice(Math.max(0, from - 400), from);
    if (isDoubtful(denial, found.answer, before, text.slice(found.end, found.end + 460))) continue;
    const parts = [...denial.matchAll(OPERATED_PART)].map((match) => `${match[1] ?? ""} `);
    kept += `${text.slice(read, from)}${parts.join("")};`;
    read = found.end;
  }
  return kept + text.slice(read);
}

/**
 * Treatment, a procedure or a reading that says a condition is there even when the notes say "no
 * seizures" or "no heart disease".
 */
const HEART_DRUGS =
  "\\w+(?:pril|sartan|olol|dipine)|nitro\\w*|warfarin|apixaban|eliquis|xarelto|rivaroxaban|clopidogrel|plavix|digoxin|amiodarone|furosemide|lasix|hydrochlorothiazide|spironolactone|blood thinners?|beta[ -]?blockers?|(?:blood[ -]pressure|bp|heart) (?:meds?|medications?|medicines?|pills?|tablets?)";
const SEIZURE_DRUGS =
  "keppra|levetiracetam|lamotrigine|lamictal|depakote|valpro\\w*|carbamazepine|tegretol|phenytoin|dilantin|topiramate|anti-?(?:seizure|epileptic|convuls)\\w*";
const sign = (words: string): RegExp => new RegExp(`\\b(?:${words})\\b`, "i");
export const SIGNS_OF: Record<string, RegExp> = {
  heart_condition: sign(
    `${HEART_DRUGS}|bypass|valves?|murmurs?|ablation|angioplasty|irregular (?:heart\\w*|pulse|rhythm)`,
  ),
  hypertension: sign(`${HEART_DRUGS}|(?:1[4-9]|2\\d)\\d ?(?:/|over) ?\\d{2,3}`),
  stroke_or_aneurysm: sign(HEART_DRUGS),
  seizure_or_fainting: sign(SEIZURE_DRUGS),
  diabetes: sign(
    "metformin|insulin|\\w+gliptin|\\w+gliflozin|glipizide|gliclazide|ozempic|semaglutide|a1c[^\\w\\n]*(?:is |of |was )?(?:6\\.[5-9]|[7-9]|1\\d)",
  ),
  asthma: sign("inhalers?|albuterol|salbutamol|ventolin|montelukast"),
};
