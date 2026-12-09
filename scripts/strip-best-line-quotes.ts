// One-off: removes the verbatim best-line quote from interviews saved before the
// app stopped keeping it (only why it worked is kept now). Safe to run more than
// once. Run it by hand against the production database:
//
//   DATABASE_URL='postgres://...' npx tsx scripts/strip-best-line-quotes.ts          # count only
//   DATABASE_URL='postgres://...' npx tsx scripts/strip-best-line-quotes.ts --apply  # remove them

import { neon } from "@neondatabase/serverless";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL.");
  const sql = neon(url);
  const [{ count }] = await sql`SELECT count(*)::int AS count FROM interviews WHERE best_moment ? 'quote'`;
  console.log(`${count} saved interview(s) still have a best-line quote.`);
  if (!process.argv.includes("--apply")) {
    if (count) console.log("Run again with --apply to remove them.");
    return;
  }
  const rows = await sql`UPDATE interviews SET best_moment = best_moment - 'quote' WHERE best_moment ? 'quote' RETURNING id`;
  console.log(`Removed the quote from ${rows.length} interview(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
