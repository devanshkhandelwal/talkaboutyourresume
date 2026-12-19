// Contact details the AI doesn't need to ask about someone's experience. Taken out
// of the resume text before it goes to Anthropic. Best effort: it catches the usual
// formats, not every one.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;

// Profile links that carry the person's handle (a repo link names its owner too).
const PROFILE_URL =
  /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com\/in|github\.com|gitlab\.com|twitter\.com|x\.com|instagram\.com|facebook\.com|medium\.com|behance\.net|dribbble\.com|leetcode\.com(?:\/u)?)\/[^\s|,;()<>]+/gi;

// Written to dodge scrapers: "jlee(at)purdue.edu", "jlee [at] purdue [dot] edu".
const AT_EMAIL = /[A-Z0-9._%+-]+\s*[[(]\s*at\s*[\])]\s*[A-Z0-9-]+(?:\s*(?:\.|[[(]\s*dot\s*[\])])\s*[A-Z0-9-]+)+/gi;

// Phone numbers, never touching other digits or letters:
// - with a country code: +91 98765 43210, +44 20 7946 0958, +33 1 23 45 67 89 (8 to 15 digits);
// - North American with separators: (765) 555-0123, 765.555.0123, 1-765-555-0123;
// - a bare 10 or 11 digit run, but only in the contact header ("1500000000 API calls" is a metric).
const PHONE_INTL = /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){2,6}(?!\w)/g;
const PHONE_NANP = /(?<![\w+])(?:1[\s.-])?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\w)/g;
const PHONE_BARE = /(?<![\w+.,])\d{10,11}(?![\w.,])/g;

// Addresses and ZIP codes are only looked for in the contact header (the first few
// lines, and any line with an email, phone number or profile link): elsewhere the
// same shapes are ordinary resume lines ("200 Teams At HackMIT Place", "CS 18000").
const HEADER_LINES = 6;

// A house number, up to four capitalised words, then a street type: "123 North Main St., Apt 4".
const STREET =
  /\b\d{1,6}\s+(?:[A-Z][\w'.-]*\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Circle|Cir|Parkway|Pkwy|Highway|Hwy)\b\.?(?:,?\s*(?:Apt|Apartment|Suite|Ste|Unit|#)\.?\s*[\w-]+)?/g;

// A US ZIP after a state code: keeps "IN", drops "47906".
const STATES =
  "AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|PR";
const ZIP = new RegExp(`\\b(${STATES}),?\\s+\\d{5}(?:-\\d{4})?\\b`, "g");

/** Emails, profile links and phone numbers: looked for on every line. */
function redactAnywhere(line: string): string {
  return line
    .replace(EMAIL, "[email]")
    .replace(AT_EMAIL, "[email]")
    .replace(PROFILE_URL, "[profile link]")
    .replace(PHONE_INTL, (m) => {
      const digits = m.replace(/\D/g, "").length;
      return digits >= 8 && digits <= 15 ? "[phone]" : m;
    })
    .replace(PHONE_NANP, "[phone]");
}

/** The resume text with most contact details replaced: emails, phone numbers, profile links, and the street address and ZIP in the header. */
export function redactContact(text: string): string {
  let seen = 0;
  return text
    .split("\n")
    .map((line) => {
      if (line.trim()) seen++;
      const out = redactAnywhere(line);
      const header = seen <= HEADER_LINES || out !== line;
      return header ? out.replace(PHONE_BARE, "[phone]").replace(STREET, "[address]").replace(ZIP, "$1") : out;
    })
    .join("\n");
}

const TITLE = /^(dr|mr|mrs|ms|mx|miss|prof|professor)\.?$/i;

/** "Jordan A. Lee", "Dr. Jordan Lee" or "Lee, Jordan" → "Jordan". The interviewer only needs a first name. */
export function firstName(name: string | null | undefined): string | null {
  let s = String(name ?? "").trim();
  // "Last, First Middle": the given names come after the comma.
  const comma = s.indexOf(",");
  if (comma > 0 && s.slice(comma + 1).trim()) s = s.slice(comma + 1).trim();
  const words = s.split(/\s+/).filter((w) => w && !TITLE.test(w));
  return words[0] ? words[0].slice(0, 40) : null;
}
