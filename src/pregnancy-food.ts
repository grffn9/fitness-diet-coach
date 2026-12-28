/**
 * Food safety in pregnancy, after the FDA, CDC and MedlinePlus advice: what the prompts that
 * choose food say, and the rules meals are checked by. Words are the only thing checked, so a
 * plain "brie" or "turkey sandwich" passes here and only the prompt covers it.
 */

interface Rule {
  label: string;
  allow?: RegExp;
  forbid: RegExp;
}

/** What the agents that choose food are told, only when pregnancy is flagged. */
export const PREGNANCY_FOOD_TEXT = [
  "The user's health details say they are pregnant, so these foods are ruled out:",
  "deli and luncheon meats, cold cuts, hot dogs and dry or fermented sausage (ham, salami, prosciutto, pepperoni), unless heated until steaming hot (165°F / 74°C);",
  "unpasteurized (raw) milk, juice or cider, and any cheese made with raw milk;",
  "queso fresco-type cheeses, pasteurized or not, unless heated until steaming hot;",
  "refrigerated smoked seafood (smoked salmon, lox), unless in a cooked dish;",
  "refrigerated pâté and meat spreads, and store-made deli salads;",
  "raw or undercooked fish, shellfish, meat, poultry and eggs (sashimi, ceviche, tartare, rare steak, runny yolks, dressings or desserts with raw egg);",
  "raw sprouts and raw dough;",
  "high-mercury fish: king mackerel, marlin, orange roughy, shark, swordfish, tilefish and bigeye tuna.",
  "Pasteurized dairy, hard cheese, freshly cooked meat, cooked salmon, canned light tuna and fully cooked sushi rolls are fine.",
  'When you use one of the foods that has to be heated, say so where you name it, such as "80 g deli turkey, heated until steaming".',
  "Stricter advice from their clinician wins. If you mention any of this to the user, keep it to food safety and tell them to check with their clinician.",
].join(" ");

const label = (food: string) => `pregnancy: ${food}; check with your clinician`;

const PLANT =
  "vegan|plant[- ]based|meatless|vegetarian|veggie|vegetable|mushroom|lentil|tofu|tempeh|jackfruit|seitan|carrot";
const SHELF_STABLE = "canned|tinned|jarred|shelf[- ]stable";

const DAIRY_OR_JUICE =
  "(?:milk|cream|butter|buttermilk|kefir|yogh?urt|dairy|\\w*cheeses?|brie|camembert|feta|cheddar|gouda|gruy[eè]re|ricotta|mozzarella|roquefort|juices?|cider(?! vinegar))";
const UNPASTEURIZED = "unpasteuri[sz]ed";

/** Advice about a food rather than a meal with it: "avoids deli meat and smoked salmon". */
const ONLY_ADVICE =
  /^.*\b(?:pregnan\w+|avoid(?:s|ed|ing)?|skip(?:s|ping)?|safer|unlike|instead of|rather than)\b.*$/;
const exceptAdvice = <R extends Rule>(rule: R): R => ({
  ...rule,
  allow: new RegExp([rule.allow?.source, ONLY_ADVICE.source].filter(Boolean).join("|"), "gu"),
});

/** Foods no cooking or wording in the rest of the meal makes safe. */
export const PREGNANCY_RULES: Rule[] = [
  {
    label: label("high-mercury fish"),
    allow: /\batlantic tilefish\b/g,
    forbid:
      /\b(king mackerel|marlin|orange roughy|(?:mako )?sharks?|swordfish|tilefish|big[- ]?eye(?: tuna)?)\b/,
  },
  {
    label: label("unpasteurized dairy or juice"),
    allow: new RegExp(`\\b(?:not|never|non)[- ]${UNPASTEURIZED}\\b`, "g"),
    forbid: new RegExp(
      `\\b(?:${UNPASTEURIZED} (?:[\\w'’-]+ ){0,3}${DAIRY_OR_JUICE}|` +
        `${DAIRY_OR_JUICE},? \\(?(?:made (?:with|from) )?${UNPASTEURIZED}|` +
        `raw[- ](?:(?:whole|organic|cow|goat|sheep|cow['’]s|goat['’]s|sheep['’]s)[- ])?(?:milk|cream(?! cheese)|butter|kefir|dairy|cheese|cheddar))\\b`,
    ),
  },
  {
    label: label("raw fish or meat"),
    allow: new RegExp(
      `\\b(?:cooked|ebi|shrimp|prawn|unagi|eel|tamago|egg|inari|avocado) nigiri\\b|` +
        `\\b(?:${PLANT}|beet(?:root)?|tomato|zucchini|courgette|watermelon|cucumber|avocado|pineapple|mango|cauliflower|hearts? of palm)(?: [\\w-]+)? (?:ceviche|tartare|carpaccio|crudo|sashimi)\\b`,
      "g",
    ),
    forbid:
      /\b(sashimi(?![- ]grade)|nigiri|ceviches?|(?<!sauce )tartares?(?! sauce)|carpaccio|(?<!prosciutto )crudo|tiradito|gravlax|gravadlax|(?:oysters?|clams?) on the half shell)\b/,
  },
  {
    label: label("refrigerated pâté or meat spread"),
    allow: new RegExp(`\\b(?:${PLANT}|${SHELF_STABLE})(?: [\\w-]+){0,2} (?:pâté|paté|pate)s?`, "g"),
    forbid: /\b(?:(?:pâté|paté|pate)s?(?!\w)|(?:liverwurst|braunschweiger|meat spreads?)\b)/,
  },
].map(exceptAdvice);

