import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));
process.env.HARDCOVER_TOKEN = "key";

let asked = 0;
let refuse = false;
/** Book id to the languages of its editions. */
const languages: Record<number, (string | null)[]> = { 1: ["German"], 2: ["French", "English"], 3: [null], 4: ["Spanish"] };
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    asked++;
    const { variables } = JSON.parse(raw);
    const books = variables.ids?.map((id: number) => ({ id, editions: languages[id].map((l, i) => ({ id: id * 10 + i, language: l && { language: l } })) }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(refuse ? { errors: [{ message: "refused" }] } : { data: { books, book_mappings: [] } }));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.HARDCOVER_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/graphql`;
test.after(() => server.close());

const { languageRank } = await import("../server/lib/normalize.ts");
const { chooseEdition, preferEnglish } = await import("../server/lib/reading.ts");
const { editionName } = await import("../server/lib/hardcover.ts");

const ed = (id: number, language: string | null, o: Record<string, unknown> = {}) =>
  ({
    id, format: "audiobook", title: null, narrators: [], publisher: null, language, releaseDate: null, audioSeconds: 1000,
    pages: null, asin: null, isbn13: null, isbn10: null, editionFormat: null, coverUrl: null, readers: 0, ...o,
  }) as never;

test("languages: English, then unknown, then the rest", () => {
  assert.deepEqual(["English", " english ", "English (US)", null, "", "German", "Englishtown"].map((l) => languageRank(l)), [0, 0, 0, 1, 1, 2, 2]);
  assert.equal(languageRank("German", "german"), 0);
});

test("the automatic edition is English even when another language is read more", () => {
  // Editions come most read first.
  assert.equal(chooseEdition([ed(1, "German"), ed(2, null), ed(3, "English"), ed(4, "English")], [], { audio: true })!.id, 3);
  assert.equal(chooseEdition([ed(1, "German"), ed(2, null)], [], { audio: true })!.id, 2);
  assert.equal(chooseEdition([ed(1, "German")], [], { audio: true })!.id, 1);
  // English without a length beats another language with one; among English ones a length helps.
  assert.equal(chooseEdition([ed(1, "German"), ed(2, "English", { audioSeconds: null })], [], { audio: true })!.id, 2);
  assert.equal(chooseEdition([ed(1, "English", { audioSeconds: null }), ed(2, "English")], [], { audio: true })!.id, 2);
});

test("the edition with the book's own ASIN still comes first, whatever its language", () => {
  assert.equal(chooseEdition([ed(1, "English"), ed(2, "German", { asin: "B000000002" })], [], { audio: true, asin: "B000000002" })!.id, 2);
});

test("ebooks and comics never get the audiobook edition", () => {
  const list = [
    ed(1, "English", { readers: 900, asin: "B000000001" }),
    ed(2, "German", { format: "ebook", audioSeconds: null, readers: 500 }),
    ed(3, "English", { format: "print", audioSeconds: null, readers: 400, isbn10: "0306406152" }),
    ed(4, "English", { format: "ebook", audioSeconds: null, readers: 5, asin: "B000000004" }),
    ed(5, "English", { format: "ebook", audioSeconds: null, readers: 50 }),
  ];
  const text = (o = {}) => chooseEdition(list, [], { audio: false, ...o })?.id;
  assert.equal(text(), 5);
  // Its own ISBN (either form) or ASIN decides, but an audiobook's ASIN doesn't.
  assert.equal(text({ isbn: "978-0-306-40615-7" }), 3);
  assert.equal(text({ asin: "B000000004" }), 4);
  assert.equal(text({ asin: "B000000001" }), 5);
  assert.equal(chooseEdition(list.slice(0, 1), [], { audio: false }), undefined);
});

test("an edition's name says its language when it isn't English", () => {
  assert.equal(editionName(ed(1, "German", { publisher: "Verlag" })), "Audiobook · Verlag · German");
  assert.equal(editionName(ed(1, "English", { publisher: "House" })), "Audiobook · House");
});

const cand = (id: number, score = 75, o: Record<string, unknown> = {}) =>
  ({ id, slug: null, title: "Emma", authors: [], coverUrl: null, seriesName: null, seriesPosition: null, releaseYear: null, score, titleSim: 1, authorSim: 1, idVia: [], notes: [], ...o }) as never;
const order = async (list: never[]) => (await preferEnglish(list)).map((c: { id: number }) => c.id);

test("of two equally good entries, the one with an English edition is matched", async () => {
  assert.deepEqual(await order([cand(1), cand(4), cand(2)]), [2, 1, 4]);
  // Unknown languages are left alone, and so is a pair with no English at all.
  assert.deepEqual(await order([cand(3), cand(2)]), [3, 2]);
  assert.deepEqual(await order([cand(1), cand(4)]), [1, 4]);
});

test("Hardcover isn't asked when there's nothing to choose between, or the ASIN or ISBN decided it", async () => {
  asked = 0;
  assert.deepEqual(await order([cand(1), cand(2, 60, { titleSim: 0.6 })]), [1, 2]);
  assert.deepEqual(await order([cand(1, 100, { idVia: ["asin"] }), cand(2, 98)]), [1, 2]);
  assert.deepEqual(await order([]), []);
  assert.equal(asked, 0);
});

test("the order stays when Hardcover refuses the question", async () => {
  refuse = true;
  assert.deepEqual(await order([cand(1), cand(2)]), [1, 2]);
});
