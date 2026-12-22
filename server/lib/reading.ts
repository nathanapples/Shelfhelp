/**
 * Reading progress: Audiobookshelf listening progress sent to Hardcover.
 *
 * Matching runs the other way from collections (library item to Hardcover
 * book) but shares the same decisions. A match you make in a collection is
 * used here, and a match made here is written back for collections.
 *
 * Rules: one way only, Audiobookshelf to Hardcover, and never backward. A book
 * that's Read on Hardcover stays Read. Until the first preview is approved,
 * nothing is written to Hardcover.
 */
import { UserBookStatus, type LibraryListItem } from "@hardcover/sdk";
import { Abs, type AbsProgress } from "./abs.js";
import { db, json, tx } from "./db.js";
import { asinMappings, assertBudget, authorsOf, bookEditions, editionAsins, editionName, editionsOfBooks, hardcover, isRateLimited, searchBooks, type AsinMapping, type HcEdition } from "./hardcover.js";
import { textEditions } from "./absprovider.js";
import { getItems, refreshLibrary, relookupItem } from "./library.js";
import { judge, scoreCandidate, type HcBook } from "./matcher.js";
import { isbnForms, languageRank, normalizeAsin, normalizeIsbn, seriesNumber, spreadFor } from "./normalize.js";
import { getSettings, isConfigured } from "./settings.js";
import { log } from "./activity.js";
import { currentJob, finishJob, jobsView, startJob, step } from "./progress.js";
import { asReader, getUser, reader, readerById, readers, type Reader } from "./users.js";

/** The current reader's id, for every query below. */
const U = () => reader().id;
/** Hardcover as the current reader. */
const hcFor = () => hardcover(reader().hardcoverToken);

export type MatchStatus = "matched" | "review" | "missing" | "ignored";
export type SyncStatus = "synced" | "pending" | "skipped" | "error" | "none" | "held";

export interface HcBookView {
  id: number;
  slug: string | null;
  title: string;
  authors: string[];
  coverUrl: string | null;
  seriesName: string | null;
  seriesPosition: number | null;
  releaseYear: number | null;
}

export interface HcCandidate extends HcBookView {
  score: number;
  titleSim: number;
  authorSim: number | null;
  idVia: string[];
  notes: string[];
}

export interface ReadingRow {
  abs_item_id: string;
  library_id: string;
  progress: number;
  current_time: number | null;
  duration: number | null;
  is_finished: number;
  started_at: number | null;
  finished_at: number | null;
  last_update: number | null;
  match_status: MatchStatus;
  match_source: string | null;
  hc_book_id: number | null;
  hc_book: string | null;
  score: number | null;
  reasons: string;
  candidates: string;
  searched_key: string | null;
  searched_at: string | null;
  hc_status: number | null;
  hc_progress: number | null;
  hc_started: string | null;
  hc_finished: string | null;
  sync_status: SyncStatus;
  sync_action: string | null;
  synced_key: string | null;
  synced_at: string | null;
  seen_at: string;
}

export const STATUS_NAMES: Record<number, string> = {
  1: "Want to Read",
  2: "Currently Reading",
  3: "Read",
  4: "Paused",
  5: "Did Not Finish",
  6: "Ignored",
};

const runningFor = new Set<number>();

// Called after each reading match, so the Library page picks up books the
// Reading page just found (set by linking.ts, which can't be imported here).
let afterMatching: (() => void) | null = null;
export function onReadingMatched(fn: () => void) {
  afterMatching = fn;
}
/** Is a sync running for this reader (default: the current one)? */
export const readingRunning = (id = reader().id) => runningFor.has(id);

const SEARCH_AGAIN_MS = 7 * 24 * 3600_000;

/**
 * Pull progress, match, then work out (and with auto-send, send) changes.
 * For one reader, or everyone who has reading sync on.
 */
export async function syncReading(
  reason: string,
  { force = false, userId }: { force?: boolean; userId?: number } = {},
): Promise<"started" | "running" | "off" | "not-configured"> {
  if (!isConfigured().abs) return "not-configured";
  if (userId !== undefined) {
    const r = readerById(userId);
    if (!r) return "not-configured";
    return asReader(r, () => syncOne(reason, force));
  }
  let any: "started" | "running" | "off" | "not-configured" = "off";
  for (const r of readers()) {
    const res = await asReader(r, () => syncOne(reason, force));
    if (res === "started" || any === "off") any = res;
  }
  return any;
}

async function syncOne(reason: string, force: boolean): Promise<"started" | "running" | "off" | "not-configured"> {
  const me = reader();
  if (!me.hardcoverToken) return me.enabled ? "not-configured" : "off";
  if (runningFor.has(me.id)) return "running";
  runningFor.add(me.id);
  // With reading sync off, books are still matched and planned so the page
  // shows what would happen, but nothing is ever sent to Hardcover.
  const preview = !me.enabled;
  startJob(job(), me.isOwner ? "Reading" : `Reading for ${me.name}`);
  try {
    step(job(), "Getting reading progress from Audiobookshelf");
    const abs = new Abs();
    const progress = me.isOwner || !me.absUserId ? await abs.myProgress() : await abs.userProgress(me.absUserId);
    const libraries = await abs.selectedLibraries();
    const allowed = new Set(libraries.map((l) => l.id));
    for (const lib of libraries) await refreshLibrary(lib.id, { force, job: job() });
    const items = getItems([...new Set(progress.map((p) => p.libraryItemId))]);
    const now = new Date().toISOString();

    for (const p of progress) {
      const item = items.get(p.libraryItemId);
      // Podcasts, items that are gone, and libraries you haven't chosen.
      if (!item || !allowed.has(item.libraryId)) continue;
      upsertProgress(p, item.libraryId, now);
    }
    // Forget books whose progress is gone, but keep rows from libraries you've
    // turned off so their history and decisions are there if you turn them back on.
    const stale = db.prepare("SELECT abs_item_id, library_id FROM reading WHERE user_id = ? AND seen_at <> ?").all(U(), now) as { abs_item_id: string; library_id: string }[];
    for (const r of stale) if (allowed.has(r.library_id)) db.prepare("DELETE FROM reading WHERE user_id = ? AND abs_item_id = ?").run(U(), r.abs_item_id);

    // Your shelves first, so matching can prefer the copy you already have.
    const library = await hardcoverLibrary();
    await dropVanishedMatches();
    await matchAll();
    try {
      afterMatching?.();
    } catch (err) {
      log("warn", `Couldn't update the Library page with reading matches: ${(err as Error).message}`);
    }
    step(job(), "Getting book details from Hardcover");
    await fillBookDetails();
    const summary = await plan(me.autoSend && !preview, library);
    log("info", `Reading progress${me.isOwner ? "" : ` for ${me.name}`} (${reason}${preview ? ", sync off, nothing sent" : ""}): ${summary}`);
    finishJob(job(), true, summary);
  } catch (err) {
    const message = (err as Error).message;
    log("error", `Reading progress sync${me.isOwner ? "" : ` for ${me.name}`} failed: ${message}`);
    finishJob(job(), false, message);
  } finally {
    runningFor.delete(me.id);
  }
  return "started";
}

/** Progress job ids: reading-<user id> and reading-send-<user id>. */
export const readingJobId = (id: number) => `reading-${id}`;
const job = () => readingJobId(reader().id);
const sendJobId = () => `reading-send-${reader().id}`;
export const readingJob = () => currentJob(job());

function upsertProgress(p: AbsProgress, libraryId: string, now: string) {
  const progress = p.isFinished ? 1 : Math.max(p.progress || 0, p.ebookProgress || 0);
  db.prepare(
    `INSERT INTO reading (user_id, abs_item_id, library_id, progress, current_time, duration, is_finished, started_at, finished_at, last_update, seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, abs_item_id) DO UPDATE SET library_id = excluded.library_id, progress = excluded.progress,
       current_time = excluded.current_time, duration = excluded.duration, is_finished = excluded.is_finished,
       started_at = excluded.started_at, finished_at = excluded.finished_at, last_update = excluded.last_update,
       seen_at = excluded.seen_at`,
  ).run(
    U(), p.libraryItemId, libraryId, progress, p.currentTime ?? null, p.duration ?? null, p.isFinished ? 1 : 0,
    p.startedAt ?? null, p.finishedAt ?? null, p.lastUpdate ?? null, now,
  );
}

/** Rows from the libraries you've chosen in Settings. */
function rows(): ReadingRow[] {
  const chosen = getSettings().absLibraries;
  const all = db.prepare("SELECT * FROM reading WHERE user_id = ?").all(U()) as unknown as ReadingRow[];
  return chosen.length ? all.filter((r) => chosen.includes(r.library_id)) : all;
}