/** A meal's words, as its checks read them. Steps are instructions, or changes to an order. */
export interface MealWords {
  /** What the meal is called, and a menu's description of it. */
  dish: string[];
  ingredients: string[];
  steps: string[];
}

interface CookingRule extends Rule {
  isSafe: (meal: MealWords) => boolean;
}

const HOT = "steaming|piping hot|heated through|hot through|165|74 ?°? ?c\\b";
/** One food's own text saying it's hot: "80 g deli turkey, heated until steaming". */
const STATED_HOT = `(?<!\\b(?:not|never) )\\b(?:(?:re)?heated|warmed through|microwaved|${HOT})`;
/** A sandwich named as a hot one. "Grilled chicken wrap" says nothing about the ham in it. */
const HOT_SANDWICH =
  /\b(?:paninis?|toasties?|melts?|croque|quesadillas?|cubanos?|monte cristo|calzones?|strombolis?|(?:grilled|toasted|hot|pressed|heated|baked|griddled)(?! (?:chicken|steak|fish|shrimp|veg\w*|peppers?|halloumi|honey|sauce|smoked))(?: (?!(?:with|on|in|plus)\b)[\w'’-]+){0,5} (?:sandwich(?:es)?|subs?|hoagies?|wraps?|sliders?|cheese))\b/;
/** Dishes whose ingredients are cooked together, unless the title names a cold part too. */
const HOT_DISH =
  /\b(?:pizzas?|soups?|stews?|chowders?|casseroles?|ome?let(?:te)?s?|frittatas?|quiches?|strata|fried rice|stir[- ]?fr(?:y|ied|ies)|hash(?! browns?)|gratins?|\w*[- ]?bakes?|jambalaya|gumbo|risotto|paella|carbonara|kedgeree|fish ?cakes?|fish pie|egg muffins?|cordon bleu|wrapped (?:chicken|turkey|pork|cod|salmon|fish|shrimp|asparagus))\b/;
const COLD_PART =
  /\b(?:sandwich(?:es)?|wraps?|subs?|salads?|boards?|platters?|charcuterie|antipast[io]|roll-?ups?|bagels?|crostini|toast|cold|chilled|no[- ]bake)\b/;

const HEAT_VERB =
  "(?:re)?(?:heat|warm|grill|griddle|fry|saut[eé]|sear|bake|broil|roast|microwave|simmer|boil|steam|cook|crisp|brown)";
/** Where a step goes on to something else than what it heats. */
const NEXT_ACTION =
  "then|serve|add|top|fold|layer|lay|stir|toss|place|put|arrange|spread|slice|chop|dice|fill|with|before|while|over|alongside";

/** A step that cooks whatever the steps before it put together. */
const ALL_IN =
  /^[\s\d.)]*(?:then )?(?:bake|roast|broil|simmer|grill|cook|microwave) (?:for|until|at|it|them|everything|\d)/;

/** Whether the steps cook one of the foods in `names`, as in "microwave the turkey until hot". */
function stepsHeat(names: string): (steps: string[]) => boolean {
  const named = `\\b(?:${names}|sandwich(?:es)?|paninis?|quesadillas?)\\b`;
  const patterns = [
    `\\b${HEAT_VERB}(?=\\s)(?:(?!\\b(?:${NEXT_ACTION})\\b).)*${named}`,
    `${named}.*\\b${HEAT_VERB} (?:for|until|it|them|together|\\d)`,
    `${named}.*\\b(?:until|to|heated|reheated)\\b.{0,20}(?:${HOT})`,
  ].map((source) => new RegExp(source, "u"));
  const undone = /\b(?:no need to|do not|don['’]t|never|without) (?:re)?(?:heat|warm|cook)/;
  const heats = (step: string) =>
    !undone.test(step) && patterns.some((pattern) => pattern.test(step));
  // "Fill the chicken with ham. Bake for 30 minutes."
  const usesIt = new RegExp(named, "u");
  return (steps) => {
    const used = steps.findIndex((step) => usesIt.test(step));
    return (
      steps.some(heats) || (used >= 0 && steps.slice(used + 1).some((step) => ALL_IN.test(step)))
    );
  };
}

/** Safe once hot, whether the title, the steps or each ingredient says so. */
function onceHot(rule: Rule, names: string, inHotDish: boolean): CookingRule {
  const heats = stepsHeat(names);
  const isNamed = (text: string) =>
    rule.forbid.test(rule.allow ? text.replace(rule.allow, " ") : text);
  return {
    ...rule,
    isSafe: ({ dish, ingredients, steps }: MealWords) => {
      const [title = ""] = dish;
      if (dish.some((text) => HOT_SANDWICH.test(text))) return true;
      if (inHotDish && HOT_DISH.test(title) && !COLD_PART.test(title)) return true;
      if (heats(steps)) return true;
      // A title such as "Ham sandwich" is fine when its ham is listed as heated.
      const statedHot = new RegExp(`(?:${names}).*${STATED_HOT}|${STATED_HOT}.*(?:${names})`, "u");
      return [...dish, ...ingredients].some((t) => statedHot.test(t)) && !ingredients.some(isNamed);
    },
  };
}

const CURED =
  "salami|soppressata|bologna|mortadella|pastrami|pepperoni|prosciutto|bresaola|capicola|capocollo|jam[oó]n|(?:spanish|cured|dry[- ]cured) chorizo|summer sausage";
// Not "chicken": cooking the chicken says nothing about the ham beside it.
const DELI_NAMES = `deli|cold cuts|ham|turkey|${CURED}|chorizo`;
const DELI_ALLOW = [
  `\\b(?:${PLANT})[- ](?:[\\w-]+ ){0,2}(?:ham|turkey|meats?|slices|${CURED})\\b`,
  `\\b(?:${SHELF_STABLE}) ham\\b`,
  "\\b(?:leftover|home[- ]?made|home[- ]roasted|roast|roasted) (?:[\\w-]+ )?(?<!\\bdeli )turkey(?: breast)? slices\\b",
  "\\bsliced (?:leftover|roast(?:ed)?|home[- ]?(?:made|roasted)) turkey\\b|\\bsliced turkey(?: breast)?,? \\(?(?:leftover|home[- ]?made|roast(?:ed)?)",
  // Ways ham is served hot, and one ingredient that says it's cooked or heated.
  "\\bham (?:steaks?|hocks?|shanks?|bones?)\\b|\\bham (?:and|&) eggs\\b|\\bcountry ham\\b",
  "\\b(?:grilled|griddled|pan[- ]fried|fried|seared|crispy|crisped|baked|glazed|broiled|saut[eé]ed|warmed|hot) (?:(?!(?:and|with|or|chicken|bread|cheese)\\b)[\\w-]+ ){0,2}(?:ham|turkey|" +
    `deli meats?|${CURED})\\b`,
  `^(?=.*${STATED_HOT}).*$`,
].join("|");

/** Not oyster mushrooms: cooking those says nothing about the fish beside them. */
const OYSTERS = "oysters?(?! mushrooms?\\b)";
const SMOKED_FISH = `salmon|trout|mackerel|whitefish|haddock|tuna|cod|eel|sturgeon|herring|fish|seafood|${OYSTERS}|mussels?`;
const FISH_NAMES = `${SMOKED_FISH}|lox`;
const SMOKED = `smoked (?:(?:wild|sockeye|coho|king|atlantic|alaskan|scottish|norwegian|rainbow) ){0,2}(?:${SMOKED_FISH})`;

const COOKED_FISH = new RegExp(
  `\\b(?:cooked|baked|grilled|roasted|poached|canned|tinned|pan-seared|broiled) (?:[\\w-]+ ){0,2}(?:fish|salmon|tuna|ahi|shrimp|prawns?|${OYSTERS}|clams?)\\b|\\b(?:tofu|chicken|shrimp|prawn|veggie|vegan|vegetable) poke\\b`,
);
const cooksFish = stepsHeat(`fish|salmon|tuna|ahi|${OYSTERS}|clams?`);

const NOT_THIS = "(?:not|never|no longer|isn['’]t|aren['’]t|past) (?:\\w+ )?";
const EGG_DONE =
  /\b(?:pasteuri[sz]ed (?:[\w-]+ )?eggs?|hard[- ](?:boiled|cooked|poached)|over[- ]hard|(?:firm|set) yolks?|yolks? (?:(?:are|is|cooked|until|fully) )*(?:firm|set))\b/;
const MEAT_DONE =
  /\b(?:well[- ]done|medium[- ]well|(?:fully|thoroughly) cooked|cook(?:ed)? (?:[\w-]+ ){0,3}(?:through|thoroughly))\b/;

/** Foods that are fine cooked, so the whole meal has to be read to tell. */
const COOKING_RULES = [
  onceHot(
    {
      label: label("deli meat not heated until steaming"),
      allow: new RegExp(DELI_ALLOW, "gu"),
      forbid: new RegExp(
        `\\b(?:deli(?:[- ](?:style|sliced|counter))? (?:(?!rotisserie\\b)[\\w-]+ ){0,3}(?:turkey|ham|chicken|beef)|` +
          `(?:deli|lunch|luncheon)[- ]?meats?|(?:turkey|chicken|beef)(?: breast)?,? \\(?deli\\b(?! mustard)|cold cuts|charcuterie|` +
          `(?:pre-?|thinly |thin-)?sliced (?:(?:smoked|honey|cooked) )?turkey|(?:smoked )?turkey (?:breast )?slices|ham|${CURED})\\b`,
      ),
    },
    DELI_NAMES,
    true,
  ),
  onceHot(
    {
      label: label("smoked seafood that isn't cooked or canned"),
      allow: new RegExp(
        `\\b(?:${PLANT}) (?:lox|${SMOKED})\\b|\\b(?:${SHELF_STABLE}) (?:[\\w-]+ )?${SMOKED}\\b|\\b${SMOKED},? \\(?(?:${SHELF_STABLE})\\b|^(?=.*${STATED_HOT}).*$`,
        "gu",
      ),
      forbid: new RegExp(
        `\\b(?:${SMOKED}|lox|(?:salmon|trout|mackerel),? \\(?(?:cold[- ]|hot[- ])?smoked(?=\\s*(?:$|[,;)])))(?!\\w)`,
      ),
    },
    FISH_NAMES,
    true,
  ),
  onceHot(
    {
      label: label("queso fresco-type cheese that isn't heated"),
      allow: new RegExp(
        `\\bqueso blanco (?:dip|sauce)\\b|\\b(?:vegan|plant[- ]based) queso \\w+|^(?=.*${STATED_HOT}).*$`,
        "gu",
      ),
      forbid: /\b(?:queso (?:fresco|blanco|panela)|panela cheese|reques[oó]n)(?!\w)/,
    },
    "queso|cheese|panela|reques[oó]n",
    // Often crumbled over a hot dish at the end, so only its own words count.
    false,
  ),
  {
    label: label("raw fish or shellfish"),
    forbid: new RegExp(
      `\\b(?:poke bowls?|(?:ahi|tuna|salmon) poke|(?:sushi|sashimi)[- ]grade|raw (?:fish|tuna|${OYSTERS}|clams?))\\b`,
    ),
    isSafe: ({ dish, ingredients, steps }: MealWords) =>
      [...dish, ...ingredients, ...steps].some((text) => COOKED_FISH.test(text)) ||
      cooksFish(steps),
  },
  {
    label: label("undercooked eggs"),
    allow: new RegExp(`\\b${NOT_THIS}(?:runny|jammy|soft[- ]boiled)`, "g"),
    forbid:
      /\b(?:soft[- ](?:boiled|poached)|(?:runny|jammy) (?:[\w-]+ )?(?:eggs?|yolks?)|yolks? (?:still )?runny|sunny[- ]side[- ]up|over[- ]easy|eggs? benedict|raw egg (?:yolks?|whites?))\b/,
    isSafe: ({ dish, ingredients, steps }: MealWords) =>
      [...dish, ...ingredients, ...steps].some((text) => EGG_DONE.test(text)),
  },
  {
    label: label("undercooked meat or fish"),
    allow: new RegExp(`\\b${NOT_THIS}(?:medium[- ]rare|rare)\\b`, "g"),
    forbid:
      /\b(?:medium[- ]rare|(?:cooked|served|seared) rare|rare (?:steak|beef|roast beef|burgers?|tuna|lamb|duck))\b/,
    isSafe: ({ dish, ingredients, steps }: MealWords) =>
      [...dish, ...ingredients, ...steps].some((text) => MEAT_DONE.test(text)),
  },
].map(exceptAdvice);

/** The rules about foods that need cooking which nothing in the meal says is done. */
export function uncookedRules(meal: MealWords): Rule[] {
  const lower = (texts: string[]) => texts.map((text) => text.toLowerCase());
  const words = {
    dish: lower(meal.dish),
    ingredients: lower(meal.ingredients),
    steps: lower(meal.steps).flatMap((text) => text.split(/[.!?;]+(?=\s|$)|\n/)),
  };
  return COOKING_RULES.filter((rule) => !rule.isSafe(words)).map(({ label, allow, forbid }) => ({
    label,
    allow,
    forbid,
  }));
}
