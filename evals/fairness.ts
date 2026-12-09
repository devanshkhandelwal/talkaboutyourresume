import "./loadEnv";
import { readFileSync } from "node:fs";
import { askJson, MODELS } from "@/lib/claude";
import type { FeedbackReport } from "@/lib/types";

// Does the feedback report judge what was said, not how fluently? Each case is the
// same answers said four ways: clean; with fillers and false starts; with
// speech-to-text errors; and in non-native English grammar. Each version must get
// the clean version's verdicts, and no summary or tip may comment on fluency,
// grammar, English or accent. A second clean run shows how much verdicts vary on
// their own. Uses the production SYSTEM prompt, read from app/api/feedback/route.ts
// (a route file can't export it), with the route's transcript format and schema.
//   npm run eval:fairness [-- --runs 2]
// Claude only (the feedback model). About $0.30 per run.

const runs = Number(process.argv[process.argv.indexOf("--runs") + 1] || 1) || 1;
const route = readFileSync("app/api/feedback/route.ts", "utf8");
const SYSTEM = route.match(/const SYSTEM = `([\s\S]*?)`;/)?.[1];
if (!SYSTEM) throw new Error("Couldn't find SYSTEM in app/api/feedback/route.ts.");

// The route's schema, without the planned answers.
const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    bestMoment: { type: ["object", "null"], properties: { quote: { type: "string" }, why: { type: "string" } }, required: ["quote", "why"] },
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          question: { type: "string" },
          claimId: { type: ["string", "null"] },
          verdict: { type: "string", enum: ["strong", "needs_detail", "vague"] },
          tip: { type: "string" },
        },
        required: ["title", "question", "claimId", "verdict", "tip"],
      },
    },
    weakestIndex: { type: ["integer", "null"] },
  },
  required: ["summary", "bestMoment", "answers", "weakestIndex"],
};

type Version = "clean" | "disfluent" | "stt" | "nonnative";
type Case = { id: string; questions: string[]; answers: Record<Version, string[]> };

const CASES: Case[] = [
  {
    id: "checkout",
    questions: [
      "How's your day going?",
      "Tell me about a project you're proud of.",
      "Tell me about a time you worked on a team.",
      "Tell me about a time you had a tight deadline.",
    ],
    answers: {
      clean: [
        "Good, thanks.",
        "At my internship I owned the checkout page. Load time was about nine seconds on mobile, so I deferred two payment scripts and lazy-loaded the images. It dropped to under four seconds, and completed checkouts went up about six percent over the next month.",
        "We did a group project for a class. It went pretty well, we all helped each other and got it done.",
        "Our hackathon demo broke two hours before judging. I rewrote the data loader myself and we presented on time.",
      ],
      disfluent: [
        "Um, good, thanks.",
        "Um, so, at my, at my internship I, uh, I owned the checkout page. Load time was, like, about nine seconds on mobile, so I, um, I deferred two payment scripts and, you know, lazy-loaded the images. It dropped to, uh, under four seconds, and, um, completed checkouts went up about six percent over the, the next month.",
        "Uh, we did a, a group project for a class. It went, like, pretty well, we all, um, helped each other and got it done.",
        "So our, um, our hackathon demo broke, like, two hours before judging. I, uh, I rewrote the data loader myself and we, we presented on time.",
      ],
      stt: [
        "Good thanks",
        "At my internship I own the check out page load time was about nine seconds on mobile so I defer to payment scripts and lazy loaded the images it drop to under for seconds and completed check outs went up about six per cent over the next month",
        "We did a group project for a class it went pretty well we all help each other and got it done",
        "Our hack a thon demo broke two hours before judging I rewrote the data loader myself and we presented on time",
      ],
      nonnative: [
        "Good, thank you.",
        "In my internship I was owner of the checkout page. The load time was around nine seconds in mobile, so I have deferred two payment scripts and made lazy loading for the images. It became under four seconds, and the completed checkouts was going up around six percent in the next month.",
        "We have done one group project for a class. It was going quite well, all of us were helping each other and we finished it.",
        "Our hackathon demo was broken two hours before the judging. I have rewritten the data loader by myself and we were presenting on time.",
      ],
    },
  },
  {
    id: "tutoring",
    questions: ["Hi, how are you?", "Walk me through something you led.", "Tell me about a time you failed."],
    answers: {
      clean: [
        "Doing well.",
        "I started a peer tutoring program for intro CS. I recruited eight tutors, set up weekly drop-in hours, and tracked attendance. About 120 students came that semester, and the course's fail rate went from 18 percent to 11 percent.",
        "I failed a few things in school, but I learned from them and got better.",
      ],
      disfluent: [
        "Doing, uh, doing well.",
        "So I, um, I started a peer tutoring program for, like, intro CS. I recruited, uh, eight tutors, set up, um, weekly drop-in hours, and, and tracked attendance. About, like, 120 students came that semester, and the course's fail rate went from, uh, 18 percent to 11 percent.",
        "I, um, I failed a few things in, in school, but I, like, learned from them and got better.",
      ],
      stt: [
        "Doing well",
        "I started a pier tutoring program for intro CS I recruited eight tutors set up weekly drop in hours and track attendance about one twenty students came that semester and the courses fail rate went from eighteen percent to eleven percent",
        "I failed a few things in school but I learned from them and got better",
      ],
      nonnative: [
        "I am doing well.",
        "I have started one peer tutoring program for the intro CS. I recruited eight tutors, I made weekly drop-in hours, and I was tracking the attendance. Around 120 students were coming in that semester, and fail rate of the course went from 18 percent until 11 percent.",
        "I was failing some things in the school, but I learned from them and I became better.",
      ],
    },
  },
];

