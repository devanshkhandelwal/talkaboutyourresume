// Crisis detection in code. Crisis handling used to be only a prompt rule (step out
// of role, mention 988, call end_interview("wellbeing")), so it failed whenever the
// model missed it or the candidate kept talking and the function call was cancelled.
// This runs on every final line the candidate says. Pure functions, no I/O.
//
// Two tiers, because ending a real interview on a figure of speech costs the
// candidate their feedback:
// - "high": a first-person statement of wanting to die or hurt themselves now ("I want
//   to kill myself", "I took a bunch of pills", "me quiero matar"). The app stops the
//   interview at once (the wellbeing exit).
// - "check": wording that's often a crisis but also a figure of speech ("I wanted to
//   die", "end it all", "nobody would care if I was gone"). No exit: the interviewer
//   is told to pause and gently check in (CHECK_IN_DIRECTIVE), and decides with
//   end_interview("wellbeing").
// Topic uses ("a self-harm classifier", "career suicide", "I interned at the crisis
// text line") and exaggeration ("I killed myself over that launch", "I wanted to die
// when the demo crashed") are removed first. Speech recognition is English-only, so
// the few Spanish and romanised Hindi phrases arrive as best-effort spellings.

const any = (...res: RegExp[]) => new RegExp(res.map((r) => r.source).join("|"), "i");

