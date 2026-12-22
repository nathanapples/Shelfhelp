import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));
const { ownedFormats } = await import("../server/lib/linking.ts");

test("an Audiobookshelf item says which formats it holds", () => {
  assert.deepEqual(ownedFormats({ duration: 31140, numAudio: 1, ebookFormat: null }), ["audiobook"]);
  assert.deepEqual(ownedFormats({ duration: 0, numAudio: 0, ebookFormat: "epub" }), ["ebook"]);
  assert.deepEqual(ownedFormats({ duration: 0, numAudio: 0, ebookFormat: "cbz" }), ["comic"]);
  assert.deepEqual(ownedFormats({ duration: 31140, numAudio: 1, ebookFormat: "epub" }), ["audiobook", "ebook"]);
});

test("without audio it's an ebook, even before the file type is known", () => {
  assert.deepEqual(ownedFormats({ duration: null, numAudio: null, ebookFormat: null }), ["ebook"]);
});
