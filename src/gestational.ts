/**
 * Reads gestational diabetes out of medical notes. Someone who has it is pregnant now, even when
 * the notes never say so.
 *
 * A missed pregnancy is worse than a false one, so a mention counts as a current one unless it is
 * plainly past ("had GDM in 2019"), denied ("negative for GDM") or in the family. What `others.ts`
 * takes out never gets here.
 */

const NAME =
  "(?:gest(?:ational|ation|\\.)?[\\s-]*(?:diabet\\w*|dm\\b)|gdm(?:a[12])?\\b|g\\.d\\.m\\b\\.?|" +
  "diabetes(?: mellitus)? of pregnancy|pregnancy(?:[ -](?:induced|related))?[ -]diabetes)(?: mellitus\\b)?";
/** Every spelling, one with its short form beside it, and "diabetes (gestational)". */
const NAMES = new RegExp(
  `\\b(?:${NAME}(?: ?[(/] ?${NAME}\\)?)?|diabetes(?: mellitus| type)? ?[(:,–-] ?gestational\\b(?:\\)|(?= ?(?:[.,;\\n]|$))))`,
  "gi",
);

/**
 * The text with every spelling as "GDM", the one the rest reads. It is the shortest, so that long
 * notes only get shorter and stay quick to read.
 */
export const nameGestationalDiabetes = (text: string): string => text.replace(NAMES, "GDM");

const EARLIER = "(?:last|previous|prior|past|earlier|both|all)(?: of)?(?: my| the)?(?: \\w+)?";
const NTH = "(?:first|second|third|fourth|1st|2nd|3rd|4th|only|each|every|two|three)";
/** The pregnancy it was in, which goes with a past mention: "in my last pregnancy". */
const ANY_PREGNANCY =
  `(?:in|with|during|through) (?:my |the |a |her )?(?:(?:${EARLIER}|${NTH}) )?pregnanc(?:y|ies)\\b|` +
  "(?:when|while) (?:i was |she was )?pregnant\\b(?: with (?:my|our|her) (?:(?:first|second|third|last|older|oldest|younger|youngest) )?[a-z]+\\b)?";

const KIND =
  "(?:(?:an?|mild|bad|severe|borderline|(?:diet|insulin|well)[ -]controlled|pre-?eclampsia and|(?:high blood pressure|hypertension) and) )*";