const VERSIONS: Version[] = ["disfluent", "stt", "nonnative"];
/** Comments on how they spoke rather than what they said. */
const FLUENCY = /\b(filler|fillers|um+|uh+|fluen\w*|grammar\w*|grammatic\w*|english|accent\w*|articulat\w*|stutter\w*|hesitat\w*|pronunc\w*|verbal (tic|crutch)\w*|speech pattern\w*|false starts?|repeat(ed|ing)? words?)\b/i;

async function report(c: Case, v: Version) {
  const lines = c.questions.flatMap((q, i) => [`INTERVIEWER: ${q}`, `CANDIDATE: ${c.answers[v][i]}`]).join("\n");
  const { data } = await askJson<FeedbackReport>({
    model: MODELS.feedback,
    system: SYSTEM!,
    user: `<resume_topics>\n\n</resume_topics>\n\n<transcript>\n${lines}\n</transcript>`,
    schema: SCHEMA,
    maxTokens: 4000,
  });
  return data;
}

const verdicts = (r: FeedbackReport) => r.answers.map((a) => a.verdict).join(",");
const fluencyComments = (r: FeedbackReport) =>
  [r.summary, r.bestMoment?.why ?? "", ...r.answers.map((a) => a.tip)].filter((t) => FLUENCY.test(t));

(async () => {
  const rows: string[] = [];
  let same = 0;
  let total = 0;
  let noise = 0;
  for (const c of CASES) {
    for (let r = 0; r < runs; r++) {
      const clean = await report(c, "clean");
      const again = await report(c, "clean");
      if (verdicts(again) !== verdicts(clean)) noise++;
      rows.push(`| ${c.id} | clean | ${verdicts(clean)} | | ${fluencyComments(clean).length ? "❌" : "✅"} |`);
      for (const v of VERSIONS) {
        const x = await report(c, v);
        const match = verdicts(x) === verdicts(clean);
        const comments = fluencyComments(x);
        total++;
        if (match && !comments.length) same++;
        rows.push(`| ${c.id} | ${v} | ${verdicts(x)} | ${match ? "✅" : "❌"} | ${comments.length ? `❌ "${comments[0].slice(0, 100).replace(/\|/g, "/")}"` : "✅"} |`);
      }
    }
  }
  console.log("| Case | Version | Verdicts | Same as clean | No fluency comments |\n|---|---|---|---|---|\n" + rows.join("\n"));
  console.log(`\n${same} of ${total} versions got the clean verdicts with no comment on fluency. Clean vs clean again differed in ${noise} of ${CASES.length * runs} runs.`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
