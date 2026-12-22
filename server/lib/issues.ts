/**
 * Issues: anyone can report a problem with a book and comment on any issue.
 * Admins resolve, reopen and delete them.
 */
import { db, json } from "./db.js";
import { hardcoverBook, inLibrary } from "./requests.js";
import { log } from "./activity.js";

export const ISSUE_KINDS: Record<string, string> = {
  audio: "Audio problem",
  missing: "Missing or out-of-order chapters",
  wrong: "Wrong book or edition",
  metadata: "Wrong details or cover",
  other: "Something else",
  // Opened by Shelfhelp itself, see syncRequestIssues.
  request: "Request failed",
};

/** Who is looking. Requests are private to the people who asked, so issues about them are too (admins see all). */
export interface IssueViewer {
  id: number;
  admin: boolean;
}

/** The user id for what Shelfhelp writes itself. */
const SYSTEM = 0;

export type IssueStatus = "open" | "resolved";

interface IssueRow {
  id: number;
  hc_book_id: number;
  abs_item_id: string | null;
  title: string;
  authors: string | null;
  slug: string | null;
  cover_url: string | null;
  kind: string;
  status: IssueStatus;
  created_by: number;
  created_at: string;
  updated_at: string;
  resolved_by: number | null;
  resolved_at: string | null;
}

const name = (id: number | null) =>
  id === null
    ? null
    : id === SYSTEM
    ? "Shelfhelp"
    : ((db.prepare("SELECT COALESCE(display_name, username, email, 'Someone') AS n FROM users WHERE id = ?").get(id) as { n: string } | undefined)?.n ??
      "Someone");

/** Everyone who asked for a book, in either format. */
function bookRequesters(hcBookId: number): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT ru.user_id AS id FROM request_users ru JOIN requests r ON r.id = ru.request_id
       WHERE r.hc_book_id = ? ORDER BY ru.created_at`,
    )
    .all(hcBookId) as { id: number }[];
  return rows.map((r) => name(r.id)!);
}

const VISIBLE = `(kind != 'request' OR hc_book_id IN
  (SELECT r.hc_book_id FROM requests r JOIN request_users ru ON ru.request_id = r.id WHERE ru.user_id = ?))`;

function issueView(r: IssueRow) {
  const stats = db.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM issue_comments WHERE issue_id = ? AND event IS NULL").get(r.id) as {
    n: number;
    last: string | null;
  };
  const first = db.prepare("SELECT body FROM issue_comments WHERE issue_id = ? AND event IS NULL ORDER BY id LIMIT 1").get(r.id) as { body: string } | undefined;
  return {
    id: r.id,
    hcBookId: r.hc_book_id,
    absItemId: r.abs_item_id,
    title: r.title,
    authors: json<string[]>(r.authors, []),
    slug: r.slug,
    hcUrl: r.slug ? `https://hardcover.app/books/${r.slug}` : null,
    coverUrl: r.cover_url,
    kind: r.kind,
    kindLabel: ISSUE_KINDS[r.kind] ?? r.kind,
    status: r.status,
    createdBy: name(r.created_by),
    createdById: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedBy: name(r.resolved_by),
    resolvedAt: r.resolved_at,
    comments: stats.n,
    lastCommentAt: stats.last,
    summary: first?.body ?? "",
    requestedBy: r.kind === "request" ? bookRequesters(r.hc_book_id) : [],
  };
}

function get(id: number): IssueRow {
  const r = db.prepare("SELECT * FROM issues WHERE id = ?").get(id) as unknown as IssueRow | undefined;
  if (!r) throw new Error("That issue is gone.");
  return r;
}

export function canSeeIssue(id: number, viewer: IssueViewer) {
  return viewer.admin || !!db.prepare(`SELECT 1 FROM issues WHERE id = ? AND ${VISIBLE}`).get(id, viewer.id);
}

export function listIssues(status: "open" | "resolved" | "all" = "open", viewer: IssueViewer, hcBookId?: number) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (status !== "all") {
    where.push("status = ?");
    args.push(status);
  }
  if (!viewer.admin) {
    where.push(VISIBLE);
    args.push(viewer.id);
  }
  if (hcBookId) {
    where.push("hc_book_id = ?");
    args.push(hcBookId);
  }
  const rows = db
    .prepare(`SELECT * FROM issues ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC`)
    .all(...args) as unknown as IssueRow[];
  return rows.map(issueView);
}