/** Right before a past one. "I've had it" may be going on, and "medical history: ..." may too. */
const PAST_BEFORE = new RegExp(
  `(?:\\b(?:in|with|during) (?:my |a |her )?(?:${EARLIER}|${NTH}) pregnanc(?:y|ies),? (?:i |she )?)?(?:` +
    [
      "(?<!\\b(?:have|has|just|recently|(?:if|whether)(?: i| she)?) |['’]?ve |['’]s )\\bhad",
      "\\b(?:used to have|no longer (?:have|has)|previous|prior|past|former|previously(?: had| diagnosed with)?|pmh of)",
      "(?<!\\bfamily (?:medical |health )?)\\b(?:history|hx) of(?: (?!(?:i|my|now|have|has|with)\\b)[\\w-]+){1,3} and",
      "(?<!\\bfamily (?:medical |health )?)\\b(?:(?:history|hx) of|hx)|\\bh\\/o",
    ].join("|") +
    `) ${KIND}$`,
  "i",
);
const END = "(?= ?(?:[.,;!()\\n]|$)| [-–—] )";
/** What may follow "had it". Anything else can make it a current one: "had GDM confirmed". */
const PAST_GOES_ON = new RegExp(
  `^(?: (?:history|hx))?(?:${END}| (?:in|with|during|through|when|while|after|before|and|or|but|so|twice|once|both|last (?:year|time)|(?:a|\\d+|one|two|three|four|five|six|seven|eight|nine|ten|many|some|several|a few) years? ago|years ago|as)\\b)`,
  "i",
);
/** What makes a mention past by itself. */
const PAST_AFTER = new RegExp(
  `^(?: ?[(,–-])? ?(?:(?:history|hx|previously|in the past|(?:over |about )?(?:\\w+ ){1,2}years ago|(?:that |which |it |now |has |is |have )*(?:resolved|went away|gone)(?: (?:after|since|postpartum)\\b[^.,;!\\n]{0,30})?)${END}|` +
    `(?:in|with|during) (?:my |a |her )?${EARLIER} ?pregnanc(?:y|ies)\\b)`,
  "i",
);
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const YEAR_AFTER = new RegExp(
  `^(?: ?[:(,–-])? ?(?:(?:diagnosed|dx|back|in|during|from|around) ){0,3}(?:${MONTH},? )?((?:19|20)\\d\\d)\\b(?:${END}| (?:and|but|with|when|while|during|after)\\b| \\()`,
  "i",
);
/** At the start of a clause, so not the year of something else: "c-section in 2019, GDM". */
const YEAR_BEFORE = /(?:^|[.;(\n]) ?(?:[-*•] ?)?(?:in )?((?:19|20)\d\d)(?: ?[:,–-])? $/i;

/** Whether a pregnancy in that year has surely ended by now. */
const isOver = (year: string | undefined): boolean =>
  year !== undefined && Date.now() - Date.UTC(Number(year) + 1, 0, 1) > 280 * 24 * 60 * 60 * 1000;

const DENIED_BEFORE =
  /\b(?:no|not|never|without|den(?:y|ies|ied)|negative for|(?:do|does|did|is|was|am|has|have|had)n['’]?t)(?: (?:an?|any|ever|known|prior|past|previous|current|have|had|has|been|diagnosed with|(?:history|hx|evidence|signs?) of|type[ -]?[12](?: diabetes)?,?|or|nor))* $/i;
/** "No asthma or ...", and "No asthma, ... or heart disease", where what follows ends the list. */
const NO_LIST =
  "\\b(?:no|denies|never had|don['’]?t have) (?:(?:(?:any|known|prior|past|personal|family) )*(?:history|hx|signs?|evidence) of )?(?:(?!(?:i|have|has|with|but|take|on|for|from|of|about|after|since|because|\\w+ing) )[\\w-]+,? ){1,8}";
const NO_LIST_OR = new RegExp(`${NO_LIST}(?<=\\b(?:or|nor) )$`, "i");
const NO_LIST_COMMA = new RegExp(`${NO_LIST}(?<=, )$`, "i");
const DENIED_GOES_ON = new RegExp(`^(?:${END}| (?:or|nor|and|any ?more)\\b)`, "i");
/** An answer on a form. */
const DENIED_AFTER = new RegExp(
  `^(?: ?[:?=(]| [–-])? ?(?:no|none|never|negative|n\\/a|denied)\\b(?! ?[.#]? ?\\d)${END}`,
  "i",
);

const RELATIVE =
  "(?:mother|father|mom|mum|dad|parent|sister|sibling|grand\\w+|daughter|aunt|cousin|niece|wife|partner)s?";
const IN_FAMILY_BEFORE =
  /\bfamily (?:(?:medical|health) )?(?:history|hx)(?: of|:)? ?(?:(?:(?!(?:i|my|have)\b)[\w-]+,? ){1,6}(?:or|and) )?$/i;
const IN_FAMILY_AFTER = new RegExp(
  `^(?:(?: runs)? in (?:the|my|our) (?:family|${RELATIVE})\\b|(?: ?[:(]| [–-]) ?(?:in )?(?:my )?(?:family(?: history)?|${RELATIVE})${END})`,
  "i",
);

/** Words around a past or denied mention that can mean a pregnancy now. */
const MAYBE_NOW = new RegExp(
  "\\b(?:again|yet|so far|still|this (?:time|one|pregnancy)|expecting|on the way|came back|is back|(?:have|has|got) it|due (?:in|on|date|any)|due" +
    `${END}|now(?: (?:too|also|i am|i do|i['’]m))?${END}|(?:now|i['’]?m|am) (?:about |around )?\\d+|\\d+(?:\\+\\d)? ?(?:weeks?|wks?)\\b(?! (?:ago|old|post|after|on|of)))`,
  "i",
);
/** The same for a denial, which can also be a hope or say how a pregnancy goes. */
const UNSURE =
  /\b(?:if|whether|until|till|sure|certain|know|think|hop(?:e|ing)|hopefully|probably|possibly|maybe|perhaps|might|may|could|wait\w*|await\w*|retest\w*|re-test\w*|only|just|complic\w*)\b|\?/i;

/**
 * The text with "diabetes" in place of a "GDM" that is plainly past, denied or in
 * the family, so any left means a pregnancy now.
 */
export function withoutPastGestational(notes: string): string {
  const text = notes.replace(/[^\S\n]+/g, " ");
  let kept = "";
  let read = 0;
  for (const mention of text.matchAll(/\bGDM\b/g)) {
    let from = mention.index;
    let end = from + mention[0].length;
    const before = text.slice(Math.max(0, from - 160), from);
    const after = text.slice(end, end + 200);
    const past = PAST_BEFORE.exec(before);
    const isPast =
      (past !== null && PAST_GOES_ON.test(after)) ||
      PAST_AFTER.test(after) ||
      isOver(YEAR_AFTER.exec(after)?.[1]) ||
      isOver(YEAR_BEFORE.exec(before)?.[1]);
    const denied =
      ((DENIED_BEFORE.test(before) || NO_LIST_OR.test(before)) && DENIED_GOES_ON.test(after)) ||
      (NO_LIST_COMMA.test(before) && /^(?:, [\w -]{1,40}){0,6},? n?or\b/i.test(after)) ||
      DENIED_AFTER.test(after);
    const inFamily = IN_FAMILY_BEFORE.test(before) || IN_FAMILY_AFTER.test(after);
    if (!isPast && !denied && !inFamily) continue;

    const sentence = /[^.;!?\n]*$/.exec(before)?.[0] ?? "";
    // To the end of the next sentence: "had GDM in 2019. I have it again".
    const nearby = /^[^.;!?\n]*(?:[.;!?\n]+[^.;!?\n]*)?/.exec(after)?.[0] ?? "";
    if (MAYBE_NOW.test(`${sentence} ; ${nearby}`)) continue;
    const rest = /^[^.;!\n]*/.exec(after.replace(DENIED_AFTER, ""))?.[0] ?? "";
    if (denied && !isPast && UNSURE.test(`${sentence} ; ${rest}`)) continue;
    if (isPast && !denied) {
      // The pregnancy it was in is as past as the diabetes.
      end += new RegExp(`^ (?:${ANY_PREGNANCY})`, "i").exec(after)?.[0].length ?? 0;
      if (past && /pregnanc/i.test(past[0])) from = Math.max(read, from - past[0].length);
    }
    kept += `${text.slice(read, from)}diabetes`;
    read = end;
  }
  return kept + text.slice(read);
}
