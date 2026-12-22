import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));
const { db } = await import("../server/lib/db.ts");
const { canSeeIssue, deleteIssue, issueCounts, issueDetail, listIssues, setIssueStatus, syncRequestIssues } = await import("../server/lib/issues.ts");
const { forgetRequest } = await import("../server/lib/requests.ts");

const admin = { id: 1, admin: true };
const reader = db.prepare("INSERT INTO users (username, role) VALUES ('alex', 'user')").run().lastInsertRowid as number;
const other = db.prepare("INSERT INTO users (username, role) VALUES ('sam', 'user')").run().lastInsertRowid as number;

function request(book: number, format: string, message: string) {
  const now = new Date().toISOString();
  const id = Number(
    db
      .prepare("INSERT INTO requests (hc_book_id, format, title, authors, requested_by, status, message, requested_at, updated_at) VALUES (?, ?, 'Emma', '[]', '2', 'failed', ?, ?, ?)")
      .run(book, format, message, now, now).lastInsertRowid,
  );
  db.prepare("INSERT INTO request_users (request_id, user_id) VALUES (?, ?)").run(id, reader);
  return id;
}
const set = (id: number, status: string, message = "") => db.prepare("UPDATE requests SET status = ?, message = ?, failure_reported = 0 WHERE id = ?").run(status, message, id);
const open = (book: number) => listIssues("open", admin, book);

test("a book's failed formats share one issue, which resolves once both went through", () => {
  const a = request(1, "audiobook", "Nothing found.");
  const e = request(1, "ebook", "Chaptarr has no root folder for ebooks.");
  syncRequestIssues();
  syncRequestIssues();
  assert.equal(open(1).length, 1);
  assert.equal(open(1)[0].kindLabel, "Request failed");
  assert.equal(open(1)[0].summary, "Audiobook: Nothing found.\nEbook: Chaptarr has no root folder for ebooks.");
  assert.deepEqual(open(1)[0].requestedBy, ["alex"]);
  // The same reason again adds nothing; a new reason is added.
  set(a, "failed", "Nothing found.");
  syncRequestIssues();
  assert.equal(open(1)[0].comments, 1);
  set(a, "failed", "Something new.");
  syncRequestIssues();
  assert.equal(open(1)[0].comments, 2);
  const id = open(1)[0].id;
  set(a, "requested");
  syncRequestIssues();
  assert.equal(open(1).length, 1);
  set(e, "pending");
  syncRequestIssues();
  assert.equal(open(1).length, 1);
  set(e, "requested");
  syncRequestIssues();
  assert.equal(open(1).length, 0);
  assert.equal(issueDetail(id).resolvedBy, "Shelfhelp");
  // Reopened by a person: left alone.
  setIssueStatus(id, 1, "open");
  syncRequestIssues();
  assert.equal(open(1).length, 1);
});

test("an issue an admin resolved or deleted only comes back when the request fails again", () => {
  const a = request(2, "audiobook", "Nope.");
  syncRequestIssues();
  setIssueStatus(open(2)[0].id, 1, "resolved");
  syncRequestIssues();
  assert.equal(open(2).length, 0);
  set(a, "failed", "Nope.");
  syncRequestIssues();
  assert.equal(open(2).length, 1);
  deleteIssue(open(2)[0].id);
  syncRequestIssues();
  assert.equal(open(2).length, 0);
});

test("removing the request resolves its issue", () => {
  const a = request(3, "ebook", "Nope.");
  syncRequestIssues();
  forgetRequest(a, 1, true);
  assert.equal(open(3).length, 0);
});

test("only admins and whoever asked see it", () => {
  request(4, "ebook", "Nope.");
  syncRequestIssues();
  const id = open(4)[0].id;
  assert.equal(canSeeIssue(id, { id: reader, admin: false }), true);
  assert.equal(canSeeIssue(id, { id: other, admin: false }), false);
  assert.equal(listIssues("open", { id: other, admin: false }).length, 0);
  assert.equal(issueCounts({ id: other, admin: false }).open, 0);
  assert.ok(issueCounts(admin).open >= 1);
});

test("connection failures are left to the automatic resend", () => {
  request(5, "ebook", "Couldn't reach Chaptarr at http://x (timeout).");
  syncRequestIssues((m) => m.startsWith("Couldn't reach"));
  assert.equal(open(5).length, 0);
});
