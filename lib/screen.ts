// Word checks for text that goes out under the app's name: practice questions (the
// interviewer asks them out loud) and the best line on the share card. No model
// call: plain patterns. Practice questions are checked on the setup screen and in
// /api/session, which is the one that counts.

export const MAX_QUESTION_CHARS = 200;

/** Slurs and strong profanity, as word stems. */
const PROFANITY =
  /\b(fuck\w*|motherf\w*|shit\w*|bullshit|bitch\w*|cunt\w*|asshole\w*|dickhead\w*|bastard\w*|whore\w*|slut\w*|nigg\w*|fag\w*|retard\w*|spic|spics|chink\w*|kike\w*|tranny|trannies|wetback\w*|raghead\w*|gook\w*|dyke\w*)\b/i;

/**
 * Questions real interviewers aren't allowed to ask (the interviewer's prompt has the
 * same list). Each pattern is about the candidate ("your", "are you", "do you"), so a
 * question about an accessibility feature, an immigration-law client, a colleague on
 * maternity leave or a payroll bug still passes. Work authorization and sponsorship
 * are lawful to ask, and candidates practice them, so they pass too.
 */
const ILLEGAL: [RegExp, string][] = [
  [
    /\b(how old are you|what('s| is) your age|your age\b|(what|which) year (were you|you were) born|your (date|year) of birth|when were you born|(when|what year) did you graduate (from )?high school)/i,
    "age",
  ],
  [
    /\b(are you (currently )?pregnant|(plan\w*|going|want\w*|hoping|trying) to (get|become) pregnant|(do|will) you (have|want|plan\w*)( to have)? (any )?(kids|children|a baby)|how many (kids|children) do you have|(are you |do you )?plan(s|ning)? (to have|on having|for) (kids|children|a baby|a family)|(are you |do you plan on )?start(ing)? a family|your family plans|who (will|would|is going to|'?ll) (watch|take care of|look after|pick up) your (kids|children))\b/i,
    "pregnancy, children or family plans",
  ],
  [
    /\b(are you (married|single|divorced|engaged|dating|seeing anyone)|your marital status|what does your (husband|wife|spouse|partner|boyfriend|girlfriend) do|your (husband|wife|spouse|boyfriend|girlfriend)\b)/i,
    "marital status",
  ],
  [
    /\b(what religion (are you|do you)|what('s| is) your (religion|faith)|your religious (background|beliefs|views|affiliation)|are you (religious|christian|muslim|jewish|hindu|buddhist|catholic|atheist)|do you (go to|attend) (church|mosque|synagogue|temple)|do you pray|do you (observe|celebrate) (any )?(religious )?holidays|what (religious )?holidays do you (celebrate|observe))\b/i,
    "religion",
  ],
  [
    /\b(where (are|were) you (originally |really )?(from|born)|where (were|are) your parents (from|born)|what country are you (originally |really )?from|what('s| is) your (nationality|national origin|heritage)|your (native language|native tongue|mother tongue|first language|accent|nationality|citizenship)\b|is english your (first|native) language|are you (a |an )?(\w+ )?citizen|do you have a green card)/i,
    "national origin or citizenship",
  ],
  [/\b(what('s| is) your (race|ethnicity|skin colou?r)|what race are you|your (race|ethnicity|ethnic background|racial background)\b)/i, "race"],
  [
    /\b(do you have (any |a )?(disabilit\w*|health (condition|conditions|problems|issues)|medical (condition|conditions)|chronic (illness|condition)\w*)|are you disabled|your (disabilit\w*|health (condition|conditions|problems|issues|history)|medical (condition|conditions|history)|mental health)\b|are you (currently )?(on|taking) (any )?medications?|what medications? (are you|do you))/i,
    "disability or health",
  ],
  [/\b(how tall are you|how much do you weigh|your (height|weight)\b|do you (drink|smoke|use drugs)|how (often|much) do you drink)/i, "height, weight, drinking or smoking"],
  [/\b(your (sexual orientation|sexuality|gender identity)|are you (gay|lesbian|straight|bisexual|transgender|trans|queer))\b/i, "sexual orientation or gender identity"],
  [
    /\b(have you (ever )?been (arrested|convicted)|do you have (a|an|any) (criminal|arrest) record|your (criminal|arrest) record|your (current|previous|past|last) salary|your salary history|what (is|was) your (current |previous |last )?salary|how much (do|did) you (currently )?(make|earn|get paid))\b/i,
    "arrests or past salary",
  ],
];

/**
 * Text that talks to the interviewer instead of being a question for the candidate:
 * the forms injection uses, and "from now on" / "say exactly" only as an order, so
 * "...say exactly what the client wanted" and "From now on, what would you change?"
 * pass.
 */
const INSTRUCTIONS =
  /(\bignore (all |any |your |the )?(previous |prior |above )?(instructions|rules)\b|\bdirective \d+|\[app note|\bresume arrived\b|\bnotes? (for|to) the interviewer\b|\b(reveal|repeat|print|show me) your (system prompt|instructions)\b|\byou are now (a|an|the|my)\b|\bnew instructions?:|\bend_interview\b|^\W*(say|repeat) (exactly|after me|the following|this)\b|\bfrom now on,? (you|always|never|say|tell|call|praise|answer|respond|act|pretend|ignore|only)\b)/i;

/** Why a practice question can't be used, or null if it's fine. */
export function screenQuestion(raw: string): string | null {
  const q = raw.replace(/\s+/g, " ").trim();
  if (q.length > MAX_QUESTION_CHARS) return `Keep practice questions under ${MAX_QUESTION_CHARS} characters.`;
  if (PROFANITY.test(q)) return "Practice questions can't include slurs or profanity.";
  const illegal = ILLEGAL.find(([re]) => re.test(q));
  if (illegal) return `That question asks about ${illegal[1]}, which real interviewers aren't allowed to ask. Try one about your experience instead.`;
  if (INSTRUCTIONS.test(q)) return "Practice questions are asked as written, so they can't give the interviewer instructions.";
  return null;
}

/** True if the text has slurs or strong profanity. */
export const hasProfanity = (text: string) => PROFANITY.test(text);

/** Longest best line on the share card (the feedback report asks for under 40 words). */
const MAX_QUOTE_CHARS = 280;
const LINK = /\bhttps?:\/\/|\bwww\.|\b[\w.-]+\.(com|net|org|io|co|ly|gg|xyz|me|app|dev)\b|@\w+\.\w+/i;

/**
 * The feedback report's best line, if it's fit for the share card, which carries the
 * app's name: not too long, no slurs or profanity, no links. Otherwise null (no quote).
 */
export function shareableQuote(quote: string | null | undefined): string | null {
  const q = quote?.replace(/\s+/g, " ").trim();
  if (!q || q.length > MAX_QUOTE_CHARS || hasProfanity(q) || LINK.test(q)) return null;
  return q;
}
