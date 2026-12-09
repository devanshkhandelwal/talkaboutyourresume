import { inflateRawSync } from "node:zlib";
import type { UploadOutcome } from "./limits";

// Text from an uploaded resume, with limits that keep a hostile file from taking
// down the server: a size cap, a check that the bytes really are a PDF or a DOCX,
// a page cap for PDFs, an unzipped-size cap for DOCX (checked by actually
// unzipping, since a zip bomb can lie in its headers), and an overall time limit.
// Server only.

/** Under Vercel's 4.5 MB request limit, so the friendly error is ours, not a bare 413. */
export const MAX_RESUME_BYTES = 4 * 1024 * 1024;
const MAX_PDF_PAGES = 10;
const MAX_DOCX_UNZIPPED = 20 * 1024 * 1024;
const MAX_DOCX_ENTRIES = 2000;
/** More than any resume; the prompt takes this much anyway. */
export const MAX_RESUME_CHARS = 20_000;
const PARSE_TIMEOUT_MS = 15_000;

/** A file we won't read, with the message for the person and the outcome for /stats. */
export class ResumeFileError extends Error {
  constructor(
    message: string,
    readonly outcome: UploadOutcome,
    readonly status = 422,
  ) {
    super(message);
  }
}

const tooSlow = () => new ResumeFileError("That file took too long to read. Try exporting it again as a PDF.", "error");
const tooBig = (why: string, fix = "Try exporting a shorter PDF.") => new ResumeFileError(`That file is too big to read: ${why}. ${fix}`, "too_big", 413);
/** For a Word document, whose fix is a smaller document, not a PDF. */
const docxTooBig = (why: string) => tooBig(why, "Try saving a copy without large images or embedded files.");

function isPdf(b: Uint8Array) {
  // "%PDF-", allowed a little junk in front, as readers allow.
  const head = Buffer.from(b.subarray(0, 1024)).toString("latin1");
  return head.includes("%PDF-");
}
const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/**
 * Throws unless the DOCX unzips to at most MAX_DOCX_UNZIPPED in all. Reads the zip's
 * central directory, then inflates each entry with a hard output cap: the sizes a
 * zip declares can't be trusted, and the library that reads DOCX would trust them.
 * It runs synchronously, so no timer can stop it: the work is bounded instead (at
 * most MAX_DOCX_ENTRIES parts and MAX_DOCX_UNZIPPED inflated in all), and it gives
 * up between parts once `deadline` (a Date.now() time) has passed.
 */
export function checkDocxSize(buf: Buffer, deadline = Infinity): void {
  const bad = () => new ResumeFileError("That doesn't look like a Word document. Please upload a PDF or DOCX file.", "unreadable");
  // End of central directory: signature 0x06054b50, within the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (entries > MAX_DOCX_ENTRIES) throw docxTooBig("too many parts");
  let budget = MAX_DOCX_UNZIPPED;
  for (let n = 0; n < entries; n++) {
    if (Date.now() > deadline) throw tooSlow();
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad();
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const declared = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    // 0xFFFFFFFF means ZIP64, which no real resume needs.
    if (compressed === 0xffffffff || declared === 0xffffffff || declared > budget) throw docxTooBig("it unzips to over 20 MB");
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    if (data.length !== compressed) throw bad();
    let size: number;
    if (method === 0) size = compressed;
    else if (method === 8) {
      try {
        size = inflateRawSync(data, { maxOutputLength: budget + 1 }).length;
      } catch (err) {
        if (err instanceof RangeError || (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw docxTooBig("it unzips to over 20 MB");
        throw bad();
      }
    } else throw bad();
    if (size > budget) throw docxTooBig("it unzips to over 20 MB");
    budget -= size;
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
}

/** Stops at the next page, and tears the PDF down, once `signal` aborts (the time limit). */
async function pdfText(buf: Uint8Array, signal: AbortSignal): Promise<string> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(buf);
  const destroy = () => void pdf.loadingTask.destroy().catch(() => {});
  signal.addEventListener("abort", destroy, { once: true });
  try {
    if (signal.aborted) throw tooSlow();
    if (pdf.numPages > MAX_PDF_PAGES) throw tooBig(`it has more than ${MAX_PDF_PAGES} pages`);
    // Page by page, stopping once there's enough text (as unpdf's extractText joins them).
    const pages: string[] = [];
    let chars = 0;
    for (let i = 1; i <= pdf.numPages && chars < MAX_RESUME_CHARS; i++) {
      if (signal.aborted) throw tooSlow();
      const content = await (await pdf.getPage(i)).getTextContent();
      const text = content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
      pages.push(text);
      chars += text.length;
    }
    return pages.join("\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n");
  } finally {
    signal.removeEventListener("abort", destroy);
    destroy();
  }
}

async function docxText(buf: Buffer, deadline: number): Promise<string> {
  checkDocxSize(buf, deadline);
  const mammoth = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: buf });
  return value;
}

/** The resume's text, at most MAX_RESUME_CHARS. Throws ResumeFileError for a file we won't read. */
export async function extractResumeText(file: File): Promise<string> {
  if (file.size > MAX_RESUME_BYTES) throw tooBig("it's over 4 MB", "Try a smaller file.");
  const buf = new Uint8Array(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  const pdf = name.endsWith(".pdf") || file.type === "application/pdf";
  if (pdf && !isPdf(buf)) throw new ResumeFileError("That doesn't look like a PDF. Please upload a PDF or DOCX file.", "unreadable");
  if (!pdf && !name.endsWith(".docx")) throw new ResumeFileError("Please upload a PDF or DOCX file.", "unreadable", 400);
  if (!pdf && !isZip(buf)) throw new ResumeFileError("That doesn't look like a Word document. Please upload a PDF or DOCX file.", "unreadable");

  // The clock starts before any parsing, so the DOCX size check counts against it too.
  // When it runs out, the PDF is torn down rather than left parsing in the background.
  const abort = new AbortController();
  const deadline = Date.now() + PARSE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(tooSlow());
    }, PARSE_TIMEOUT_MS);
  });
  let work = pdf ? pdfText(buf, abort.signal) : docxText(Buffer.from(buf), deadline);
  // A damaged file is the person's to fix, not a server error.
  work = work.catch((err) => {
    if (err instanceof ResumeFileError) throw err;
    // Torn down at the time limit: the caller already has its answer.
    if (abort.signal.aborted) throw tooSlow();
    console.warn("[resume] parser failed", err instanceof Error ? err.message : err);
    throw new ResumeFileError("We couldn't open that file. It may be damaged: try exporting it again as a PDF.", "unreadable");
  });
  try {
    return (await Promise.race([work, timeout])).slice(0, MAX_RESUME_CHARS * 2);
  } finally {
    clearTimeout(timer);
    work.catch(() => {});
  }
}
