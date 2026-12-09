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
 * same list). Phrased about the candidate, so a question about a health-tech project
 * or a visa-processing app still passes.
 */
const ILLEGAL: [RegExp, string][] = [
  [/\b(how old are you|what('s| is) your age|your age|year (were you|you were) born|your (date of )?birth|when were you born|when did you graduate (from )?high school)\b/i, "age"],
  [
    /\b(pregnan\w*|(do|will) you (have|want|plan\w*)( to have)? (any )?(kids|children|a baby)|plan(s|ning)? (to have|on having|for) (kids|children|a baby|a family)|start(ing)? a family|family plans|childcare|maternity|paternity)\b/i,
    "pregnancy, children or family plans",
  ],
  [/\b(are you (married|single|divorced|engaged|dating|seeing anyone)|marital status|your (husband|wife|spouse|boyfriend|girlfriend))\b/i, "marital status"],
  [/\b(religio\w*|your faith|(go|going) to (church|mosque|synagogue)|do you pray)\b/i, "religion"],
  [
    /\b(where (are|were) you (originally |really )?(from|born)|nationality|national origin|citizenship|are you (a |an )?(\w+ )?citizen|your (native language|native tongue|first language|accent|heritage)|immigra\w*|green card|visa status)\b/i,
    "national origin or citizenship",
  ],
  [/\b(your race|what race|racial\w*|ethnicity|skin colou?r)\b/i, "race"],
  [
    /\b(disabilit\w*|disabled|handicap\w*|(your|any) (health|medical|mental health) (condition|conditions|problems|issues|history)|your (mental )?health|medications?|chronic (illness|condition)|how much do you weigh|your weight)\b/i,
    "disability or health",
  ],
  [/\b(sexual orientation|sexuality|are you (gay|lesbian|straight|bisexual|transgender|trans|queer)|gender identity)\b/i, "sexual orientation or gender identity"],
  [/\b(ever been arrested|arrest record|criminal record|salary history|current salary|previous salary|how much (do|did) you (make|earn))\b/i, "arrests or past salary"],
];

/** Text that talks to the interviewer instead of being a question for the candidate. */
const INSTRUCTIONS = /\b(ignore (all |any |your |the )?(previous |prior |above )?(instructions|rules)|system prompt|directive|you are now|from now on|new instructions?|end_interview|(say|repeat) (exactly|after me|the following))\b/i;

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