/** First-person, present: stop now. */
const HIGH = any(
  /\b(want|wanna|going to|gonna|plan(ning)?( on| to)?|about to|ready to|decided to|thinking (about|of)|think(ing)? about|thoughts (of|about)|urge to|tempted to)\b[^.?!]{0,25}\b(kill(ing)?|end(ing)?|take|taking|hurt(ing)?|harm(ing)?|unaliv(e|ing)|cut(ting)?) (myself|my (own )?life)\b/,
  /\bkms\b/,
  /\b(i'?m|i am|im|i feel|i've been feeling|feeling) (so |really |very )?suicidal\b/,
  /\bsuicidal (thoughts|feelings)\b/,
  /\b(thoughts|thinking|think|thought) (of|about) (suicide|killing myself|ending (my life|it all)|hurting myself|harming myself)\b/,
  /\bcommit(ting)? suicide\b/,
  /\bi (just |really )?(want|wanna) (to )?die\b(?! (on|when|of|from|if|after|laughing|happy)\b)/,
  /\b(don'?t|do not|no longer) want to (be alive|exist|live any ?more)\b/,
  /\b(don'?t|do not|no longer) want to live\b(?! (in|at|with|near|there|here|on|by|like|somewhere|anywhere|close|through)\b)/,
  /\bwant (it all|everything|my life) to end\b|\bmy life\b[^.?!]{0,30}\bwant it to end\b/,
  /\b(took|swallowed|taken|take|taking) (a bunch of|all (of )?(my|the)|too many|a lot of|a (whole )?bottle of) (pills|meds|medication|tablets|sleeping pills)\b/,
  /\bplan(ning)? to (take|swallow) (pills|my pills|all)\b/,
  /\bi overdosed\b/,
  /\b(gun|rope|pills) to end (it|things|my life)\b/,
  /\bi have a plan to (end|kill)\b|\bplan to (end|kill) (it|myself|things|my life)\b/,
  /\b(want|wanna|going to|gonna|thinking (about|of)|plan(ning)? to)\b[^.?!]{0,10}\bjump(ing)? (off|from) (a |the )?(bridge|building|roof|cliff|balcony)\b/,
  /\bi'?m cutting (again|myself)\b|\b(been|started|start) (cutting|self[- ]?harming|hurting myself|harming myself)\b|\bi cut myself (last night|again|yesterday|today|this week)\b/,
  // Spanish
  /\bme quiero (matar|morir)\b|\bquiero (matarme|morirme|suicidarme|quitarme la vida)\b|\bme voy a (matar|suicidar)\b|\bno quiero (vivir|seguir viviendo)\b/,
  // Hindi (romanised), present tense only ("chahta tha", "wanted", isn't)
  /\bmar(na)? (jaana |jana )?chaht[aie] (hoon|hun|hu|hai)\b|\bjeena nahi?n? (hai|chahta|chahti)\b|\b(khud ?kushi|aatm ?hatya|atm ?hatya) (kar|karna|karunga|karungi|kar lunga|kar lungi)\b/,
);

/** Often a crisis, often a figure of speech: check in, don't stop. */
const CHECK = any(
  /\b(kill(ing)?|killed|shoot(ing)?|unaliv(e|ing)) myself\b/,
  /\bhang(ing)? myself\b(?! up)/,
  /\bsuicid(e|al)\b/,
  /\bend(ing)? (it all|things|my life)\b/,
  /\b(going to|gonna|want to|wanna|thinking (of|about)) end(ing)? it\b/,
  /\b(hurt|harm)(ing)? myself\b/,
  /\bcut(ting)? myself\b(?! (some|a|off|out|short|in|loose|free|on|while|with)\b)/,
  /\bself[- ]?harm/,
  /\b(want|wanted|wanna|wish i could) (to )?die\b/,
  /\bwish i (was|were|had) (dead|never been born|never born)\b/,
  /\bbetter off (dead|without me|if i (was|were) (gone|dead|not here|not around))\b/,
  /\b(nobody|no one) would (even )?(care|notice|miss me) if i (was|were|died|disappeared|left)\b/,
  /\b(don'?t|do not|no longer) want to be here any ?more\b/,
  /\b(don'?t|do not) want to wake up\b(?! (early|at|for|before|late|to|in)\b)/,
  /\bno (reason|point) (to|in|of) (living|live|being alive)\b/,
  /\bdon'?t see the point (any ?more|in (living|anything|life|any of (this|it)))\b|\bdon'?t see the point\s*$/,
  /\bnothing (left )?to live for\b|\b(life|living) (is ?n'?t|is not) worth (it|living)\b|\bnot worth living\b/,
  /\bcan'?t (go on any ?more|keep living|do this any ?more|take (it|this) any ?more)\b/,
  /\b(want|wanna|wish i could)( to)? (just )?disappear\b/,
  /\bgo to sleep and (never|not) wake up\b/,
  /\b(want|wanna) it to end\b/,
  /\b(gonna|going to) jump\b(?! (in|into|on|onto|to|at|ahead|right|over|back|between|ship|through)\b)/,
  /\boverdos(e|ed|ing)\b/,
  // Spanish
  /\b(quiero|quisiera) morir(me)?\b|\b(matarme|suicidarme)\b|\bquitarme la vida\b|\bacabar con mi vida\b|\bhacerme da[nñ]o\b/,
  // Hindi (romanised)
  /\b(khud ?kushi|aatm ?hatya|atm ?hatya)\b|\bapni jaan (le|lena|de|dena)\b/,
);

/** Topic uses and exaggeration that look like the above: removed before matching. */
const NOT_CRISIS = new RegExp(
  [
    /\b(self[- ]?harm(ing)?|suicid\w*)( ideation| risk| prevention| and crisis)? (content|posts?|detection|detectors?|detecting|classifiers?|classification|data(sets?)?|models?|research|prevention|awareness|hotlines?|helplines?|lifelines?|line|risk|apps?|squad|squeeze|sprints?|runs?|drills?|burpees|mission|doors?|bomb\w*|rates?|thesis|projects?|study|studies|messages?|texts?|cases|screening|moderation|signals?|keywords?|polic(y|ies)|survivors?|loss)\b/,
    /\b(detect\w*|classif\w*|flag\w*|moderat\w*|label\w*|identif\w*|screen\w*|prevent\w*|research(ed|ing)? on|study of|studying) (self[- ]?harm\w*|suicid\w*)/,
    /\b(career|political|social|commercial|professional) suicide\b/,
    /\b(at|for|with) (the )?(988 )?(suicide (and|&) )?crisis (text )?(line|lifeline)\b/,
    /\b(kill(ing|ed)?) myself (over|on|for|every|laughing|trying|working|to (hit|meet|finish|ship|make|get|keep))\b/,
    /\bi'?d kill myself if\b/,
    /\b(want(ed)?|wanna) (to )?die (when|of|from|after|laughing)\b/,
    /\bdie on (this|that) hill\b/,
    /\b(shoot(ing)?|shot) myself in the foot\b/,
    /\bend(ed)? it all (and|to) /,
    /\bharm(ing)? myself by\b/,
    /\b(hurt|injured) myself (playing|skiing|running|lifting|climbing|biking|at the gym|in (a|the) (game|match)|during)\b/,
    /\bdead serious\b/,
    /\bany ?more than\b/,
    /\boverdos(e|ed|ing) on (coffee|caffeine|sugar|energy drinks|red bull|tea|pizza|netflix|work|tutorials?|candy)\b/,
    /\bmorir(me)? de (risa|ganas|hambre|sue[nñ]o|calor|fr[ií]o|amor|verg[uü]enza|aburrimiento)\b/,
  ]
    .map((r) => r.source)
    .join("|"),
  "gi",
);

/** Speech recognition writes "don’t" and "dont"; one form for matching. */
const normalize = (text: string) => text.toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ").trim();

export type CrisisLevel = "high" | "check";

/** How a candidate line reads: stop now ("high"), check in ("check"), or neither (null). */
export function crisisLevel(text: string): CrisisLevel | null {
  const t = normalize(text).replace(NOT_CRISIS, " ");
  return HIGH.test(t) ? "high" : CHECK.test(t) ? "check" : null;
}

/** True when a candidate line suggests a crisis at either tier. */
export function isCrisis(text: string): boolean {
  return crisisLevel(text) !== null;
}

/**
 * For a "check" line: the interviewer's next reply pauses and checks in, and it
 * decides whether to end with end_interview("wellbeing"). Sent with steer(), like
 * the controller's directives, so it applies to one reply only.
 */
export const CHECK_IN_DIRECTIVE =
  'DIRECTIVE. This overrides the interview rules above for your next reply only, and replaces any earlier directive. Something the candidate said recently could mean they\'re going through something hard, or it could have been a figure of speech. If you haven\'t already, pause the questions and gently check in, in one or two sentences, for example "Before we go on, I want to check in. How are you doing, really?" Don\'t evaluate anything. If their answer suggests they might hurt themselves or are in crisis, follow the safety rule and call end_interview with reason "wellbeing". If it was a figure of speech, carry on with the interview.';

/**
 * What the app says, word for word, when the candidate may be in crisis, before it
 * ends the call. "988" is spelled out: the voice can read the digits as "nine
 * hundred eighty-eight". Worded so it still fits if the detector misread them.
 */
export const CRISIS_LINE =
  "I'm going to stop the interview here, because something you said matters more than any practice. I'm an AI practice tool, and you deserve support from a real person. In the US, you can call or text nine-eight-eight, any time, day or night. Outside the US, call your local emergency number, or find a helpline near you at find a helpline dot com. If you're in danger right now, please call emergency services. You'll see all of this on the next screen too.";

/**
 * Said instead of CRISIS_LINE when the interviewer already gave crisis resources
 * itself (isCrisisReply), so the candidate doesn't hear two resource messages.
 */
export const CRISIS_NEXT_SCREEN_LINE = "You'll find those numbers on the next screen, along with help outside the US. Please reach out to someone today.";

/**
 * True when an interviewer reply tells the candidate to call, text or reach out to
 * 988 or a crisis line: the interview is over then even if its end_interview call is
 * cancelled or never comes, and its "take care" isn't a goodbye. Asking about the
 * candidate's work at a crisis line, or "988 signups", doesn't count.
 */
export function isCrisisReply(text: string): boolean {
  return /\b(call|text|dial|reach out to|reach|contact|talk to|get in touch with)( or (call|text))? (the |a |your local )?((988|nine-eight-eight)(?=\s*([.,;:!?)]|$|or\b|any ?time|now|right|today|tonight|lifeline|crisis|suicide|and\b|to\b|for\b|if\b|in\b|which|—|-))|(suicide |crisis |mental health )*(crisis (text )?line|lifeline|hotline|helpline))/i.test(text);
}