/** Finds the Hardcover book for every item with progress. */
async function matchAll() {
  const all = rows().filter((r) => r.progress > 0 || r.is_finished);
  const items = getItems(all.map((r) => r.abs_item_id));
  const strictness = getSettings().matchStrictness;
  const shelved = new Set((db.prepare("SELECT book_id FROM hc_library WHERE user_id = ?").all(U()) as { book_id: number }[]).map((r) => r.book_id));

  let i = 0;
  for (const row of all) {
    step(job(), "Matching your books to Hardcover", i++, all.length);
    const item = items.get(row.abs_item_id);
    if (!item) continue;
    let decided = decidedMatch(row.abs_item_id, row.library_id);
    // A collection's match is a good hint, but if that book isn't on your
    // shelves, look for the copy that is (Hardcover can list a book twice).
    if (decided?.source === "collection" && decided.hcBookId && !shelved.has(decided.hcBookId)) decided = null;
    // Same for the Library page's match, using the candidates it already found.
    if (decided?.source === "library" && decided.hcBookId && !shelved.has(decided.hcBookId)) {
      const alt = preferShelved(libraryCandidates(row.abs_item_id, decided.hcBookId), shelved);
      if (alt) decided = { ...decided, hcBookId: alt.id, reason: `${decided.reason}, ${SHELF_NOTE}` };
    }
    if (decided) {
      saveMatch(row.abs_item_id, decided);
      continue;
    }

    // Keep an earlier automatic result while the item's metadata is unchanged,
    // but look again (at most daily) when the match isn't on your shelves.
    const key = `${item.title}|${item.authors.join(",")}|${item.asin ?? ""}|${item.isbn ?? ""}|${strictness}|rules2`;
    const age = row.searched_at ? Date.now() - Date.parse(`${row.searched_at.replace(" ", "T")}Z`) : Infinity;
    const offShelf = row.match_status === "matched" && row.hc_book_id !== null && !shelved.has(row.hc_book_id);
    const fresh = row.searched_key === key && age < (offShelf ? DAY_MS : SEARCH_AGAIN_MS + spreadFor(row.abs_item_id, SEARCH_SPREAD_MS));
    if (fresh && row.match_source === "auto") {
      const stored = json<(HcCandidate & { id: number })[]>(row.candidates, []);
      const alt = preferShelved(stored, shelved);
      if (alt && alt.id !== row.hc_book_id) {
        saveAuto(row.abs_item_id, "matched", alt, [SHELF_NOTE], [alt, ...stored.filter((c) => c.id !== alt.id)], key, false);
      }
      continue;
    }
    // Stops matching (nothing saved for this book) when Hardcover's limit is used up or nearly so.
    assertBudget(getSettings().hardcoverToken, reader().hardcoverToken);
    if (offShelf) await relookupItem(row.abs_item_id).catch(rethrowRateLimit);

    const candidates = await findCandidates(item);
    const ranked = await preferEnglish(
      candidates
        .map((c) => ({ c, s: scoreCandidate(toHcBook(c), item, c.idVia) }))
        .map(({ c, s }) => ({ ...c, score: s.score, titleSim: s.titleSim, authorSim: s.authorSim, notes: s.notes }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5),
    );
    const { status, reasons } = judge(ranked, strictness, "on Hardcover");
    const alt = status !== "missing" ? preferShelved(ranked, shelved) : null;
    if (alt) {
      saveAuto(row.abs_item_id, "matched", alt, [SHELF_NOTE], [alt, ...ranked.filter((c) => c.id !== alt.id)], key, true);
      continue;
    }
    saveAuto(row.abs_item_id, status, status === "missing" ? null : (ranked[0] ?? null), reasons, ranked, key, true);
  }
}

/** The Library page's candidates for an item, its match first. */
function libraryCandidates(itemId: string, matchId: number) {
  const r = db.prepare("SELECT candidates FROM library_links WHERE abs_item_id = ?").get(itemId) as { candidates: string | null } | undefined;
  const all = json<{ id: number; titleSim: number; authorSim: number | null }[]>(r?.candidates ?? null, []);
  const best = all.find((c) => c.id === matchId);
  return best ? [best, ...all.filter((c) => c !== best)] : [];
}

const DAY_MS = 24 * 3600_000;
/** Re-searches are spread over two more days per book, so they don't all come due at once. */
const SEARCH_SPREAD_MS = 2 * DAY_MS;

/** For lookups whose failure can be ignored, except Hardcover's rate limit. */
function rethrowRateLimit(err: unknown) {
  if (isRateLimited(err)) throw err;
}
const SHELF_NOTE = "using the copy on your Hardcover shelves (Hardcover has more than one entry for this book)";

function saveAuto(
  itemId: string,
  status: MatchStatus,
  best: (HcBookView & { score?: number }) | null,
  reasons: string[],
  candidates: unknown[],
  key: string,
  searched: boolean,
) {
  db.prepare(
    `UPDATE reading SET match_status = ?, match_source = 'auto', hc_book_id = ?, hc_book = ?, score = ?, reasons = ?,
     candidates = ?, searched_key = ?, searched_at = CASE WHEN ? THEN datetime('now') ELSE searched_at END WHERE user_id = ? AND abs_item_id = ?`,
  ).run(
    status, best?.id ?? null, best ? JSON.stringify(view(best)) : null, best?.score ?? 0, JSON.stringify(reasons),
    JSON.stringify(candidates), key, searched ? 1 : 0, U(), itemId,
  );
}

/**
 * Hardcover sometimes has the same book twice. When the best match isn't on
 * your shelves but an equally good one (same title and author) is, use yours.
 */
export function preferShelved<T extends { id: number; titleSim: number; authorSim: number | null }>(ranked: T[], shelved: Set<number>): T | null {
  const best = ranked[0];
  if (!best || shelved.has(best.id)) return null;
  return (
    ranked.find(
      (c) => c !== best && shelved.has(c.id) && c.titleSim >= 0.9 && (c.authorSim === null || c.authorSim >= 0.85) && best.titleSim - c.titleSim < 0.1,
    ) ?? null
  );
}

/** Candidates this close to the best one (same title and author) may be the same book listed twice. */
const SAME_BOOK_SCORE = 5;

/**
 * Hardcover sometimes lists a translation as its own book, with the same title and
 * author. When the best match only has editions in other languages and an equally
 * good one has an English edition, that one goes first. An ASIN or ISBN match stays.
 * Only asks Hardcover when there's more than one such candidate.
 */
export async function preferEnglish<T extends HcCandidate>(ranked: T[]): Promise<T[]> {
  const best = ranked[0];
  if (!best || best.idVia.length || best.titleSim < 0.85) return ranked;
  const same = ranked.filter(
    (c) => best.score - c.score <= SAME_BOOK_SCORE && Math.abs(best.titleSim - c.titleSim) < 0.05 && Math.abs((best.authorSim ?? 0) - (c.authorSim ?? 0)) < 0.05,
  );
  if (same.length < 2) return ranked;
  const found = await editionsOfBooks(same.map((c) => c.id)).catch((err) => {
    rethrowRateLimit(err);
    return null;
  });
  if (!found) return ranked;
  const ranks = (c: T) => (found.get(c.id)?.editions ?? []).map((e) => languageRank(e.language));
  if (!ranks(best).includes(2) || ranks(best).includes(0)) return ranked;
  const english = same.find((c) => ranks(c).includes(0));
  if (!english) return ranked;
  const first = { ...english, notes: [...english.notes, "has an English edition, unlike another entry for this book"] };
  return [first, ...ranked.filter((c) => c !== english)];
}

/** Matches whose Hardcover book is gone (merged or deleted) are matched again. */
async function dropVanishedMatches() {
  const matched = db
    .prepare("SELECT abs_item_id, hc_book_id FROM reading WHERE user_id = ? AND match_status IN ('matched', 'review') AND hc_book_id IS NOT NULL AND match_source <> 'manual'")
    .all(U()) as { abs_item_id: string; hc_book_id: number }[];
  if (!matched.length) return;
  step(job(), "Checking your matches still exist on Hardcover");
  const ids = [...new Set(matched.map((m) => m.hc_book_id))];
  const alive = new Set<number>();
  for (let i = 0; i < ids.length; i += 500) {
    for (const b of (await hcFor().books.getMany(ids.slice(i, i + 500))).items) alive.add(b.id);
  }
  for (const m of matched) {
    if (alive.has(m.hc_book_id)) continue;
    await relookupItem(m.abs_item_id).catch(rethrowRateLimit);
    db.prepare("UPDATE reading SET searched_key = NULL WHERE user_id = ? AND abs_item_id = ?").run(U(), m.abs_item_id);
  }
}

/** Forgets everything about one book's match and finds it again from scratch. */
export async function rematchItem(itemId: string) {
  tx(() => {
    db.prepare("DELETE FROM item_overrides WHERE abs_item_id = ?").run(itemId);
    db.prepare("DELETE FROM overrides WHERE abs_item_id = ? AND action = 'match'").run(itemId);
    // Matching decisions are shared, so everyone's copy is looked up again.
    db.prepare("UPDATE reading SET searched_key = NULL, match_source = NULL WHERE abs_item_id = ?").run(itemId);
  });
  await relookupItem(itemId);
}

/** Looks up Hardcover details for matched books that don't have them yet. */
async function fillBookDetails() {
  const missing = db.prepare("SELECT abs_item_id, hc_book_id FROM reading WHERE user_id = ? AND hc_book_id IS NOT NULL AND hc_book IS NULL").all(U()) as {
    abs_item_id: string;
    hc_book_id: number;
  }[];
  if (!missing.length) return;
  const { items: books } = await hcFor().books.getMany([...new Set(missing.map((m) => m.hc_book_id))]);
  const byId = new Map(books.map((b) => [b.id, b]));
  for (const m of missing) {
    const b = byId.get(m.hc_book_id);
    if (!b) continue;
    const fs = b.cachedFeaturedSeries && "series" in b.cachedFeaturedSeries ? b.cachedFeaturedSeries : null;
    rememberBook(m.abs_item_id, {
      id: b.id, slug: b.slug ?? null, title: b.title ?? "Untitled", authors: authorsOf(b.cachedContributors),
      coverUrl: b.cachedImage?.url ?? null, seriesName: fs?.series?.name ?? null,
      seriesPosition: seriesNumber(fs?.position ?? null), releaseYear: b.releaseYear ?? null,
    });
  }
}

interface Decided {
  status: MatchStatus;
  source: string;
  hcBookId: number | null;
  reason: string;
}

/**
 * A match someone already settled: on the Reading side, or in a collection
 * (by hand or confidently by the matcher).
 */
function decidedMatch(itemId: string, libraryId: string): Decided | null {
  const own = db.prepare("SELECT action, hc_book_id FROM item_overrides WHERE abs_item_id = ?").get(itemId) as
    | { action: string; hc_book_id: number | null }
    | undefined;
  if (own?.action === "match" && own.hc_book_id) return { status: "matched", source: "manual", hcBookId: own.hc_book_id, reason: "matched by you" };
  if (own?.action === "ignore") return { status: "ignored", source: "manual", hcBookId: null, reason: "ignored by you" };
  if (own?.action === "missing") return { status: "missing", source: "manual", hcBookId: null, reason: "marked not on Hardcover by you" };

  const fromCollection = db
    .prepare("SELECT hc_book_id FROM overrides WHERE abs_item_id = ? AND library_id = ? AND action = 'match'")
    .get(itemId, libraryId) as { hc_book_id: number } | undefined;
  if (fromCollection) return { status: "matched", source: "manual", hcBookId: fromCollection.hc_book_id, reason: "matched by you in a collection" };

  // The Library page already linked this book: use the same match everywhere.
  const linked = db
    .prepare("SELECT hc_book_id FROM library_links WHERE abs_item_id = ? AND status = 'matched' AND hc_book_id IS NOT NULL")
    .get(itemId) as { hc_book_id: number } | undefined;
  if (linked) return { status: "matched", source: "library", hcBookId: linked.hc_book_id, reason: "matched on the Library page" };

  const listed = db
    .prepare(
      `SELECT b.hc_book_id FROM list_books b JOIN lists l ON l.id = b.list_id
       WHERE b.abs_item_id = ? AND l.abs_library_id = ? AND b.status = 'matched' LIMIT 1`,
    )
    .get(itemId, libraryId) as { hc_book_id: number } | undefined;
  if (listed) return { status: "matched", source: "collection", hcBookId: listed.hc_book_id, reason: "matched in one of your collections" };
  return null;
}

function saveMatch(itemId: string, d: Decided) {
  const current = db.prepare("SELECT hc_book_id, hc_book FROM reading WHERE user_id = ? AND abs_item_id = ?").get(U(), itemId) as
    | { hc_book_id: number | null; hc_book: string | null }
    | undefined;
  let keepBook = current?.hc_book_id === d.hcBookId ? current?.hc_book : null;
  if (!keepBook && d.hcBookId) {
    // The Library page may already have this book's details.
    const ll = db.prepare("SELECT hc_book FROM library_links WHERE hc_book_id = ? AND hc_book IS NOT NULL LIMIT 1").get(d.hcBookId) as
      | { hc_book: string }
      | undefined;
    if (ll) keepBook = ll.hc_book;
  }
  if (!keepBook && d.hcBookId) {
    // A collection already has this book's details.
    const lb = db
      .prepare("SELECT hc_book_id, slug, title, authors, cover_url, series_name, series_position, release_year FROM list_books WHERE hc_book_id = ? LIMIT 1")
      .get(d.hcBookId) as Record<string, unknown> | undefined;
    if (lb) {
      keepBook = JSON.stringify({
        id: lb.hc_book_id, slug: lb.slug, title: lb.title, authors: json<string[]>(lb.authors as string, []), coverUrl: lb.cover_url,
        seriesName: lb.series_name, seriesPosition: lb.series_position, releaseYear: lb.release_year,
      });
    }
  }
  db.prepare(
    `UPDATE reading SET match_status = ?, match_source = ?, hc_book_id = ?, hc_book = ?, reasons = ?, score = NULL WHERE user_id = ? AND abs_item_id = ?`,
  ).run(d.status, d.source, d.hcBookId, keepBook, JSON.stringify([d.reason]), U(), itemId);
}

export type Candidate = HcBookView & { idVia: string[] };

/** Hardcover books this item might be: by its ASIN/ISBN, then by searching. */
export async function findCandidates(item: { id: string; title: string; authors: string[]; asin?: string | null }): Promise<Candidate[]> {
  const linked = db.prepare("SELECT hc_book_id, via FROM id_links WHERE abs_item_id = ?").all(item.id) as { hc_book_id: number; via: string }[];
  const byId = new Map<number, string[]>();
  for (const l of linked) byId.set(l.hc_book_id, [...(byId.get(l.hc_book_id) ?? []), l.via]);

  const out = new Map<number, Candidate>();
  // Books you've said this item isn't.
  const rejected = new Set(
    (db.prepare("SELECT hc_book_id FROM link_rejections WHERE abs_item_id = ?").all(item.id) as { hc_book_id: number }[]).map((r) => r.hc_book_id),
  );
  for (const id of rejected) byId.delete(id);
  if (byId.size) {
    const { items: books } = await hcFor().books.getMany([...byId.keys()]);
    for (const b of books) {
      const fs = b.cachedFeaturedSeries && "series" in b.cachedFeaturedSeries ? b.cachedFeaturedSeries : null;
      out.set(b.id, {
        id: b.id,
        slug: b.slug ?? null,
        title: b.title ?? "Untitled",
        authors: authorsOf(b.cachedContributors),
        coverUrl: b.cachedImage?.url ?? null,
        seriesName: fs?.series?.name ?? null,
        seriesPosition: seriesNumber(fs?.position ?? null),
        releaseYear: b.releaseYear ?? null,
        idVia: byId.get(b.id) ?? [],
      });
    }
  }

  const query = `${item.title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ")} ${item.authors[0] ?? ""}`.replace(/\s+/g, " ").trim();
  try {
    for (const h of await searchBooks(query, 8)) {
      if (out.has(h.id) || rejected.has(h.id)) continue;
      out.set(h.id, {
        id: h.id,
        slug: h.slug,
        title: h.title,
        authors: h.authors,
        coverUrl: h.coverUrl,
        seriesName: h.seriesName,
        seriesPosition: h.seriesPosition,
        releaseYear: h.releaseYear,
        idVia: [],
      });
    }
  } catch (err) {
    // A 429 must stop the caller's loop, not look like "no results".
    if (isRateLimited(err)) throw err;
    log("warn", `Hardcover search failed for "${item.title}": ${(err as Error).message}`);
  }
  return [...out.values()];
}

export function toHcBook(c: Candidate): HcBook {
  return { id: c.id, title: c.title, authors: c.authors, seriesName: c.seriesName, seriesPosition: c.seriesPosition };
}

export function view(c: HcBookView): HcBookView {
  return {
    id: c.id, slug: c.slug, title: c.title, authors: c.authors, coverUrl: c.coverUrl,
    seriesName: c.seriesName, seriesPosition: c.seriesPosition, releaseYear: c.releaseYear,
  };
}

// ---------------------------------------------------------------------------
// Sending to Hardcover

type Entry = LibraryListItem;

export interface Plan {
  kind: "add" | "status" | "progress" | "dates" | "edition" | "skip" | "none" | "held";
  status?: number;
  /** The edition to switch the Hardcover entry to. */
  editionId?: number;
  description: string;
  /** Reading dates to set on an existing Hardcover read. */
  dates?: { readId: number; startedAt?: string; finishedAt?: string; before: { startedAt: string | null; finishedAt: string | null } };
}

export interface Rules {
  minProgress: number;
  addNew: boolean;
  /** Fill in start and finish dates Hardcover doesn't have. Off: Shelfhelp sends no dates at all. */
  fillDates?: boolean;
}

function rules(): Rules {
  return { minProgress: reader().minProgress, addNew: true, fillDates: reader().fillDates };
}

function stateKey(r: ReadingRow) {
  return `${r.hc_book_id}|${r.is_finished}|${Math.round(r.progress * 100)}`;
}

function day(ms: number | null | undefined): string | undefined {
  if (!ms) return undefined;
  return new Date(ms).toLocaleDateString("en-CA", { timeZone: process.env.TZ || undefined });
}

/** A date for people to read, like "Aug 24, 2026". */
function nice(isoDay: string) {
  return new Date(`${isoDay}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function percent(r: ReadingRow) {
  return Math.min(100, Math.round(r.progress * 1000) / 10);
}

/**
 * What to do for one book. Never moves a book backward on Hardcover: Read and
 * Did Not Finish are left alone, and progress is never lowered.
 */
export const DNF_NOTE = "Marked Did Not Finish on Hardcover";

export function planFor(
  r: ReadingRow,
  entry: Entry | undefined,
  rule: Rules = { minProgress: 5, addNew: true },
  edition?: EditionPick,
): Plan {
  return withEdition(basePlan(r, entry, rule), entry, edition);
}

/**
 * Adds switching the Hardcover entry to another edition (the one picked on the
 * Library page, or the audiobook edition when Hardcover has a print or ebook
 * edition for something you listened to). Never on held books or Did Not Finish.
 */
function withEdition(p: Plan, entry: Entry | undefined, edition: EditionPick | undefined): Plan {
  if (!edition || !entry || entry.editionId === edition.id) return p;
  if (p.kind === "held" || p.kind === "add" || p.description === DNF_NOTE) return p;
  if (p.kind === "skip" || p.kind === "none") return { kind: "edition", editionId: edition.id, description: `Switch edition to ${edition.name}` };
  return { ...p, editionId: edition.id, description: `${p.description}; switch edition to ${edition.name}` };
}

function basePlan(r: ReadingRow, entry: Entry | undefined, rule: Rules): Plan {
  const status = entry?.statusId ?? null;
  const pct = percent(r);
  if (!r.is_finished && pct < rule.minProgress) return { kind: "held", description: `Under ${rule.minProgress}% read` };
  if (!entry && !rule.addNew) return { kind: "held", description: "Not on your Hardcover shelves (adding new books is off)" };

  // Did Not Finish on Hardcover is yours to change; Shelfhelp never touches it.
  if (status === UserBookStatus.DidNotFinish) return { kind: "skip", description: DNF_NOTE };

  if (r.is_finished) {
    const when = rule.fillDates === false ? undefined : (day(r.finished_at) ?? day(r.last_update));
    if (status === UserBookStatus.Read) return withDates({ kind: "skip", description: "Already Read on Hardcover" }, r, entry!, rule);
    if (!entry) return { kind: "add", status: UserBookStatus.Read, description: `Add as Read${when ? ` (finished ${nice(when)})` : ""}` };
    return { kind: "status", status: UserBookStatus.Read, description: `${STATUS_NAMES[status!] ?? "Unknown"} → Read${when ? ` (finished ${nice(when)})` : ""}` };
  }
  if (status === UserBookStatus.Read) return { kind: "skip", description: "Already Read on Hardcover; a reread isn't synced" };
  if (!entry) return { kind: "add", status: UserBookStatus.CurrentlyReading, description: `Add as Currently Reading at ${pct}%` };
  if (status !== UserBookStatus.CurrentlyReading) {
    return { kind: "status", status: UserBookStatus.CurrentlyReading, description: `${STATUS_NAMES[status!] ?? "Unknown"} → Currently Reading at ${pct}%` };
  }
  const current = currentProgress(entry);
  if (current !== null && current >= pct - 0.5) {
    return withDates(
      { kind: "none", description: current > pct + 1 ? `Hardcover is further along (${current}%), left as is` : `Currently Reading at ${pct}%` },
      r,
      entry,
      rule,
    );
  }
  return withDates({ kind: "progress", description: `Progress ${current ?? 0}% → ${pct}%` }, r, entry, rule);
}

interface HcRead {
  id: number;
  startedAt: string | null;
  finishedAt: string | null;
  progress: number | null;
}

function reads(entry: Entry | undefined): HcRead[] {
  return ((entry as unknown as { userBookReads?: HcRead[] } | undefined)?.userBookReads ?? []).slice().sort((a, b) => b.id - a.id);
}

/**
 * Fills in reading dates Hardcover doesn't have yet, from Audiobookshelf: the
 * start date (first played) and, for finished books, the finish date. Dates
 * already on Hardcover are never changed: Audiobookshelf's start date is when
 * its progress record was made, which can be later than when you really
 * started (after an import or a move to a new server). Only the read that
 * matches this listen is touched: the one in progress, or the newest finished one.
 */
function withDates(p: Plan, r: ReadingRow, entry: Entry, rule: Rules): Plan {
  if (rule.fillDates === false) return p;
  const read = matchingRead(r, entry);
  if (!read) return p;
  const wantStart = day(r.started_at);
  const wantFinish = r.is_finished ? (day(r.finished_at) ?? day(r.last_update)) : undefined;
  const change: NonNullable<Plan["dates"]> = { readId: read.id, before: { startedAt: read.startedAt, finishedAt: read.finishedAt } };
  if (wantStart && !read.startedAt) change.startedAt = wantStart;
  if (wantFinish && !read.finishedAt) change.finishedAt = wantFinish;
  if (!change.startedAt && !change.finishedAt) return p;
  const what =
    change.startedAt && change.finishedAt
      ? `start date ${nice(change.startedAt)} and finish date ${nice(change.finishedAt)} from Audiobookshelf (Hardcover has neither)`
      : change.startedAt
        ? `start date ${nice(change.startedAt)} from Audiobookshelf (Hardcover has none)`
        : `finish date ${nice(change.finishedAt!)} from Audiobookshelf (Hardcover has none)`;
  if (p.kind === "skip" || p.kind === "none") return { kind: "dates", dates: change, description: `Add ${what}` };
  return { ...p, dates: change, description: `${p.description}; add ${what}` };
}

/** The Hardcover read that matches this listen: the one in progress, or the newest finished one. */
function matchingRead(r: ReadingRow, entry: Entry | undefined): HcRead | undefined {
  return r.is_finished ? reads(entry).find((x) => x.finishedAt) : reads(entry).find((x) => !x.finishedAt);
}

/** Keeps the matching Hardcover read's dates, to show next to Audiobookshelf's. */
function noteHcDates(r: ReadingRow, entry: Entry | undefined, sent?: Plan["dates"]) {
  const read = matchingRead(r, entry);
  const started = sent?.startedAt ?? read?.startedAt ?? null;
  const finished = sent?.finishedAt ?? read?.finishedAt ?? null;
  db.prepare("UPDATE reading SET hc_started = ?, hc_finished = ? WHERE user_id = ? AND abs_item_id = ?").run(started, finished, U(), r.abs_item_id);
}

function openRead(entry: Entry) {
  const reads = (entry as unknown as { userBookReads?: { id: number; startedAt: string | null; finishedAt: string | null; progress: number | null }[] })
    .userBookReads;
  return reads?.slice().sort((a, b) => b.id - a.id).find((x) => !x.finishedAt) ?? null;
}

function readIds(entry: Entry | undefined): number[] {
  const reads = (entry as unknown as { userBookReads?: { id: number }[] } | undefined)?.userBookReads ?? [];
  return reads.map((r) => r.id);
}

function currentProgress(entry: Entry): number | null {
  const open = openRead(entry);
  return open?.progress != null ? Math.round(open.progress * 10) / 10 : null;
}

/**
 * Re-reads a reader's Hardcover shelves into Shelfhelp, without syncing any
 * reading. Discover's personal rows use these, even with reading sync off.
 * Skips if they were read in the last `maxAgeMs`.
 */
export async function refreshShelves(userId: number, maxAgeMs = 0) {
  const r = readerById(userId);
  if (!r?.hardcoverToken) return;
  if (maxAgeMs > 0) {
    const last = db.prepare("SELECT MAX(refreshed_at) AS at FROM hc_library WHERE user_id = ?").get(userId) as { at: string | null };
    const done = db.prepare("SELECT 1 FROM users WHERE id = ? AND shelves_at IS NOT NULL AND shelves_at > ?").get(userId, new Date(Date.now() - maxAgeMs).toISOString());
    if (done || (last.at && Date.now() - Date.parse(last.at) < maxAgeMs)) return;
  }
  await asReader(r, () => hardcoverLibrary());
  db.prepare("UPDATE users SET shelves_at = ? WHERE id = ?").run(new Date().toISOString(), userId);
}

/** Your whole Hardcover library, by book id. Paged, about one request per 100 books. */
async function hardcoverLibrary(): Promise<Map<number, Entry>> {
  const hc = hcFor();
  const out = new Map<number, Entry>();
  for (let offset = 0; ; offset += 100) {
    step(job(), `Checking your Hardcover shelves (${offset} books so far)`);
    const page = await hc.library.list({ limit: 100, offset });
    for (const e of page.items) out.set(e.bookId, e);
    if (page.items.length < page.limit) break;
  }
  const now = new Date().toISOString();
  tx(() => {
    db.prepare("DELETE FROM hc_library WHERE user_id = ?").run(U());
    const ins = db.prepare("INSERT INTO hc_library (user_id, book_id, entry_id, status, progress, refreshed_at, edition_cover, edition_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const e of out.values()) ins.run(U(), e.bookId, e.id, e.statusId, currentProgress(e), now, editionCover(e), e.editionId ?? null);
  });
  return out;
}

/** The cover of the edition on a Hardcover shelf entry, if it has one. */
function editionCover(e: Entry): string | null {
  const img = (e as unknown as { edition?: { cachedImage?: unknown } | null }).edition?.cachedImage;
  const url = typeof img === "string" ? img : (img as { url?: unknown } | null | undefined)?.url;
  return typeof url === "string" && url ? url : null;
}

/** Covers of the editions on a reader's Hardcover shelves, by book, from the last sync. */
export function shelfCovers(bookIds: number[], userId = U()): Map<number, string> {
  if (!bookIds.length) return new Map();
  const rows = db
    .prepare(`SELECT book_id, edition_cover FROM hc_library WHERE user_id = ? AND edition_cover IS NOT NULL AND book_id IN (${bookIds.map(() => "?").join(",")})`)
    .all(userId, ...bookIds) as { book_id: number; edition_cover: string }[];
  return new Map(rows.map((r) => [r.book_id, r.edition_cover]));
}

/** The editions on a reader's Hardcover shelves, by book, from the last sync. */
export function shelfEditions(bookIds: number[], userId = U()): Map<number, number> {
  if (!bookIds.length) return new Map();
  const rows = db
    .prepare(`SELECT book_id, edition_id FROM hc_library WHERE user_id = ? AND edition_id IS NOT NULL AND book_id IN (${bookIds.map(() => "?").join(",")})`)
    .all(userId, ...bookIds) as { book_id: number; edition_id: number }[];
  return new Map(rows.map((r) => [r.book_id, r.edition_id]));
}

/** What's on a reader's Hardcover shelves for these books (default: the current reader), from the last sync. */
export function myShelfStatus(bookIds: number[], userId = U()): Map<number, { status: number; statusName: string; progress: number | null }> {
  if (!bookIds.length) return new Map();
  const rows = db
    .prepare(`SELECT book_id, status, progress FROM hc_library WHERE user_id = ? AND book_id IN (${bookIds.map(() => "?").join(",")})`)
    .all(userId, ...bookIds) as { book_id: number; status: number; progress: number | null }[];
  return new Map(rows.map((r) => [r.book_id, { status: r.status, statusName: STATUS_NAMES[r.status] ?? "On a shelf", progress: r.progress }]));
}

/**
 * Works out what each matched book needs. With auto-send on, sends it;
 * otherwise every change waits as "pending" until you send it.
 */
export interface EditionPick {
  id: number;
  bookId: number;
  name: string;
  coverUrl?: string | null;
}

type Item = ReturnType<typeof getItems> extends Map<string, infer T> ? T : never;

/** Whether Audiobookshelf has this book as audio (it has a length), not only as an ebook. */
export const isAudio = (item: Item | undefined) => !!item && (item.duration ?? 0) > 0;

/** The edition picked for this Audiobookshelf book on the Library page, if it's for this Hardcover book. */
export function pickedEdition(itemId: string, bookId: number): EditionPick | null {
  const row = db.prepare("SELECT hc_edition FROM library_links WHERE abs_item_id = ?").get(itemId) as { hc_edition: string | null } | undefined;
  const e = json<EditionPick | null>(row?.hc_edition ?? null, null);
  return e && e.bookId === bookId ? e : null;
}

/** What choosing an edition goes by: whether Audiobookshelf has the book as audio, and its codes. */
export interface EditionFor {
  audio: boolean;
  asin?: string | null;
  isbn?: string | null;
}
export const editionFor = (item: Item | undefined): EditionFor => ({ audio: isAudio(item), asin: item?.asin ?? null, isbn: item?.isbn ?? null });

/**
 * The edition Shelfhelp uses when none was picked. For audiobooks: the one with
 * this ASIN (in its ASIN field or as an Audible or Amazon mapping on Hardcover),
 * else the most read English audiobook edition with a length. Editions in another
 * language are only used when there's no English one, nor one without a language.
 * For books Audiobookshelf has only as an ebook or comic, never an audiobook: the
 * ebook or print edition with its ISBN or ASIN, else by language, ebooks first, most read.
 */
export async function automaticEdition(bookId: number, want: EditionFor): Promise<EditionPick | null> {
  const [editions, mappings] = await Promise.all([bookEditions(bookId), asinMappings(bookId).catch(() => [])]);
  const e = chooseEdition(editions, mappings, want);
  return e ? { id: e.id, bookId, name: editionName(e, editionAsins(e, mappings)), coverUrl: e.coverUrl } : null;
}

export function chooseEdition(editions: HcEdition[], mappings: AsinMapping[], item: EditionFor): HcEdition | undefined {
  const want = normalizeAsin(item.asin);
  const hasAsin = (e: HcEdition) => !!want && editionAsins(e, mappings).some((a) => normalizeAsin(a) === want);
  if (!item.audio) {
    const isbn = normalizeIsbn(item.isbn);
    const codes = new Set(isbn ? [isbn, ...isbnForms(isbn)] : []);
    const text = textEditions(editions, "");
    return text.find((e) => [e.isbn13, e.isbn10].some((c) => c && codes.has(c))) ?? text.find(hasAsin) ?? text[0];
  }
  // Sorting keeps the most read first within each language.
  const byLanguage = [...editions].sort((a, b) => languageRank(a.language) - languageRank(b.language));
  const audio = byLanguage.filter((e) => e.format === "audiobook");
  const rank = audio.length ? languageRank(audio[0].language) : 0;
  const inLanguage = audio.filter((e) => languageRank(e.language) === rank);
  return audio.find(hasAsin) ?? byLanguage.find(hasAsin) ?? inLanguage.find((x) => x.audioSeconds) ?? inLanguage[0];
}

/** What chooseEdition last gave for a linked book, kept so lists can show it without asking Hardcover. */
export interface AutoEdition {
  id: number | null;
  bookId: number;
  /** What it was chosen by (see editionKey); chosen again when that changes. */
  key: string;
  coverUrl: string | null;
  at: string;
}

export const editionKey = (want: EditionFor) => `${want.audio ? "audio" : "text"}|${want.asin ?? ""}|${want.isbn ?? ""}`;

/** The edition a linked Audiobookshelf book stands for: the one picked on the Library page, else the automatic one. */
export function chosenEdition(itemId: string, bookId: number): { id: number | null; coverUrl: string | null } | null {
  const picked = pickedEdition(itemId, bookId);
  if (picked) return { id: picked.id, coverUrl: picked.coverUrl ?? null };
  const row = db.prepare("SELECT hc_auto_edition FROM library_links WHERE abs_item_id = ?").get(itemId) as { hc_auto_edition: string | null } | undefined;
  const auto = json<AutoEdition | null>(row?.hc_auto_edition ?? null, null);
  return auto && auto.bookId === bookId ? auto : null;
}

/** The edition to record when adding a book or setting its first edition. */
async function editionToRecord(r: ReadingRow, item: Item | undefined): Promise<EditionPick | null> {
  const picked = pickedEdition(r.abs_item_id, r.hc_book_id!);
  if (picked) return picked;
  return item ? automaticEdition(r.hc_book_id!, editionFor(item)) : null;
}

/**
 * The edition a Hardcover entry should be switched to, if any: the one picked
 * on the Library page, or (for audiobooks) the audiobook edition when the entry
 * is on a print or ebook edition. Entries with no edition yet are left as they are.
 */
async function editionSwitch(r: ReadingRow, entry: Entry | undefined, item: Item | undefined): Promise<EditionPick | undefined> {
  if (!entry || !r.hc_book_id || entry.statusId === UserBookStatus.DidNotFinish) return undefined;
  const picked = pickedEdition(r.abs_item_id, r.hc_book_id);
  if (picked) return entry.editionId !== picked.id ? picked : undefined;
  const ed = (entry as unknown as { edition?: { readingFormatId?: number | null; audioSeconds?: number | null } | null }).edition;
  if (!entry.editionId || !ed || ed.readingFormatId === 2 || (ed.audioSeconds ?? 0) > 0 || !isAudio(item)) return undefined;
  const auto = await automaticEdition(r.hc_book_id, editionFor(item)).catch(() => null);
  return auto && auto.id !== entry.editionId ? auto : undefined;
}

async function plan(autoSend: boolean, known?: Map<number, Entry>): Promise<string> {
  db.prepare("UPDATE reading SET sync_status = 'none', sync_action = NULL WHERE user_id = ? AND match_status <> 'matched'").run(U());
  const matched = rows().filter((r) => r.match_status === "matched" && r.hc_book_id);
  const rule = rules();
  // Every matched book is checked against your current Hardcover shelves, so a
  // change made there (like taking a book off Did Not Finish) is noticed. Books
  // you skipped or undid stay that way until your listening progress changes.
  const yours = (r: ReadingRow) => r.sync_status === "skipped" && /^(Skipped by you|Undone by you)/.test(r.sync_action ?? "");
  const todo = matched.filter((r) => r.synced_key !== stateKey(r) || !yours(r));
  // Always refreshed, so the page shows your current Hardcover shelves.
  const library = known ?? (await hardcoverLibrary());
  step(job(), "Working out what to send");
  if (!todo.length) return `${matched.length} matched, nothing new`;
  const items = getItems(todo.map((r) => r.abs_item_id));
  let pending = 0;
  let held = 0;
  for (const r of todo) {
    const entry = library.get(r.hc_book_id!);
    const p = planFor(r, entry, rule, await editionSwitch(r, entry, items.get(r.abs_item_id)));
    const hcStatus = entry?.statusId ?? null;
    const hcProgress = entry ? currentProgress(entry) : null;
    noteHcDates(r, entry);
    if (p.kind === "skip" || p.kind === "none") mark(r, p.kind === "skip" ? "skipped" : "synced", p.description, hcStatus, hcProgress, true);
    else if (p.kind === "held") {
      mark(r, "held", p.description, hcStatus, hcProgress, false);
      held++;
    } else {
      mark(r, "pending", p.description, hcStatus, hcProgress, false);
      pending++;
    }
  }
  if (autoSend && pending) {
    const result = await send(null, library);
    return `${result.sent} sent automatically${result.failed ? `, ${result.failed} failed` : ""}${held ? `, ${held} held back` : ""}`;
  }
  return `${pending} change${pending === 1 ? "" : "s"} waiting${held ? `, ${held} held back` : ""}`;
}

/**
 * Sends waiting changes: the ones listed, or all of them. Each is planned
 * again first; if Hardcover changed since you looked, it isn't sent and goes
 * back to waiting with the new plan.
 */
export async function send(ids: string[] | null, library?: Map<number, Entry>) {
  if (!reader().enabled) throw new Error("Reading sync is off, so nothing is sent to Hardcover. Turn it on with the gear button first.");
  const hc = hcFor();
  const waiting = rows().filter((r) => r.match_status === "matched" && r.sync_status === "pending" && (!ids || ids.includes(r.abs_item_id)));
  if (!waiting.length) return { sent: 0, failed: 0, changed: 0 };
  const lib = library ?? (await hardcoverLibrary());
  const rule = rules();
  const items = getItems(waiting.map((r) => r.abs_item_id));
  let sent = 0;
  let failed = 0;
  let changed = 0;
  const sendJob = currentJob(job()) ? job() : sendJobId();
  if (sendJob === sendJobId()) startJob(sendJob, "Sending to Hardcover");
  let n = 0;
  for (const r of waiting) {
    step(sendJob, "Sending changes to Hardcover", n++, waiting.length);
    const entry = lib.get(r.hc_book_id!);
    const p = planFor(r, entry, rule, await editionSwitch(r, entry, items.get(r.abs_item_id)));
    noteHcDates(r, entry);
    if (p.description !== r.sync_action || p.kind === "skip" || p.kind === "none" || p.kind === "held") {
      mark(r, p.kind === "skip" ? "skipped" : p.kind === "none" ? "synced" : p.kind === "held" ? "held" : "pending", p.description, entry?.statusId ?? null, entry ? currentProgress(entry) : null, p.kind === "skip" || p.kind === "none");
      changed++;
      continue;
    }
    const title = items.get(r.abs_item_id)?.title ?? json<HcBookView | null>(r.hc_book, null)?.title ?? "Unknown";
    try {
      const entryId = await push(hc, r, p, entry, items.get(r.abs_item_id));
      db.prepare(
        `INSERT INTO reading_history (user_id, abs_item_id, hc_book_id, title, description, kind, entry_id, created_entry, prev_status, prev_progress, prev_read_ids, prev_dates, prev_edition_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        U(), r.abs_item_id, r.hc_book_id!, title, p.description, p.kind, entryId ?? null, p.kind === "add" ? 1 : 0,
        entry?.statusId ?? null, entry ? currentProgress(entry) : null, JSON.stringify(readIds(entry)),
        p.dates ? JSON.stringify({ readId: p.dates.readId, ...p.dates.before }) : null,
        p.editionId ? (entry?.editionId ?? null) : null,
      );
      mark(r, "synced", p.description, p.status ?? entry?.statusId ?? null, r.is_finished ? 100 : percent(r), true);
      if (p.dates) noteHcDates(r, entry, p.dates);
      sent++;
    } catch (err) {
      // Out of Hardcover requests: the rest stay waiting for the next run.
      if (isRateLimited(err)) {
        log("warn", `Stopped sending reading changes: ${(err as Error).message}`);
        failed++;
        break;
      }
      mark(r, "error", `${p.description}: ${(err as Error).message}`, entry?.statusId ?? null, entry ? currentProgress(entry) : null, false);
      failed++;
    }
  }
  if (sendJob === sendJobId()) finishJob(sendJob, failed === 0, `Sent ${sent}${failed ? `, ${failed} failed` : ""}`);
  log("info", `Sent ${sent} reading change${sent === 1 ? "" : "s"} to Hardcover${failed ? `, ${failed} failed` : ""}${changed ? `, ${changed} changed since you looked and went back to waiting` : ""}`);
  return { sent, failed, changed };
}

