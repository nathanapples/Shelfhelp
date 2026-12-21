import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));

// A fake Hardcover whose answers each test sets.
let answer: (n: number) => { status: number; headers: Record<string, string>; body: unknown } = () => ({ status: 200, headers: {}, body: { data: {} } });
let calls = 0;
const server = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const a = answer(++calls);
    res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
    res.end(JSON.stringify(a.body));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.HARDCOVER_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/graphql`;
test.after(() => server.close());

const { hardcover, assertBudget, isRateLimited, heldUntil, HardcoverPausedError } = await import("../server/lib/hardcover.ts");
const { recentActivity } = await import("../server/lib/activity.ts");
const { spreadFor } = await import("../server/lib/normalize.ts");

const reset = () => String(Math.floor(Date.now() / 1000) + 3600);

test("after a daily 429, Shelfhelp stops asking Hardcover with that key until Retry-After passes", async () => {
  calls = 0;
  answer = () => ({
    status: 429,
    headers: { "retry-after": "3600", "x-ratelimit-daily-limit": "1000", "x-ratelimit-daily-remaining": "0", "x-ratelimit-daily-reset": reset() },
    body: { error: "Too many requests" },
  });
  const hc = hardcover("key-daily");
  await assert.rejects(hc.graphql("query A { books { id } }"), (e) => isRateLimited(e));
  assert.equal(calls, 1);
  // Every later request fails here, without reaching Hardcover.
  for (let i = 0; i < 5; i++) await assert.rejects(hc.graphql("query B { books { id } }"), (e) => e instanceof HardcoverPausedError);
  assert.equal(calls, 1);
  assert.ok(heldUntil("key-daily"));
  assert.throws(() => assertBudget("key-daily"), HardcoverPausedError);
  // Other keys are unaffected.
  assert.equal(heldUntil("key-other"), null);
});

test("background jobs pause when under 15% of the daily limit is left", async () => {
  calls = 0;
  answer = () => ({
    status: 200,
    headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "50", "x-ratelimit-daily-limit": "1000", "x-ratelimit-daily-remaining": "100", "x-ratelimit-daily-reset": reset() },
    body: { data: { books: [] } },
  });
  await hardcover("key-low").graphql("query C { books { id } }");
  assert.throws(() => assertBudget("key-low"), /Paused to save Hardcover's daily limit \(100 of 1000 left\)/);

  answer = () => ({
    status: 200,
    headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "50", "x-ratelimit-daily-limit": "1000", "x-ratelimit-daily-remaining": "400", "x-ratelimit-daily-reset": reset() },
    body: { data: { books: [] } },
  });
  await hardcover("key-ok").graphql("query D { books { id } }");
  assert.doesNotThrow(() => assertBudget("key-ok"));
});

test("queries Hardcover refuses are logged in Activity, once an hour each", async () => {
  answer = () => ({ status: 200, headers: {}, body: { errors: [{ message: "Query could scan a large table" }] } });
  const hc = hardcover("key-refused");
  await assert.rejects(hc.graphql("query DiscoverAuthors { books { id } }"));
  await assert.rejects(hc.graphql("query DiscoverAuthors { books { id } }"));
  const lines = recentActivity().filter((a: { message: string }) => a.message.includes("Hardcover refused DiscoverAuthors"));
  assert.equal(lines.length, 1);
  assert.match(lines[0].message, /could scan a large table/);
});

test("re-searches are spread per book, the same for the same book", () => {
  const week = 7 * 24 * 3600_000;
  const spreads = Array.from({ length: 200 }, (_, i) => spreadFor(`li_${i}`, week));
  assert.ok(spreads.every((s) => s >= 0 && s < week));
  assert.equal(spreadFor("li_1", week), spreadFor("li_1", week));
  // Spread across the week, not bunched on one day.
  const days = new Set(spreads.map((s) => Math.floor(s / (24 * 3600_000))));
  assert.equal(days.size, 7);
});

test("a short 429 (per-minute allowance) is waited out and retried once, not failed", async () => {
  calls = 0;
  answer = (n) =>
    n === 1
      ? { status: 429, headers: { "retry-after": "1", "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0" }, body: { error: "Too many requests" } }
      : { status: 200, headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "59" }, body: { data: { books: [{ id: 1 }] } } };
  const started = Date.now();
  const data = await hardcover("key-burst").graphql<{ books: { id: number }[] }>("query E { books { id } }");
  assert.equal(data.books[0]?.id, 1);
  assert.equal(calls, 2);
  assert.ok(Date.now() - started >= 900);
  assert.equal(heldUntil("key-burst"), null);
});
