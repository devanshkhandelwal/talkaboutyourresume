// Contact details the AI doesn't need to ask about someone's experience. Taken out
// of the resume text before it goes to Anthropic. Best effort: it catches the usual
// formats, not every one.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;

// Profile links that carry the person's handle (a repo link names its owner too).
const PROFILE_URL =
  /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com\/in|github\.com|gitlab\.com|twitter\.com|x\.com|instagram\.com|facebook\.com|medium\.com|behance\.net|dribbble\.com|leetcode\.com(?:\/u)?)\/[^\s|,;()<>]+/gi;

// 10 to 15 digits in 3 or more groups, optionally with a country code: (765) 555-0123,
// +44 20 7946 0958, 765.555.0123. Not touching other digits or letters.
const PHONE = /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?![\w])/g;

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

const isYear = (g: string) => /^(19[5-9]\d|20[0-3]\d)$/.test(g);

/** Emails, profile links and phone numbers: looked for on every line. */
function redactAnywhere(line: string): string {
  return line
    .replace(EMAIL, "[email]")
    .replace(PROFILE_URL, "[profile link]")
    .replace(PHONE, (m) => {
      const digits = m.replace(/\D/g, "");
      if (digits.length < 10 || digits.length > 15) return m;
      // "2019 2020 2021" is a list of years, not a phone number.
      const groups = m.match(/\d+/g) ?? [];
      if (groups.every(isYear)) return m;
      return "[phone]";
    });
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
      return header ? out.replace(STREET, "[address]").replace(ZIP, "$1") : out;
    })
    .join("\n");
}

/** "Jordan A. Lee" → "Jordan". The interviewer only needs a first name. */
export function firstName(name: string | null | undefined): string | null {
  const first = String(name ?? "").trim().split(/\s+/)[0];
  return first ? first.slice(0, 40) : null;
}