/** Leaves one change unsent. It comes back only if your progress changes. */
export function skipChange(itemId: string) {
  const r = db.prepare("SELECT * FROM reading WHERE user_id = ? AND abs_item_id = ?").get(U(), itemId) as ReadingRow | undefined;
  if (!r || r.sync_status !== "pending") return;
  mark(r, "skipped", `Skipped by you: ${r.sync_action}`, r.hc_status, r.hc_progress, true);
}

function mark(r: ReadingRow, status: SyncStatus, action: string, hcStatus: number | null, hcProgress: number | null, done: boolean) {
  db.prepare(
    `UPDATE reading SET sync_status = ?, sync_action = ?, hc_status = ?, hc_progress = ?,
       synced_key = CASE WHEN ? THEN ? ELSE synced_key END, synced_at = CASE WHEN ? THEN datetime('now') ELSE synced_at END
     WHERE user_id = ? AND abs_item_id = ?`,
  ).run(status, action, hcStatus, hcProgress, done ? 1 : 0, stateKey(r), done ? 1 : 0, U(), r.abs_item_id);
}

async function push(hc: ReturnType<typeof hardcover>, r: ReadingRow, plan: Plan, entry: Entry | undefined, item: Item | undefined) {
  const bookId = r.hc_book_id!;
  // With "Fill in reading dates" off, Shelfhelp sends no dates at all.
  const dates = reader().fillDates;
  const started = dates ? day(r.started_at) : undefined;
  const finished = dates ? (day(r.finished_at) ?? day(r.last_update)) : undefined;
  let entryId = entry?.id;
  const needsEdition = !entry?.editionId;
  const editionId =
    plan.editionId ?? (needsEdition && (plan.kind === "add" || plan.kind === "status") ? (await editionToRecord(r, item))?.id : undefined);

  if (plan.kind === "add") {
    const created = await hc.library.add(bookId, {
      status: plan.status as 1,
      ...(editionId ? { editionId } : {}),
      ...(started ? { startDate: started } : {}),
      ...(plan.status === UserBookStatus.Read && finished ? { date: finished } : {}),
    });
    entryId = created.id;
  } else if (plan.kind === "status") {
    await hc.library.update(entryId!, {
      status: plan.status as 1,
      ...(editionId ? { editionId } : {}),
      ...(plan.status === UserBookStatus.Read && finished ? { date: finished } : {}),
      ...(plan.status === UserBookStatus.CurrentlyReading && started ? { startDate: started } : {}),
    });
  }

  if (plan.editionId && plan.kind !== "add" && plan.kind !== "status" && entryId) {
    await hc.library.update(entryId, { editionId: plan.editionId });
  }

  if (plan.dates) {
    await hc.reads.update(plan.dates.readId, {
      ...(plan.dates.startedAt ? { startedAt: plan.dates.startedAt } : {}),
      ...(plan.dates.finishedAt ? { finishedAt: plan.dates.finishedAt } : {}),
    });
  }
  if (!r.is_finished && entryId && plan.kind !== "dates") {
    try {
      await hc.reads.setProgress(entryId, { percent: percent(r) });
    } catch (err) {
      // Status went through; the edition may have no length to work percent out from.
      log("warn", `Progress for "${json<HcBookView | null>(r.hc_book, null)?.title ?? bookId}" not sent: ${(err as Error).message}`);
    }
  }
  if (reader().markOwned && editionId) {
    await hc.library.markOwned(editionId).catch((err: Error) => log("warn", `Couldn't mark as owned: ${err.message}`));
  }
  return entryId;
}

