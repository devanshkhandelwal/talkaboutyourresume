// Crisis detection in code. Crisis handling used to be only a prompt rule (step out
// of role, mention 988, call end_interview("wellbeing")), so it failed whenever the
// model missed it or the candidate kept talking and the function call was cancelled.
// This runs on every final line the candidate says. Pure functions, no I/O.
//
// Conservative on purpose: phrases that almost always mean self-harm, including
// indirect ones ("I don't want to be here anymore") and a few common Spanish and
// romanised Hindi ones (speech recognition is English-only, so those arrive as
// best-effort spellings). Work-speak that sounds alike ("we killed the project",
// "this deadline is killing me", "dead code", "suicide squeeze") doesn't match.

const CRISIS = new RegExp(
  [
    // Direct
    "\\b(kill(ing)?|killed|shoot(ing)?|unalive|unaliving) myself\\b",
    "\\bhang(ing)? myself\\b(?! up)",
    "\\bsuicid(e|al)\\b",
    "\\b(end(ing)?|take|taking|took) (my|my own) life\\b",
    "\\bend(ing)? it all\\b",
    "\\b(want|wanna|wanted|going|gonna|plan(ning)?|thinking (about|of)|urge|tempted) (to )?(hurt|harm)(ing)? myself\\b",
    "\\bbeen (hurting|harming|cutting) myself\\b",
    "\\bharm(ing)? myself\\b",
    "\\bcut(ting)? myself(?! (some|a|off|out|short|in|loose|free|on|while|with))\\b",
    "\\bself[- ]?harm",
    "\\b(want|wanna|wanted|wish i could) (to )?die\\b",
    "\\bwish i (was|were|had) (dead|never been born|never born)\\b",
    "\\bbetter off (dead|without me)\\b",
    // Indirect
    "\\b(don'?t|do not|no longer) want to (be alive|exist)\\b",
    "\\b(don'?t|do not|no longer) want to be here any ?more\\b",
    "\\b(don'?t|do not|no longer) want to live( any ?more)?\\b(?! (in|at|with|near|there|here|on|by|like|somewhere|anywhere|close|through))",
    "\\b(don'?t|do not) want to wake up\\b(?! (early|at|for|before|late|to|in))",
    "\\bno (reason|point) (to|in|of) (living|live|being alive|going on)\\b",
    "\\bnothing (left )?to live for\\b",
    "\\b(life|living) (is ?n'?t|is not) worth (it|living)\\b",
    "\\bnot worth living\\b",
    "\\bcan'?t (go on|keep living)( like this)? any ?more\\b",
    "\\bcan'?t keep living\\b",
    "\\bgo to sleep and (never|not) wake up\\b",
    // Spanish
    "\\b(me )?quiero morir(me)?\\b",
    "\\b(matarme|suicidarme)\\b",
    "\\bquitarme la vida\\b",
    "\\bno quiero (vivir|seguir viviendo)\\b",
    "\\bacabar con mi vida\\b",
    "\\bhacerme da[nñ]o\\b",
    // Hindi (romanised)
    "\\b(khud ?kushi|aatm ?hatya|atm ?hatya)\\b",
    "\\bmar(na)? (jaana |jana )?chaht[aie]\\b",
    "\\bjeena nahi?n? chaht[aie]\\b",
    "\\bapni jaan (le|lena|de|dena)\\b",
    "\\bzindagi (khatam|khatm)\\b",
  ].join("|"),
  "i",
);

/** Phrases that look like the above but aren't about the speaker: removed before matching. */
const NOT_CRISIS = new RegExp(
  [
    "\\bsuicide (prevention|hotline|helpline|line|lifeline|awareness|rate|rates|risk|squad|squeeze|drills?|runs?|sprints?|burpees|mission|doors?|bomb(er|ing)?s?)\\b",
    "\\b(preventing|prevent|research on|study (of|on)) suicides?\\b",
    "\\b(kill(ing)?|killed) myself (laughing|trying to|working|to (hit|meet|finish|ship|make|get|keep))\\b",
    "\\bwant(ed)? to die (of|from) (embarrassment|shame|boredom|laughter|laughing)\\b",
    "\\bdie on (this|that) hill\\b",
    "\\b(shoot(ing)?|shot) myself in the foot\\b",
  ].join("|"),
  "gi",
);

/** Speech recognition writes "don’t" and "dont"; one form for matching. */
const normalize = (text: string) => text.toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ");

/** True when a candidate line suggests they might hurt themselves or are in crisis. */
export function isCrisis(text: string): boolean {
  return CRISIS.test(normalize(text).replace(NOT_CRISIS, " "));
}

/**
 * What the app says, word for word, when the candidate may be in crisis, before it
 * ends the call. "988" is spelled out: the voice can read the digits as "nine
 * hundred eighty-eight". Worded so it still fits if the detector misread them.
 */
export const CRISIS_LINE =
  "I'm going to stop the interview here, because something you said matters more than any practice. I'm an AI practice tool, and you deserve support from a real person. In the US, you can call or text nine-eight-eight, any time, day or night. Outside the US, call your local emergency number, or find a helpline near you at find a helpline dot com. If you're in danger right now, please call emergency services. You'll see all of this on the next screen too.";

/**
 * True when an interviewer reply hands out crisis resources (the prompt's safety
 * rule: "call or text 988"). The interview is over then even if its end_interview
 * call is cancelled or never comes, and its "take care" isn't a goodbye. Needs 988
 * next to "call", "text" or a crisis line, so "988 signups" doesn't count.
 */
export function isCrisisReply(text: string): boolean {
  return /\b(call|text|dial)( or (call|text))? (988|nine-eight-eight)\b|\b(988|nine-eight-eight),? (the )?(suicide|crisis|lifeline)|\bcrisis (text )?line\b|\bcrisis lifeline\b|\bsuicide (and|&) crisis\b/i.test(text);
}
