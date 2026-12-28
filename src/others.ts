import { BODY, CONDITIONS, OPERATIONS, SYMPTOMS } from "./denials.ts";

/**
 * Reads mentions of somebody else's condition out of medical notes: "my wife is pregnant", "my
 * friend had knee surgery", "my husband's asthma".
 *
 * A missed condition is worse than a false one, so only a mention whose owner is plain is taken
 * out: the person, the verb, the condition and the word after it. "My wife says I'm pregnant" and
 * "my wife and I are pregnant" match nothing, and words nearby that could bring the person into it
 * ("so did I", "me too", "same as mine") leave the mention in.
 */

/** People whose health says something about the person's own, since it can run in a family. */
const BLOOD =
  "(?:mother|father|mom|mum|mama|dad|parent|(?:half[ -]?)?(?:brother|sister)|sibling|grand\\w+|son|daughter|child|children|kid|baby|uncle|aunt|cousin|niece|nephew|relative)s?";
const UNRELATED =
  "(?:(?:mother|father|sister|brother|son|daughter)s?-in-law|step-?(?:mother|father|mom|mum|dad|brother|sister|son|daughter)s?|" +
  "(?:ex-?)?(?:wife|husband)|spouse|fianc[eé]e?|(?:(?:training|gym|workout|running|business) )?partner|(?:girl|boy)?friend|" +
  "(?:room|flat|house|team)-?mate|co-?worker|colleague|neighbou?r|boss|(?:gym |workout |training |running )?buddy|trainer|coach|dog|cat)s?";
const PERSON = `(?:${UNRELATED}|${BLOOD})\\b`;
const KIND =
  "(?:(?:older|younger|elder|eldest|oldest|youngest|little|big|twin|best|close|late|ex) )?";
const MY = `(?:my|our|the(?= (?:wife|husband|kids?)\\b)) ${KIND}`;
const SPOUSE = "(?:wife|husband|spouse|partner|girlfriend|boyfriend)";
/** "My wife" or "my wife's sister", but not "my husband's wife" or "my mother's daughter". */
const WHOSE = `${MY}(?:${SPOUSE}['’]s ${KIND}(?=${BLOOD}\\b)|${BLOOD}['’]s (?=${SPOUSE}\\b))?(?<person>${PERSON})`;
/** Named without "my", at the start of a clause: "Wife is pregnant". */
const BARE = "(?:wife|husband|girlfriend|boyfriend|partner|sister|brother|friend)";

const COUNT = "(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)";
const HOW_FAR = `(?:(?:about|around|almost|nearly|over) )?${COUNT}(?: (?:and a half|or ${COUNT}))? (?:weeks?|wks?|months?)`;
const ADJECTIVE =
  `(?:(?:heavily|newly|very|${HOW_FAR}) )?(?:pregnant|postpartum|expecting|(?:pre-?)?diabetic|asthmatic|epileptic|hypertensive|arthritic|osteoporotic)|` +
  `${HOW_FAR} along|in (?:her|his|their|the) (?:first|second|third|last|final) trimester`;

const BODY_PART = `(?:${BODY}|(?:left|right) (?:acl|mcl)|acl|mcl|meniscus|rotator cuff|labrum|achilles(?: tendon)?|lumbar dis[ck])`;
const HARM =
  "(?:pains?|aches?|tears?|replacements?|reconstruction|sprains?|strains?|impingement|arthritis)";
const NOUN =
  "(?:(?:an?|the|some|any|her|his|their|two|another|bad|severe|mild|serious|chronic|major|minor|emergency|recent|high|low|gestational|exercise-induced|late-onset|type[ -]?[12]) ){0,4}" +
  `(?:${SYMPTOMS.join("|")}|${CONDITIONS.join("|")}|(?:[\\w-]+ (?:replacement |reconstruction )?)?(?:surger(?:y|ies)|operations?)|${OPERATIONS}|ca?esar[ei]an|` +
  `heart (?:murmurs?|transplant|surgery)|${BODY_PART} ${HARM}|(?:torn|bad|sore|weak|injured|broken|sprained|dislocated|frozen|slipped) ${BODY_PART}|slipped dis[ck]s?)`;
const EVENT =
  "gave birth|faint(?:s|ed)|pass(?:es|ed) out|black(?:s|ed) out|" +
  `(?:hurt|hurts|broke|tore|injured|sprained|twisted|dislocated|replaced) (?:her|his|their) (?:left |right )?${BODY_PART}`;

const ADVERB = "(?:(?:just|recently|currently|now|still|already|once|sadly|again) )?";
const HAS =
  "(?:has|has had|has got|had|got|gets|(?:is|was|are|were) (?:having|getting|recovering from|diagnosed with|scheduled for|waiting for|in for)|" +
  "(?:is )?(?:suffer(?:s|ed|ing)|recovered) (?:from|with)?|needs|needed|developed|lives with|died (?:of|from)|survived)";