// ---------------------------------------------------------------------------
// History and undo

export function history() {
  return db.prepare("SELECT * FROM reading_history WHERE user_id = ? ORDER BY id DESC LIMIT 500").all(U()) as Record<string, unknown>[];
}

/**
 * Puts Hardcover back the way it was before one change. A book Shelfhelp
 * added is removed; a status change is reverted and the reading session it
 * started is deleted; a progress update goes back to the old percent.
 */
export async function undo(id: number) {
  const h = db.prepare("SELECT * FROM reading_history WHERE id = ? AND user_id = ?").get(id, U()) as
    | {
        id: number; abs_item_id: string; hc_book_id: number; title: string; kind: string; entry_id: number | null;
        created_entry: number; prev_status: number | null; prev_progress: number | null; prev_read_ids: string | null; undone_at: string | null;
        prev_dates: string | null; prev_edition_id: number | null;
      }
    | undefined;
  if (!h) throw new Error("That change wasn't found.");
  if (h.undone_at) throw new Error("That change was already undone.");
  const hc = hcFor();
  const entry = h.entry_id ? await hc.library.get(h.entry_id) : await hc.library.forBook(h.hc_book_id);
  if (!entry) throw new Error(`"${h.title}" isn't in your Hardcover library anymore.`);
  let note: string;

  if (h.created_entry) {
    await hc.library.remove(entry.id);
    note = "Removed from your Hardcover library";
  } else if (h.kind === "status" && h.prev_status) {
    await hc.library.setStatus(entry.id, h.prev_status as 1);
    const before = h.prev_read_ids ? json<number[]>(h.prev_read_ids, []) : null;
    let removed = 0;
    if (before) {
      for (const read of await hc.reads.list(entry.id)) {
        if (!before.includes(read.id)) {
          await hc.reads.delete(read.id);
          removed++;
        }
      }
    }
    if (h.prev_edition_id) await hc.library.update(entry.id, { editionId: h.prev_edition_id });
    note = `Set back to ${STATUS_NAMES[h.prev_status] ?? "its old status"}${removed ? " and removed the reading session it started" : ""}${h.prev_edition_id ? ", edition too" : ""}`;
  } else if (h.kind === "edition") {
    if (!h.prev_edition_id) throw new Error("The edition it had before isn't known, so this can't be undone automatically.");
    await hc.library.update(entry.id, { editionId: h.prev_edition_id });
    note = "Edition set back";
  } else if (h.kind === "progress" || h.kind === "dates") {
    const notes: string[] = [];
    if (h.kind === "progress") {
      await hc.reads.setProgress(entry.id, { percent: h.prev_progress ?? 0 });
      notes.push(`progress set back to ${h.prev_progress ?? 0}%`);
    }
    const d = json<{ readId: number; startedAt: string | null; finishedAt: string | null } | null>(h.prev_dates, null);
    if (d) {
      await hc.reads.update(d.readId, { startedAt: d.startedAt, ...(d.finishedAt ? { finishedAt: d.finishedAt } : {}) });
      notes.push("reading dates set back");
    }
    if (h.prev_edition_id) {
      await hc.library.update(entry.id, { editionId: h.prev_edition_id });
      notes.push("edition set back");
    }
    note = notes.join(", ").replace(/^./, (c) => c.toUpperCase());
  } else {
    throw new Error("This change can't be undone automatically.");
  }

  db.prepare("UPDATE reading_history SET undone_at = datetime('now'), undo_note = ? WHERE id = ?").run(note, h.id);
  // Keep it from being sent again until your progress changes.
  const r = db.prepare("SELECT * FROM reading WHERE user_id = ? AND abs_item_id = ?").get(U(), h.abs_item_id) as ReadingRow | undefined;
  if (r) mark(r, "skipped", `Undone by you. ${note}`, h.created_entry ? null : h.prev_status, h.prev_progress, true);
  log("info", `Undid "${h.title}": ${note}`);
  return note;
}

