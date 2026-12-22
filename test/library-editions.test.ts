import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));
process.env.HARDCOVER_TOKEN = "key";
process.env.LINK_PACE_MS = "0";

const asked: string[] = [];
let refuseBatch = false;
const edition = (id: number, asin: string, readers: number) => ({ id, asin, audio_seconds: 1000, reading_format_id: 2, users_count: readers, image: { url: `cover-${id}` } });
const ebook = { id: 13, reading_format_id: 4, users_count: 2, image: { url: "cover-13" } };
const editions = [edition(11, "B000000011", 900), edition(12, "B000000012", 5), ebook];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const { query, variables } = JSON.parse(raw);
    const name = query.match(/query (\w+)/)[1];
    asked.push(name);
    const body =
      name === "EditionsOfBooks"
        ? refuseBatch
          ? { errors: [{ message: "refused" }] }
          : { data: { books: variables.ids.map((id: number) => ({ id, editions })), book_mappings: [] } }
        : name === "AsinMappings"
          ? { data: { book_mappings: [] } }
          : { data: { editions } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.HARDCOVER_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/graphql`;
test.after(() => server.close());

const { db } = await import("../server/lib/db.ts");
const { linkView, refreshAutoEditions } = await import("../server/lib/linking.ts");

const cols = (db.prepare("PRAGMA table_info(abs_items)").all() as { name: string; notnull: number; dflt_value: unknown; type: string }[]);
function item(id: string, asin: string, duration: number, bookId: number) {
  const known: Record<string, string | number> = { id, library_id: "lib", title: `Book ${id}`, asin, duration, authors: "[]", narrators: "[]", series: "[]" };
  const use = cols.filter((c) => c.name in known || (c.notnull && c.dflt_value === null));
  db.prepare(`INSERT INTO abs_items (${use.map((c) => c.name).join(",")}) VALUES (${use.map(() => "?").join(",")})`).run(
    ...use.map((c) => known[c.name] ?? (/INT|REAL/.test(c.type) ? 0 : "")),
  );
  const book = JSON.stringify({ id: bookId, slug: "emma", title: "Emma", authors: [], coverUrl: "print" });
  db.prepare("INSERT INTO library_links (abs_item_id, library_id, status, hc_book_id, hc_book, updated_at) VALUES (?, 'lib', 'matched', ?, ?, '')").run(id, bookId, book);
}
const shown = (id: string) => linkView({}).rows.find((r) => r.absItemId === id)!;

test("the Library list shows the automatic edition's cover, ahead of the shelf's print edition", async () => {
  item("a", "B000000012", 1000, 1);
  item("b", "B0OTHER", 1000, 2);
  item("c", "", 0, 3);
  db.prepare("INSERT INTO hc_library (user_id, book_id, entry_id, status, refreshed_at, edition_cover, edition_id) VALUES (1, 1, 5, 1, '', 'shelf-print', 77)").run();
  assert.equal(shown("a").hcBook!.coverUrl, "shelf-print");
  await refreshAutoEditions();
  assert.deepEqual(asked, ["EditionsOfBooks"]);
  // By ASIN, else the most read audiobook; ebooks get the ebook edition.
  assert.equal(shown("a").hcBook!.coverUrl, "cover-12");
  assert.equal(shown("a").hcBook!.editionId, 12);
  assert.equal(shown("b").hcBook!.coverUrl, "cover-11");
  assert.equal(shown("c").hcBook!.coverUrl, "cover-13");
  // The linked book says what shelf it's on.
  assert.equal(linkView({ viewerId: 1 }).rows.find((r) => r.absItemId === "a")!.mine?.status, 1);
  // Known now: not asked again until the book or its ASIN changes.
  await refreshAutoEditions();
  assert.equal(asked.length, 1);
  db.prepare("UPDATE abs_items SET asin = 'B000000011' WHERE id = 'a'").run();
  await refreshAutoEditions();
  assert.equal(shown("a").hcBook!.editionId, 11);
});

test("an edition picked by hand comes first", () => {
  db.prepare("UPDATE library_links SET hc_edition = ? WHERE abs_item_id = 'a'").run(JSON.stringify({ id: 99, bookId: 1, name: "x", coverUrl: "picked" }));
  assert.equal(shown("a").hcBook!.coverUrl, "picked");
  assert.equal(shown("a").hcBook!.editionId, 99);
});

test("books are looked up one by one when Hardcover refuses the query for several", async () => {
  refuseBatch = true;
  item("d", "", 1000, 4);
  await refreshAutoEditions();
  assert.equal(shown("d").hcBook!.coverUrl, "cover-11");
});