const IS = "(?:is|was|got|became)";
const SAYS =
  `(?: ${ADVERB}${IS} ${ADVERB}|['’]s ${ADVERB})(?:${ADJECTIVE})|(?: ${ADVERB}${HAS}|['’]s (?:had|got|having|getting|recovering from)) ${ADVERB}(?!pregnancy)${NOUN}|` +
  // "My kids have asthma". A plain "my wife are" or "my wife have" isn't about her alone.
  ` ${ADVERB}(?:(?<=s )(?:have|are|were) )(?:${ADJECTIVE}|(?!pregnancy)${NOUN})| ${ADVERB}(?:${EVENT})`;
const MORE = `(?: (?:and|or) (?:(?:has|is) ${ADVERB})?(?:${ADJECTIVE}|(?!pregnancy)${NOUN}))*`;

/**
 * What may follow the condition. Another noun can make it something else, or the person's own: "my
 * coach has a pregnancy program", "I use my wife's asthma inhaler".
 */
const NEXT =
  "(?= ?(?:[.,;!)\\n]|$)| [-–—] | (?:and|or|but|so|in|on|at|since|last|this|next|from|after|before|during|with|which|who|that|because|while|when|again|now|as|due|" +
  "an?|another|twins|triplets|the|our|my|her|his|their|she|he|they|i|we|yesterday|today|recently|right|at|for(?! (?:me|my|us)\\b)|ago|\\d+|is|was|will|has|went|makes|means|starts?|twice|once|years?|coming|also|though|until)\\b)";

/** Where a clause can start, and so what somebody else has. */
const CLAUSE_START =
  "(?<=(?:^|[.,;:!?\\n(]| [-–—]|\\b(?:and|but|so|because|since|as|while|now that|though|although|think|know|said|says|that))(?: ?[-–*•])? ?)";