/**
 * Changes sent before history existed, rebuilt from what was recorded on the
 * book, so they can still be undone.
 */
export function backfillHistory() {
  const done = db.prepare("SELECT value FROM settings WHERE key = '_historyBackfilled'").get();
  if (done) return;
  const synced = db.prepare("SELECT * FROM reading WHERE sync_status = 'synced' AND sync_action IS NOT NULL").all() as unknown as ReadingRow[];
  const items = getItems(synced.map((r) => r.abs_item_id));
  const byName = Object.fromEntries(Object.entries(STATUS_NAMES).map(([k, v]) => [v, Number(k)]));
  for (const r of synced) {
    const a = r.sync_action!;
    let kind: string | null = null;
    let prevStatus: number | null = null;
    let prevProgress: number | null = null;
    if (a.startsWith("Add as")) kind = "add";
    else if (a.includes(" → ") && !a.startsWith("Progress")) {
      kind = "status";
      prevStatus = byName[a.split(" → ")[0]] ?? null;
    } else if (a.startsWith("Progress")) {
      kind = "progress";
      prevProgress = Number(a.match(/Progress ([\d.]+)%/)?.[1] ?? 0);
    }
    if (!kind || !r.hc_book_id) continue;
    db.prepare(
      `INSERT INTO reading_history (ts, abs_item_id, hc_book_id, title, description, kind, created_entry, prev_status, prev_progress)
       VALUES (COALESCE(?, datetime('now')), ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.synced_at, r.abs_item_id, r.hc_book_id, items.get(r.abs_item_id)?.title ?? "Unknown", a, kind, kind === "add" ? 1 : 0, prevStatus, prevProgress);
  }
  db.prepare("INSERT INTO settings (key, value) VALUES ('_historyBackfilled', 'true')").run();
}

// ---------------------------------------------------------------------------
// Decisions and views

export function decideItem(itemId: string, action: "match" | "ignore" | "missing" | "reset", hcBookId?: number) {
  const row = db.prepare("SELECT library_id FROM reading WHERE user_id = ? AND abs_item_id = ?").get(U(), itemId) as { library_id: string } | undefined;
  tx(() => {
    if (action === "reset") {
      db.prepare("DELETE FROM item_overrides WHERE abs_item_id = ?").run(itemId);
      db.prepare("DELETE FROM overrides WHERE abs_item_id = ? AND action = 'match'").run(itemId);
      db.prepare("UPDATE reading SET searched_key = NULL, match_source = NULL WHERE abs_item_id = ?").run(itemId);
    } else {
      if (action === "match" && !hcBookId) throw new Error("Pick a Hardcover book to match.");
      db.prepare(
        `INSERT INTO item_overrides (abs_item_id, action, hc_book_id) VALUES (?, ?, ?)
         ON CONFLICT(abs_item_id) DO UPDATE SET action = excluded.action, hc_book_id = excluded.hc_book_id, created_at = datetime('now')`,
      ).run(itemId, action, action === "match" ? hcBookId! : null);
    }
  });
  return row?.library_id ?? null;
}

/** Stores a picked book's details so the card can show it before the next sync. */
export function rememberBook(itemId: string, book: HcBookView | null) {
  if (book) db.prepare("UPDATE reading SET hc_book = ? WHERE user_id = ? AND abs_item_id = ?").run(JSON.stringify(view(book)), U(), itemId);
}

export function readingView() {
  const all = rows().filter((r) => r.progress > 0 || r.is_finished);
  const items = getItems(all.map((r) => r.abs_item_id));
  const ids = new Set<number>();
  for (const r of all) {
    if (r.hc_book_id) ids.add(r.hc_book_id);
    for (const c of json<HcCandidate[]>(r.candidates, [])) ids.add(c.id);
  }
  const shelves = myShelfStatus([...ids]);
  const covers = shelfCovers([...ids]);
  const editions = shelfEditions([...ids]);
  // The edition's cover, not Hardcover's book cover (often the print one): the one on your shelf, else the Library page's (picked or automatic).
  const hcBookOf = (r: ReadingRow) => {
    const b = json<HcBookView | null>(r.hc_book, null);
    if (!b || !r.hc_book_id) return b;
    const chosen = r.match_status === "matched" ? chosenEdition(r.abs_item_id, r.hc_book_id) : null;
    return { ...b, coverUrl: covers.get(r.hc_book_id) ?? chosen?.coverUrl ?? b.coverUrl, editionId: editions.get(r.hc_book_id) ?? chosen?.id ?? null };
  };
  const books = all
    .map((r) => {
      const item = items.get(r.abs_item_id);
      return {
        absItemId: r.abs_item_id,
        libraryId: r.library_id,
        title: item?.title ?? "Unknown",
        subtitle: item?.subtitle ?? null,
        authors: item?.authors ?? [],
        narrators: item?.narrators ?? [],
        series: item?.series ?? [],
        asin: item?.asin ?? null,
        isbn: item?.isbn ?? null,
        coverUrl: `/api/abs/cover/${r.abs_item_id}`,
        progress: percent(r),
        isFinished: !!r.is_finished,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        lastUpdate: r.last_update,
        duration: r.duration,
        matchStatus: r.match_status,
        // Shelfhelp hasn't looked for this book on Hardcover yet.
        checked: !!(r.match_source || r.searched_at),
        matchSource: r.match_source,
        hcBookId: r.hc_book_id,
        hcBook: hcBookOf(r),
        score: r.score,
        reasons: json<string[]>(r.reasons, []),
        candidates: json<HcCandidate[]>(r.candidates, []).map((c) => ({ ...c, mine: shelves.get(c.id) ?? null })),
        mine: r.hc_book_id ? (shelves.get(r.hc_book_id) ?? null) : null,
        heldReason: r.sync_status === "held" ? (r.sync_action?.startsWith("Under ") ? "threshold" : "shelves") : null,
        hcStatus: r.hc_status,
        hcStatusName: r.hc_status ? STATUS_NAMES[r.hc_status] : null,
        hcProgress: r.hc_progress,
        hcStartedAt: r.hc_started,
        hcFinishedAt: r.hc_finished,
        syncStatus: r.sync_status,
        syncAction: r.sync_action,
        syncedAt: r.synced_at,
      };
    })
    .sort((a, b) => (b.lastUpdate ?? 0) - (a.lastUpdate ?? 0));

  const count = (f: (b: (typeof books)[number]) => boolean) => books.filter(f).length;
  return {
    enabled: reader().enabled,
    autoSend: reader().autoSend,
    minProgress: reader().minProgress,
    fillDates: reader().fillDates,
    running: readingRunning(),
    counts: {
      total: books.length,
      listening: count((b) => !b.isFinished),
      finished: count((b) => b.isFinished),
      matched: count((b) => b.matchStatus === "matched"),
      review: count((b) => b.checked && b.matchStatus === "review"),
      missing: count((b) => b.checked && b.matchStatus === "missing"),
      unchecked: count((b) => !b.checked),
      ignored: count((b) => b.matchStatus === "ignored"),
      synced: count((b) => b.matchStatus === "matched" && b.syncStatus === "synced"),
      pending: count((b) => b.matchStatus === "matched" && b.syncStatus === "pending"),
      skipped: count((b) => b.matchStatus === "matched" && b.syncStatus === "skipped"),
      errors: count((b) => b.matchStatus === "matched" && b.syncStatus === "error"),
      held: count((b) => b.matchStatus === "matched" && b.syncStatus === "held"),
    },
    books,
  };
}

/** Which group a book falls in on the Reading page. Mirrors the cards there. */
export function readingState(b: { matchStatus: string; checked: boolean; hcStatus: number | null; syncStatus: string; heldReason: string | null }) {
  if (!b.checked) return "unchecked";
  if (b.matchStatus === "ignored") return "skipped";
  if (b.matchStatus === "missing") return "notfound";
  if (b.matchStatus === "review") return "review";
  if (b.hcStatus === 5) return "dnf";
  if (b.syncStatus === "pending" || b.syncStatus === "error") return "waiting";
  if (b.syncStatus === "held") return b.heldReason === "threshold" ? "under" : "skipped";
  return "synced";
}

const whoCache = new Map<string, { at: number; username: string | null; image: string | null }>();

/** A reader's Hardcover username and picture. Cached, since they rarely change. */
async function hardcoverIdentity(token: string) {
  if (!token) return { username: null, image: null };
  const hit = whoCache.get(token);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  const me = (await hardcover(token)
    .me.get()
    .catch(() => null)) as { username?: string; cachedImage?: { url?: string } | null; image?: { url?: string } | null } | null;
  const out = { at: Date.now(), username: me?.username ?? null, image: me?.cachedImage?.url ?? me?.image?.url ?? null };
  whoCache.set(token, out);
  return out;
}

/** One summary card per reader, for the Reading overview. */
export async function readingUsers(visible: Reader[], viewerId: number) {
  const last = jobsView().last;
  return Promise.all(
    visible.map((r) =>
      asReader(r, async () => {
        const view = readingView();
        const groups: Record<string, number> = { synced: 0, waiting: 0, review: 0, notfound: 0, skipped: 0, under: 0, dnf: 0, unchecked: 0 };
        for (const b of view.books) groups[readingState(b)]++;
        const errors = view.books.filter((b) => b.matchStatus === "matched" && b.syncStatus === "error").length;
        const counted = view.books.filter((b) => !["under", "dnf"].includes(readingState(b)));
        const listening = view.books.filter((b) => !b.isFinished && readingState(b) !== "under");
        const id = await hardcoverIdentity(r.hardcoverToken);
        const u = getUser(r.id)!;
        const run = last[readingJobId(r.id)] ?? null;
        return {
          id: r.id,
          name: r.name,
          absUser: u.username,
          hardcoverUser: id.username,
          hasHardcover: !!r.hardcoverToken,
          image: id.image,
          role: u.role,
          you: r.id === viewerId,
          enabled: r.enabled,
          autoSend: r.autoSend,
          minProgress: r.minProgress,
          running: view.running,
          lastRun: run ? { ok: run.ok, message: run.message, finishedAt: run.finishedAt } : null,
          counts: {
            ...groups,
            errors,
            issues: groups.review + groups.notfound + groups.skipped,
            total: counted.length,
            listening: counted.filter((b) => !b.isFinished).length,
            finished: counted.filter((b) => b.isFinished).length,
          },
          nowListening: listening.slice(0, 1).map((b) => ({ title: b.title, progress: b.progress, coverUrl: b.coverUrl }))[0] ?? null,
          covers: view.books.slice(0, 3).map((b) => b.coverUrl),
        };
      }),
    ),
  );
}