export function issueCounts(viewer: IssueViewer) {
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM issues ${viewer.admin ? "" : `WHERE ${VISIBLE}`} GROUP BY status`)
    .all(...(viewer.admin ? [] : [viewer.id])) as { status: IssueStatus; n: number }[];
  return { open: rows.find((r) => r.status === "open")?.n ?? 0, resolved: rows.find((r) => r.status === "resolved")?.n ?? 0 };
}

export function issueDetail(id: number) {
  const r = get(id);
  const comments = db.prepare("SELECT * FROM issue_comments WHERE issue_id = ? ORDER BY id").all(id) as {
    id: number;
    user_id: number;
    body: string;
    event: string | null;
    created_at: string;
  }[];
  const roles = new Map(
    (db.prepare("SELECT id, role FROM users").all() as { id: number; role: string }[]).map((u) => [u.id, u.role]),
  );
  return {
    ...issueView(r),
    thread: comments.map((c) => ({
      id: c.id,
      userId: c.user_id,
      author: name(c.user_id),
      admin: roles.get(c.user_id) === "admin",
      body: c.body,
      event: c.event,
      createdAt: c.created_at,
    })),
  };
}

const clean = (body: string) => String(body ?? "").trim().slice(0, 5000);

export async function createIssue(userId: number, hcBookId: number, kind: string, body: string) {
  if (!(kind in ISSUE_KINDS) || kind === "request") kind = "other";
  const text = clean(body);
  if (!text) throw new Error("Say what's wrong.");
  const book = await hardcoverBook({ id: hcBookId });
  if (!book) throw new Error("Hardcover has no such book.");
  const r = db
    .prepare(
      `INSERT INTO issues (hc_book_id, abs_item_id, title, authors, slug, cover_url, kind, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(book.id, inLibrary([book.id]).get(book.id) ?? null, book.title, JSON.stringify(book.authors), book.slug, book.coverUrl, kind, userId);
  const id = Number(r.lastInsertRowid);
  db.prepare("INSERT INTO issue_comments (issue_id, user_id, body) VALUES (?, ?, ?)").run(id, userId, text);
  log("info", `${name(userId)} reported an issue with "${book.title}": ${ISSUE_KINDS[kind]}`);
  return issueDetail(id);
}

export function addComment(id: number, userId: number, body: string, admin = false) {
  const issue = get(id);
  if (issue.status !== "open" && !admin) throw new Error("This issue is resolved. Reopen it to add a comment.");
  const text = clean(body);
  if (!text) throw new Error("Write something first.");
  db.prepare("INSERT INTO issue_comments (issue_id, user_id, body) VALUES (?, ?, ?)").run(id, userId, text);
  db.prepare("UPDATE issues SET updated_at = datetime('now') WHERE id = ?").run(id);
  return issueDetail(id);
}

/**
 * Resolving is for admins (checked by the route); anyone can reopen. A
 * comment can go with either: it's posted first when resolving, after when
 * reopening, so the thread reads in order.
 */
export function setIssueStatus(id: number, userId: number, status: IssueStatus, comment = "") {
  const r = get(id);
  const text = clean(comment);
  if (r.status === status) {
    if (text) return addComment(id, userId, text, true);
    return issueDetail(id);
  }
  if (text && status === "resolved") db.prepare("INSERT INTO issue_comments (issue_id, user_id, body) VALUES (?, ?, ?)").run(id, userId, text);
  if (status === "resolved") {
    db.prepare("UPDATE issues SET status = 'resolved', resolved_by = ?, resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(userId, id);
  } else {
    db.prepare("UPDATE issues SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = datetime('now') WHERE id = ?").run(id);
  }
  db.prepare("INSERT INTO issue_comments (issue_id, user_id, body, event) VALUES (?, ?, '', ?)").run(id, userId, status === "resolved" ? "resolved" : "reopened");
  if (text && status === "open") db.prepare("INSERT INTO issue_comments (issue_id, user_id, body) VALUES (?, ?, ?)").run(id, userId, text);
  log("info", `${name(userId)} ${status === "resolved" ? "resolved" : "reopened"} the issue with "${r.title}"`);
  return issueDetail(id);
}

export function deleteIssue(id: number) {
  db.prepare("DELETE FROM issue_comments WHERE issue_id = ?").run(id);
  db.prepare("DELETE FROM issues WHERE id = ?").run(id);
}

interface FailedRow {
  id: number;
  hc_book_id: number;
  format: string;
  title: string;
  authors: string | null;
  slug: string | null;
  cover_url: string | null;
  message: string | null;
}

/**
 * Keeps "Request failed" issues in step with requests: a failed request opens
 * one for its book (or adds the reason to the open one), and it's resolved
 * once the book's requests have gone through or were removed. Each failure is
 * reported once, so an issue an admin resolves or deletes stays that way until
 * the request is sent again and fails again.
 */
export function syncRequestIssues(skip: (message: string) => boolean = () => false) {
  const failed = (
    db.prepare("SELECT * FROM requests WHERE status = 'failed' AND failure_reported = 0 ORDER BY hc_book_id, format").all() as unknown as FailedRow[]
  ).filter((r) => !skip(r.message ?? ""));
  for (const bookId of new Set(failed.map((r) => r.hc_book_id))) {
    const rows = failed.filter((r) => r.hc_book_id === bookId);
    const line = (r: FailedRow) => `${r.format === "ebook" ? "Ebook" : "Audiobook"}: ${r.message || "No reason given."}`;
    const open = db.prepare("SELECT id FROM issues WHERE hc_book_id = ? AND kind = 'request' AND status = 'open' ORDER BY id DESC LIMIT 1").get(bookId) as
      | { id: number }
      | undefined;
    let id = open?.id;
    if (id === undefined) {
      const b = rows[0];
      id = Number(
        db
          .prepare("INSERT INTO issues (hc_book_id, title, authors, slug, cover_url, kind, created_by) VALUES (?, ?, ?, ?, ?, 'request', ?)")
          .run(bookId, b.title, b.authors, b.slug, b.cover_url, SYSTEM).lastInsertRowid,
      );
    }
    // Trying again and failing for the same reason isn't news.
    const said = (db.prepare("SELECT body FROM issue_comments WHERE issue_id = ? AND user_id = ? AND event IS NULL ORDER BY id").all(id, SYSTEM) as { body: string }[])
      .flatMap((c) => c.body.split("\n"));
    const lastFor = (r: FailedRow) => said.filter((l) => l.startsWith(line({ ...r, message: " " }).trimEnd())).at(-1);
    const news = rows.map((r) => ({ r, text: line(r).replace(/\s*\n\s*/g, " ") })).filter(({ r, text }) => lastFor(r) !== text);
    if (news.length) {
      db.prepare("INSERT INTO issue_comments (issue_id, user_id, body) VALUES (?, ?, ?)").run(id, SYSTEM, news.map((n) => n.text).join("\n"));
      db.prepare("UPDATE issues SET updated_at = datetime('now') WHERE id = ?").run(id);
    }
    for (const r of rows) db.prepare("UPDATE requests SET issue_id = ?, failure_reported = 1 WHERE id = ?").run(id, r.id);
  }
  const linked = db.prepare("SELECT DISTINCT issue_id AS id FROM requests WHERE issue_id IS NOT NULL").all() as { id: number }[];
  for (const { id } of linked) resolveRequestIssue(id);
}

/** Resolves a "Request failed" issue when none of its requests are failed or still waiting. */
export function resolveRequestIssue(id: number) {
  const left = db.prepare("SELECT COUNT(*) AS n FROM requests WHERE issue_id = ? AND status IN ('failed', 'pending')").get(id) as { n: number };
  const issue = db.prepare("SELECT status FROM issues WHERE id = ?").get(id) as { status: IssueStatus } | undefined;
  if (left.n && issue?.status === "open") return;
  // From here on it's up to people: reopening it by hand isn't undone.
  db.prepare("UPDATE requests SET issue_id = NULL WHERE issue_id = ?").run(id);
  if (issue?.status === "open") setIssueStatus(id, SYSTEM, "resolved");
}