const OTHERS = new RegExp(
  [
    `${CLAUSE_START}(?:${WHOSE}|(?<bare>${BARE})|(?<pronoun>she|he))(?: (?<name>(?!(?:just|recently|currently|now|still|already|once|sadly|again|is|was|has|had|got|gets)\\b)[a-z]{2,20}))?(?<said>(?:${SAYS})${MORE})`,
    `\\b${WHOSE},? who(?<whoSaid>(?:${SAYS})${MORE})`,
    `\\b${WHOSE}['’]s (?<own>(?:pregnant|${NOUN})${MORE})`,
    `\\b${WHOSE} (?:after|during|through|since|following|with) (?<after>(?:her|his|their) ${NOUN})`,
    `\\b(?:my|our) (?<attribute>${ADJECTIVE}) (?<person>${PERSON})`,
  ]
    // Each alternative needs its own names for the person.
    .map((form, i) => `(?:${form.replaceAll("(?<person>", `(?<person${i}>`)})`)
    .join("|"),
  "gi",
);
const OTHERS_NEXT = new RegExp(`^${NEXT}`, "i");

const END = "(?= ?(?:[.,;!?)\\n]|$))";
const I_AM =
  "(?:am|do|did|have|had|was|got|will|might|may|could|(?:will|might|may|could) (?:be|have)|(?:think|hope) i (?:am|do|have))";
/** Words in the same or the next sentence that can bring the person into it: "so did I", "me too". */
const ME_TOO = new RegExp(
  "\\b(?:" +
    [
      "same|mine|myself|likewise|as well|similar\\w*|carrying|surrogate",
      `too${END}|also${END}|also me`,
      "both (?:of us|me|my|i)|(?:we|us) both|we are both|we['’]re both",
      `(?:so|as|nor|neither) ${I_AM} (?:i|we)|(?:am|do|did|have|had|was) i\\b`,
      "(?<!un)like (?:me|i|us|my)|than (?:me|i)|(?:before|after|besides|alongside) me|not (?:just|only)",
      `(?:and|or|&|but|then|now) (?:so |also |maybe )?(?:me|i|us)${END}|(?:it|that)(?:['’]?s| is) me`,
      `(?:i|we)(?:['’]ve)?(?: also| both)? ${I_AM}(?: (?:now|it|one|that|them|this))?${END}|(?:i|we)(?:['’](?:m|re|ve))${END}`,
      "my (?:own|turn|due date)|i (?:have|had|get|got)(?: [\\w-]+){0,3} (?:attacks?|symptoms|episodes|spells|flare-?ups)",
      "(?:i|we)(?:['’]ve)?(?: also)? (?:have|had|got|caught|inherited|need|needed) (?:it|one|that|them|this)",
      `i(?:['’]m| am)(?: \\w+)? (?:${COUNT} (?:weeks?|wks?|months?)|due|expecting|having|getting|scheduled|next|the one)`,
    ].join("|") +
    ")\\b",
  "i",
);
/** The same right after a comma, or in the condition's own clause: "my wife has asthma, me". */
const OR_ME = new RegExp(
  `^(?: ?[,;.] ?(?:me|i)${END}|(?: (?!(?:and|or|so|but|while|because|which|with)\\b)[\\w'’-]+){0,6} (?:me|i|my(?! (?:[\\w-]+ )?(?:baby|child|kid|twins|son|daughter)))\\b)`,
  "i",
);
/** Before "my father's asthma", what makes it the person's: "I have my father's asthma". */
const TAKES_AFTER = /\b(?:have|had|got|get|inherited|shares?|as) $/i;
/** "Me and my wife had ...", where the verb is about both. */
const TOGETHER = new RegExp(
  `\\b(?:i|me|myself|mine|us|(?:my|our) ${KIND}${PERSON}),?(?: and| &)? ?$`,
  "i",
);
/** Notes that somebody writes for the person: "filling this in for my wife". */
const ON_BEHALF = new RegExp(
  `\\b(?:on behalf of|fill\\w* (?:this|it|in|out)(?: (?:in|out))? for|(?:profile|plan|account|app|this)(?: is|['’]s)? for) (?:her|him|(?:my |our )?${PERSON}(?!['’]))`,
  "i",
);
const ONLY_BLOOD = new RegExp(`^${BLOOD}$`, "i");
const A_CHILD = /^(?:son|daughter|child|children|kid|baby|twin)s?$/i;

/** What stands in for the condition, so that the words around it still read the same. */
const STAND_IN = "unwell";

/**
 * The text without conditions that are plainly somebody else's. With `keepFamily`, a blood
 * relative's stay, for conditions that run in families.
 */
export function withoutOthers(notes: string, keepFamily = false): string {
  const text = notes.replace(/\r\n?/g, "\n").replace(/[^\S\n\t]+/g, " ");
  if (ON_BEHALF.test(text)) return notes;
  let kept = "";
  let read = 0;
  /** The last person whose condition was taken out, whom a "she" or "he" soon after means. */
  let last: { end: number; person: string } | null = null;
  for (const match of text.matchAll(OTHERS)) {
    const groups = match.groups ?? {};
    const end = match.index + match[0].length;
    const { name, pronoun, bare, own } = groups;
    const said = groups.said ?? groups.whoSaid ?? own ?? groups.after ?? groups.attribute ?? "";
    let person =
      bare ??
      groups.person0 ??
      groups.person1 ??
      groups.person2 ??
      groups.person3 ??
      groups.person4;
    if (pronoun) {
      const between = last ? text.slice(last.end, match.index) : "";
      // At most one end of a sentence between them, and nobody else.
      if (!last || !/^[^.;!?\n]{0,60}[.,;!?\n]? ?(?:and )?$/.test(between)) continue;
      if (/\b(?:patient|pt|client|i|me|my)\b/i.test(between)) continue;
      person = last.person;
    }
    // "My wife Anna is", but not "my wife thinks is".
    if (!person || (name && !/^[A-Z][a-z]+$/.test(name))) continue;
    if (keepFamily && ONLY_BLOOD.test(person)) continue;
    // "Since my daughter's pregnancy" can be the one she was born from.
    if (
      own &&
      A_CHILD.test(person) &&
      !/^pregnant/i.test(own) &&
      /pregnan|surg|operat|sect|caes|ces/i.test(own)
    ) {
      continue;
    }
    // "Our baby is 20 weeks along" is about the pregnancy itself.
    if (A_CHILD.test(person) && /\b(?:along|trimester)$/i.test(said)) continue;
    const before = text.slice(Math.max(0, match.index - 200), match.index);
    const after = text.slice(end, end + 400);
    if (groups.attribute === undefined && !OTHERS_NEXT.test(after)) continue;
    const sentenceBefore = /[^.;!?\n]*$/.exec(before)?.[0] ?? "";
    const nearby = /^[^.;!?\n]*(?:[.;!?\n]+[^.;!?\n]*)?/.exec(after)?.[0] ?? "";
    if (ME_TOO.test(`${sentenceBefore} ; ${match[0]}${nearby}`) || OR_ME.test(after)) continue;
    if (groups.said !== undefined && TOGETHER.test(sentenceBefore)) continue;
    if (own && TAKES_AFTER.test(before)) continue;
    const from = match.index + match[0].lastIndexOf(said);
    kept += `${text.slice(read, from)} ${STAND_IN}`;
    read = from + said.length;
    last = { end: read, person };
  }
  return last ? kept + text.slice(read) : notes;
}
