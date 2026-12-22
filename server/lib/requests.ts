/** Book requests sent to Chaptarr, and keeping their status current. */
import { db, json } from "./db.js";
import { getSettings, type RequestFormat } from "./settings.js";
import { Chaptarr, ChaptarrConnectionError, ChaptarrError, addBody, chooseFor, errorText, findEdition, localOf, formatLabel, chaptarrProblem, type ChaptarrBook, type Format, type Profile, type RootFolder } from "./chaptarr.js";
import { hardcover, asinMappings, authorsOf, bookEditions, editionAsins, type HcEdition } from "./hardcover.js";
import { log } from "./activity.js";
import { Abs } from "./abs.js";
import { refreshLibrary, libraryIndex, idLinks, rejectedPairs } from "./library.js";
import { matchBook } from "./matcher.js";
import { resolveRequestIssue, syncRequestIssues } from "./issues.js";

export type RequestStatus = "pending" | "requested" | "downloading" | "downloaded" | "available" | "failed";

export interface RequestRow {
  id: number;
  hc_book_id: number;
  format: Format;
  title: string;
  authors: string | null;
  slug: string | null;
  cover_url: string | null;
  release_year: number | null;
  requested_by: string;
  status: RequestStatus;
  message: string | null;
  chaptarr_book_id: number | null;
  pending_id: number | null;
  abs_item_id: string | null;
  progress: number | null;
  requested_at: string;
  updated_at: string;
  checked_at: string | null;
  edition_id: number | null;
  edition_label: string | null;
  metadata_wait_since: string | null;
  retry_at: string | null;
  connection_wait_since: string | null;
  issue_id: number | null;
  failure_reported: number;
}

/** Chaptarr's answer when its metadata server hasn't finished preparing a book or author yet. */
const NOT_READY = /not ready|being prepared/i;
const METADATA_RETRY_MS = 12 * 3600_000;
const METADATA_GIVE_UP_MS = 7 * 24 * 3600_000;

/** Failures saved before 0.39.0 that were only about the connection to Chaptarr, not about the book. */
const CONNECTION_FAILURE = /^(Couldn't reach Chaptarr at |Chaptarr rejected the API key|Chaptarr answered 50[234]\.|\s*<(!doctype|html))/i;
const WAITING_FOR_CONNECTION = "Shelfhelp can't connect to Chaptarr right now. This request is saved and will be sent when Chaptarr is back.";
const SLOW_RETRY_MS = 3600_000;

export interface HcSummary {
  id: number;
  slug: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  coverUrl: string | null;
  releaseYear: number | null;
  seriesName: string | null;
  seriesPosition: number | string | null;
  hasAudiobook: boolean | null;
  rating?: number | null;
  ratingsCount?: number | null;
}

const OPEN: RequestStatus[] = ["pending", "requested", "downloading", "downloaded"];

export function requestView(r: RequestRow) {
  return {
    id: r.id,
    hcBookId: r.hc_book_id,
    format: r.format,
    title: r.title,
    authors: json<string[]>(r.authors, []),
    slug: r.slug,
    hcUrl: r.slug ? `https://hardcover.app/books/${r.slug}` : null,
    coverUrl: r.cover_url,
    releaseYear: r.release_year,
    requestedBy: requesters(r.id),
    status: r.status,
    message: r.message,
    chaptarrBookId: r.chaptarr_book_id,
    absItemId: r.abs_item_id,
    progress: r.progress,
    requestedAt: r.requested_at,
    updatedAt: r.updated_at,
    checkedAt: r.checked_at,
    editionId: r.edition_id ?? null,
    edition: r.edition_label ?? null,
    waitingForConnection: !!r.connection_wait_since,
  };
}

/** Names of everyone who asked for a request. */
function requesters(requestId: number): string[] {
  const rows = db
    .prepare(
      `SELECT COALESCE(u.display_name, u.username, u.email, 'Someone') AS name FROM request_users ru
       JOIN users u ON u.id = ru.user_id WHERE ru.request_id = ? ORDER BY ru.created_at`,
    )
    .all(requestId) as { name: string }[];
  return rows.map((r) => r.name);
}

/** Requests someone asked for, or every request when userId is left out (admins). */
export function listRequests(userId?: number) {
  const rows =
    userId === undefined
      ? (db.prepare("SELECT * FROM requests ORDER BY requested_at DESC").all() as unknown as RequestRow[])
      : (db
          .prepare("SELECT r.* FROM requests r JOIN request_users ru ON ru.request_id = r.id WHERE ru.user_id = ? ORDER BY r.requested_at DESC")
          .all(userId) as unknown as RequestRow[]);
  return rows.map(requestView);
}

export function canSeeRequest(id: number, userId: number) {
  return !!db.prepare("SELECT 1 FROM request_users WHERE request_id = ? AND user_id = ?").get(id, userId);
}

/** Request statuses for some Hardcover books, keyed by book then format. */
export function requestsFor(bookIds: number[]) {
  const out = new Map<number, Partial<Record<Format, { id: number; status: RequestStatus }>>>();
  if (!bookIds.length) return out;
  const rows = db
    .prepare(`SELECT id, hc_book_id, format, status FROM requests WHERE hc_book_id IN (${bookIds.map(() => "?").join(",")})`)
    .all(...bookIds) as { id: number; hc_book_id: number; format: Format; status: RequestStatus }[];
  for (const r of rows) {
    const m = out.get(r.hc_book_id) ?? {};
    m[r.format] = { id: r.id, status: r.status };
    out.set(r.hc_book_id, m);
  }
  return out;
}

/** Which of these Hardcover books Shelfhelp already knows are in Audiobookshelf. */
export function inLibrary(bookIds: number[]): Map<number, string> {
  const known = new Map<number, string>();
  if (!bookIds.length) return known;
  const ph = bookIds.map(() => "?").join(",");
  const queries = [
    // An ASIN/ISBN link counts unless the library linker decided that item is a different book.
    `SELECT DISTINCT i.hc_book_id, i.abs_item_id FROM id_links i
     LEFT JOIN library_links l ON l.abs_item_id = i.abs_item_id
     WHERE i.hc_book_id IN (${ph}) AND i.abs_item_id IN (SELECT id FROM abs_items)
       AND (l.abs_item_id IS NULL OR (l.status = 'matched' AND l.hc_book_id = i.hc_book_id))`,
    `SELECT hc_book_id, abs_item_id FROM list_books WHERE status = 'matched' AND hc_book_id IN (${ph})`,
    `SELECT hc_book_id, abs_item_id FROM reading WHERE match_status = 'matched' AND hc_book_id IN (${ph})`,
    `SELECT hc_book_id, abs_item_id FROM library_links WHERE status = 'matched' AND hc_book_id IN (${ph}) AND abs_item_id IN (SELECT id FROM abs_items)`,
  ];
  const rejected = rejectedPairs();
  for (const q of queries) {
    for (const r of db.prepare(q).all(...bookIds) as { hc_book_id: number; abs_item_id: string | null }[]) {
      if (r.abs_item_id && rejected.has(`${r.abs_item_id}|${r.hc_book_id}`)) continue;
      if (r.abs_item_id && !known.has(r.hc_book_id)) known.set(r.hc_book_id, r.abs_item_id);
    }
  }
  return known;
}

/**
 * Reads a Hardcover book from whatever you pasted: a hardcover.app link, a
 * slug, a book id, or `hc:123`.
 */
export function parseHardcoverRef(input: string): { id?: number; slug?: string } | null {
  const s = input.trim();
  if (!s) return null;
  const url = s.match(/hardcover\.app\/books\/([^/?#\s]+)/i);
  if (url) return { slug: decodeURIComponent(url[1]) };
  const id = s.match(/^(?:hc:)?(\d+)$/i);
  if (id) return { id: Number(id[1]) };
  if (/^[a-z0-9][a-z0-9-]*$/i.test(s)) return { slug: s.toLowerCase() };
  return null;
}

type SdkBook = {
  id: number;
  slug?: string | null;
  title?: string | null;
  subtitle?: string | null;
  releaseYear?: number | null;
  cachedImage?: { url?: string | null } | null;
  cachedContributors?: unknown;
  cachedFeaturedSeries?: unknown;
  hasAudiobook?: boolean | null;
  audioSeconds?: number | null;
  rating?: number | null;
  ratingsCount?: number | null;
};

export function summarizeBook(b: SdkBook | object): HcSummary {
  return summarize(b as SdkBook);
}

function summarize(b: SdkBook): HcSummary {
  const fs = (b.cachedFeaturedSeries && typeof b.cachedFeaturedSeries === "object" ? b.cachedFeaturedSeries : {}) as {
    series?: { name?: string };
    position?: number | string | null;
  };
  return {
    id: b.id,
    slug: b.slug ?? null,
    title: b.title ?? "Untitled",
    subtitle: b.subtitle ?? null,
    authors: authorsOf(b.cachedContributors as Parameters<typeof authorsOf>[0]),
    coverUrl: b.cachedImage?.url ?? null,
    releaseYear: b.releaseYear ?? null,
    seriesName: fs.series?.name ?? null,
    seriesPosition: fs.position ?? null,
    hasAudiobook: b.hasAudiobook ?? (b.audioSeconds ? true : null),
    rating: b.rating ?? null,
    ratingsCount: b.ratingsCount ?? null,
  };
}

export async function hardcoverBook(ref: { id?: number; slug?: string }): Promise<HcSummary | null> {
  const hc = hardcover();
  if (ref.id) {
    const [b] = (await hc.books.getMany([ref.id])).items;
    return b ? summarize(b as unknown as SdkBook) : null;
  }
  if (ref.slug) {
    const b = await hc.books.getBySlug(ref.slug);
    return b ? summarize(b as unknown as SdkBook) : null;
  }
  return null;
}

/** A short description of an edition: narrator, publisher, year. */
export function editionLabel(e: HcEdition): string {
  const year = e.releaseDate?.slice(0, 4) ?? null;
  return (
    [
      e.narrators.length ? `Narrated by ${e.narrators.join(", ")}` : null,
      e.publisher,
      e.editionFormat && !e.narrators.length ? e.editionFormat : null,
      year,
      e.language && !/^english$/i.test(e.language) ? e.language : null,
    ]
      .filter(Boolean)
      .join(" · ") || `Hardcover edition ${e.id}`
  );
}

export function formatsFor(f: RequestFormat): Format[] {
  return f === "both" ? ["audiobook", "ebook"] : [f];
}

function save(hcBook: HcSummary, format: Format, patch: Partial<RequestRow>, by = "admin"): RequestRow {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO requests (hc_book_id, format, title, authors, slug, cover_url, release_year, requested_by, status, requested_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)
     ON CONFLICT(hc_book_id, format) DO UPDATE SET
       title = excluded.title, authors = excluded.authors, slug = excluded.slug, cover_url = excluded.cover_url,
       release_year = excluded.release_year, requested_by = excluded.requested_by, requested_at = excluded.requested_at,
       updated_at = excluded.updated_at`,
  ).run(hcBook.id, format, hcBook.title, JSON.stringify(hcBook.authors), hcBook.slug, hcBook.coverUrl, hcBook.releaseYear, by, now, now);
  const row = db.prepare("SELECT * FROM requests WHERE hc_book_id = ? AND format = ?").get(hcBook.id, format) as unknown as RequestRow;
  return update(row.id, {
    message: null,
    chaptarr_book_id: null,
    pending_id: null,
    abs_item_id: null,
    progress: null,
    metadata_wait_since: null,
    retry_at: null,
    connection_wait_since: null,
    failure_reported: 0,
    ...patch,
  });
}

function update(id: number, patch: Partial<RequestRow>): RequestRow {
  const keys = Object.keys(patch).filter((k) => k !== "id");
  if (keys.length) {
    const sets = [...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ");
    db.prepare(`UPDATE requests SET ${sets} WHERE id = ?`).run(
      ...keys.map((k) => (patch as Record<string, unknown>)[k] as string | number | null),
      new Date().toISOString(),
      id,
    );
  }
  return db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as unknown as RequestRow;
}

/** The lookup result for one format, plus the copy Chaptarr already has, if any. */
async function findIn(c: Chaptarr, hcBookId: number, format: Format) {
  // Ask without a format filter: Chaptarr returns both formats of a book, and a
  // filtered lookup can come back empty for books it only lists one way.
  // "Metadata for hc:… is not ready" (503) is thrown; requestBook waits and retries.
  const results: ChaptarrBook[] = await c.lookup(`hc:${hcBookId}`);
  const same = (b: ChaptarrBook) => (b.mediaType ?? "").toLowerCase() === format;
  const found = results.find(same) ?? results[0] ?? null;
  const local = results.map((r) => localOf(r, format)).find(Boolean) ?? null;
  return { found, local, results };
}

export interface RequestOutcome {
  format: Format;
  status: RequestStatus;
  message: string;
  request: ReturnType<typeof requestView>;
}

/** Sends one book to Chaptarr in one or both formats. */
export async function requestBook(
  hcBookId: number,
  format: RequestFormat,
  userId: number,
  editionIds: Partial<Record<Format, number | null>> = {},
): Promise<RequestOutcome[]> {
  const by = String(userId);
  const s = getSettings();
  if (!s.requestsEnabled) throw new Error("Requests are turned off. Turn them on in Settings, Chaptarr.");
  const c = new Chaptarr(undefined, undefined, s);
  const hcBook = await hardcoverBook({ id: hcBookId });
  if (!hcBook) throw new Error(`Hardcover has no book ${hcBookId}.`);
  // The exact editions asked for, checked against Hardcover.
  const picked: Partial<Record<Format, HcEdition>> = {};
  if (Object.values(editionIds).some(Boolean)) {
    const all = await bookEditions(hcBookId);
    for (const f of formatsFor(format)) {
      const id = editionIds[f];
      if (!id) continue;
      const e = all.find((x) => x.id === Number(id));
      if (!e) throw new Error(`Hardcover has no edition ${id} of ${hcBook.title}.`);
      picked[f] = e;
    }
  }
  const out: RequestOutcome[] = [];
  // When Chaptarr can't be reached, each request is still saved, and sent once it's back.
  let offline: ChaptarrConnectionError | null = null;
  const [roots, quality, metadata] = await Promise.all([c.rootFolders(), c.qualityProfiles(), c.metadataProfiles()]).catch((err) => {
    if (!(err instanceof ChaptarrConnectionError)) throw err;
    offline = err;
    return [[], [], []] as [RootFolder[], Profile[], Profile[]];
  });
  // New authors get the requester's tag as they're added; existing ones are
  // tagged by tagInChaptarr below.
  let tagIds: number[] = [];
  const label = s.chaptarrTagRequests ? requesterLabel(userId) : null;
  if (label && !offline) tagIds = await c.ensureTag(label).then((id) => [id]).catch(() => []);
  for (const f of formatsFor(format)) {
    let row: RequestRow;
    const edition = picked[f] ?? null;
    try {
      if (offline) throw offline;
      row = await requestOne(c, hcBook, f, chooseFor(f, s, roots, quality, metadata), s.requestSearchNow, by, tagIds, edition);
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof ChaptarrConnectionError) {
        const before = db.prepare("SELECT metadata_wait_since, connection_wait_since FROM requests WHERE hc_book_id = ? AND format = ?").get(hcBookId, f) as
          | { metadata_wait_since: string | null; connection_wait_since: string | null }
          | undefined;
        row = save(
          hcBook,
          f,
          {
            status: "pending",
            message: WAITING_FOR_CONNECTION,
            metadata_wait_since: before?.metadata_wait_since ?? null,
            connection_wait_since: before?.connection_wait_since ?? new Date().toISOString(),
            ...editionPatch(edition),
          },
          by,
        );
      } else if (NOT_READY.test(message)) {
        // Chaptarr's metadata server is still preparing the book: wait and try again, don't fail.
        const before = db.prepare("SELECT metadata_wait_since FROM requests WHERE hc_book_id = ? AND format = ?").get(hcBookId, f) as
          | { metadata_wait_since: string | null }
          | undefined;
        const now = new Date();
        row = save(
          hcBook,
          f,
          {
            status: "pending",
            message: "Waiting on Chaptarr's metadata server. Shelfhelp will try again in 12 hours.",
            metadata_wait_since: before?.metadata_wait_since ?? now.toISOString(),
            retry_at: new Date(now.getTime() + METADATA_RETRY_MS).toISOString(),
            ...editionPatch(edition),
          },
          by,
        );
      } else {
        row = save(hcBook, f, { status: "failed", message, ...editionPatch(edition) }, by);
      }
    }
    db.prepare("INSERT OR IGNORE INTO request_users (request_id, user_id) VALUES (?, ?)").run(row.id, userId);
    const label = `${hcBook.title} (${formatLabel(f).toLowerCase()})`;
    log(row.status === "failed" ? "warn" : "info", row.status === "failed" ? `Request for ${label} failed: ${row.message}` : `Requested ${label}: ${row.message}`);
    out.push({ format: f, status: row.status, message: row.message ?? "", request: requestView(row) });
  }
  reportFailures();
  // Check on it soon: it may already be in Audiobookshelf, and the author needs tagging.
  setTimeout(() => refreshRequests(0).catch(() => {}), 2000).unref();
  return out;
}

const editionPatch = (e: HcEdition | null): Partial<RequestRow> => ({ edition_id: e?.id ?? null, edition_label: e ? editionLabel(e) : null });

async function requestOne(
  c: Chaptarr,
  hcBook: HcSummary,
  format: Format,
  choice: ReturnType<typeof chooseFor>,
  searchNow: boolean,
  by: string,
  tagIds: number[] = [],
  edition: HcEdition | null = null,
): Promise<RequestRow> {
  const { found, local } = await findIn(c, hcBook.id, format);
  const ed = editionPatch(edition);
  const save_ = (b: HcSummary, f: Format, patch: Partial<RequestRow>, who: string) => save(b, f, { ...ed, ...patch }, who);
  if (local) {
    const note = edition ? " Chaptarr already had the book, so the edition you picked wasn't changed there." : "";
    if (local.hasFiles) {
      return save_(hcBook, format, { status: "downloaded", chaptarr_book_id: local.id, message: `Chaptarr already has this.${note}` }, by);
    }
    if (!local.monitored) await c.monitor([local.id]);
    if (searchNow) await c.search([local.id]);
    return save_(
      hcBook,
      format,
      {
        status: "requested",
        chaptarr_book_id: local.id,
        message: `${local.monitored ? "Chaptarr already wanted this; searching again." : "Chaptarr had this unmonitored; now monitored and searching."}${note}`,
      },
      by,
    );
  }
  if (!found) {
    return save_(hcBook, format, { status: "failed", message: `Chaptarr couldn't find hc:${hcBook.id} in its metadata.` }, by);
  }
  if (choice.problem) return save_(hcBook, format, { status: "failed", message: choice.problem }, by);

  const mappings = edition ? await asinMappings(hcBook.id).catch(() => []) : [];
  const editionIndex = edition ? findEdition(found.editions, { ...edition, asins: editionAsins(edition, mappings) }) : -1;
  const editionNote = !edition
    ? ""
    : editionIndex >= 0
      ? " Using the edition you picked."
      : " Chaptarr doesn't list the edition you picked, so it may grab a different one.";
  const { status, data } = await c.add(addBody(found, format, choice, searchNow, tagIds, editionIndex), format);
  if (status === 201 || status === 200) {
    const id = (data as { id?: number } | null)?.id ?? null;
    return save_(
      hcBook,
      format,
      { status: "requested", chaptarr_book_id: id, message: `${searchNow ? "Added to Chaptarr and searching." : "Added to Chaptarr."}${editionNote}` },
      by,
    );
  }
  if (status === 202) {
    const d = data as { pendingId?: number; message?: string } | null;
    return save_(
      hcBook,
      format,
      { status: "pending", pending_id: d?.pendingId ?? null, message: d?.message || "Chaptarr is importing the author first; the book follows." },
      by,
    );
  }
  if (status === 409) {
    const d = data as { message?: string; candidates?: { title?: string; authorName?: string }[] } | null;
    const names = (d?.candidates ?? [])
      .map((x) => (x.title && x.authorName && x.title !== x.authorName ? `${x.title} by ${x.authorName}` : (x.title ?? x.authorName ?? "")))
      .filter(Boolean);
    return save_(
      hcBook,
      format,
      { status: "failed", message: `${d?.message || "Chaptarr matched more than one book or author."}${names.length ? ` (${names.join("; ")})` : ""}` },
      by,
    );
  }
  throw new ChaptarrError(errorText(data, status), status, data);
}

/**
 * Forgets a request in Shelfhelp (Chaptarr keeps the book). An admin removes
 * it for everyone; anyone else just stops following it.
 */
export function forgetRequest(id: number, userId: number, admin: boolean) {
  const issue = (db.prepare("SELECT issue_id FROM requests WHERE id = ?").get(id) as { issue_id: number | null } | undefined)?.issue_id;
  removeRequest(id, userId, admin);
  if (issue) resolveRequestIssue(issue);
}

function removeRequest(id: number, userId: number, admin: boolean) {
  if (admin) {
    db.prepare("DELETE FROM request_users WHERE request_id = ?").run(id);
    db.prepare("DELETE FROM requests WHERE id = ?").run(id);
    return;
  }
  db.prepare("DELETE FROM request_users WHERE request_id = ? AND user_id = ?").run(id, userId);
  const left = db.prepare("SELECT COUNT(*) AS n FROM request_users WHERE request_id = ?").get(id) as { n: number };
  if (!left.n) db.prepare("DELETE FROM requests WHERE id = ?").run(id);
}

/**
 * Sends a request to Chaptarr again. It stays the original requester's request:
 * whoever presses Retry isn't added as a requester, and the request date is kept.
 */
export async function retryRequest(id: number, userId: number) {
  const r = db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as unknown as RequestRow | undefined;
  if (!r) throw new Error("That request is gone.");
  const first = db.prepare("SELECT user_id FROM request_users WHERE request_id = ? ORDER BY created_at, rowid LIMIT 1").get(id) as { user_id: number } | undefined;
  // Sending again replaces the reason it failed, so keep that in Activity.
  if (r.status === "failed" && r.message) log("info", `Sending ${r.title} (${r.format}) to Chaptarr again. Last time it failed with: ${r.message}`);
  const owner = first?.user_id ?? (Number(r.requested_by) || userId);
  const out = await requestBook(r.hc_book_id, r.format, owner, r.edition_id ? { [r.format]: r.edition_id } : {});
  db.prepare("UPDATE requests SET requested_at = ? WHERE id = ?").run(r.requested_at, id);
  return out.map((o) => (o.request.id === id ? { ...o, request: { ...o.request, requestedAt: r.requested_at } } : o));
}

/** Tries a request again on its own while Chaptarr's metadata isn't ready, for up to a week. */
async function retryWaiting(r: RequestRow) {
  if (!r.metadata_wait_since) return;
  const now = Date.now();
  if (r.retry_at && Date.parse(r.retry_at) > now) return;
  if (now - Date.parse(r.metadata_wait_since) > METADATA_GIVE_UP_MS) {
    update(r.id, {
      status: "failed",
      metadata_wait_since: null,
      retry_at: null,
      message: "Chaptarr's metadata server didn't finish preparing this book within a week. Try again later.",
    });
    return;
  }
  try {
    const outcomes = await retryRequest(r.id, 0);
    const o = outcomes.find((x) => x.request.id === r.id);
    if (o && o.status !== "pending") log("info", `Chaptarr's metadata for ${r.title} is ready now: ${o.message}`);
  } catch (err) {
    update(r.id, { retry_at: new Date(now + METADATA_RETRY_MS).toISOString() });
    log("warn", `Trying ${r.title} again in Chaptarr failed: ${(err as Error).message}`);
  }
}

/** Sends the requests that were waiting for the connection to Chaptarr, now that it answers. */
async function sendWaiting() {
  // Requests that failed over the connection before Shelfhelp kept them waiting.
  const failed = db.prepare("SELECT * FROM requests WHERE status = 'failed'").all() as unknown as RequestRow[];
  for (const r of failed) {
    if (!r.message || !CONNECTION_FAILURE.test(r.message)) continue;
    const why = /^\s*</.test(r.message) ? (/invalid hostname/i.test(r.message) ? "Chaptarr refused the address Shelfhelp uses (Invalid Hostname)." : "Chaptarr's address answered with a web page.") : r.message;
    log("info", `${r.title} (${r.format}) failed earlier because of the connection to Chaptarr, so it's being sent again. It had failed with: ${why}`);
    update(r.id, { status: "pending", message: WAITING_FOR_CONNECTION, connection_wait_since: new Date().toISOString(), retry_at: null });
  }
  const waiting = db
    .prepare("SELECT * FROM requests WHERE status = 'pending' AND connection_wait_since IS NOT NULL AND (retry_at IS NULL OR retry_at <= ?) ORDER BY requested_at")
    .all(new Date().toISOString()) as unknown as RequestRow[];
  for (const r of waiting) {
    // Someone may have removed it, or sent it again, while the ones before it were being sent.
    if (!db.prepare("SELECT 1 FROM requests WHERE id = ? AND connection_wait_since IS NOT NULL").get(r.id)) continue;
    try {
      const o = (await retryRequest(r.id, 0)).find((x) => x.request.id === r.id);
      if (!o?.request.waitingForConnection) continue;
      // Chaptarr went away again: the rest wait for the next check.
      if (chaptarrProblem()) return;
      // It answers, but was too slow for this book: leave it a while.
      update(r.id, { retry_at: new Date(Date.now() + SLOW_RETRY_MS).toISOString() });
    } catch (err) {
      update(r.id, { retry_at: new Date(Date.now() + SLOW_RETRY_MS).toISOString() });
      log("warn", `Sending ${r.title} to Chaptarr failed: ${(err as Error).message} Shelfhelp will try again in an hour.`);
    }
  }
}

/** Failed requests show up on the Issues page. Ones that only wait for the connection are sent again instead. */
function reportFailures() {
  try {
    syncRequestIssues((message) => CONNECTION_FAILURE.test(message));
  } catch (err) {
    log("warn", `Couldn't update the issues for failed requests: ${(err as Error).message}`);
  }
}

let refreshing: Promise<void> | null = null;
let lastRefresh = 0;

/** Brings open requests up to date. Skips if it ran in the last `minAgeMs`. */
export function refreshRequests(minAgeMs = 30_000): Promise<void> {
  if (refreshing) return refreshing;
  if (Date.now() - lastRefresh < minAgeMs) return Promise.resolve();
  refreshing = doRefresh()
    .catch((err) => log("warn", `Couldn't check requests: ${(err as Error).message}`))
    .finally(() => {
      reportFailures();
      lastRefresh = Date.now();
      refreshing = null;
    });
  return refreshing;
}

async function doRefresh() {
  const settings = getSettings();
  const connected = !!settings.chaptarrUrl && !!settings.chaptarrApiKey && (await new Chaptarr(undefined, undefined, settings).check());
  if (connected && settings.requestsEnabled) await sendWaiting();
  const open = (db.prepare(`SELECT * FROM requests WHERE status IN (${OPEN.map(() => "?").join(",")})`).all(...OPEN) as unknown as RequestRow[]);
  if (!open.length) {
    if (connected) await tagInChaptarr();
    return;
  }
  const s = settings;
  const now = new Date().toISOString();

  if (connected) {
    const c = new Chaptarr(undefined, undefined, s);
    const queue = await c.queue().catch(() => [] as Awaited<ReturnType<Chaptarr["queue"]>>);
    const queued = new Map(queue.filter((q) => q.bookId).map((q) => [q.bookId!, q]));
    for (const r of open) {
      if (r.status === "downloaded" || r.connection_wait_since) continue;
      try {
        let bookId = r.chaptarr_book_id;
        if (!bookId) {
          let local: { id: number } | null = null;
          try {
            ({ local } = await findIn(c, r.hc_book_id, r.format));
          } catch (err) {
            // Chaptarr is still preparing the book's metadata; that's not a problem to show.
            if (!NOT_READY.test((err as Error).message)) throw err;
          }
          bookId = local?.id ?? null;
          if (!bookId) {
            update(r.id, { checked_at: now });
            // Waiting on Chaptarr's metadata: ask again now and then.
            if (r.metadata_wait_since) await retryWaiting(r);
            continue;
          }
        }
        let book: ChaptarrBook;
        try {
          book = await c.book(bookId);
        } catch (err) {
          if (err instanceof ChaptarrError && err.status === 404) {
            // The row id changed or the book was removed; look it up again by Hardcover id.
            const { local } = await findIn(c, r.hc_book_id, r.format);
            if (!local) {
              update(r.id, { status: "failed", chaptarr_book_id: null, message: "The book isn't in Chaptarr anymore.", checked_at: now });
              continue;
            }
            book = await c.book(local.id);
          } else throw err;
        }
        const hasFiles = !!book.hasFiles || (book.statistics?.bookFileCount ?? 0) > 0;
        const q = queued.get(book.id);
        if (hasFiles) {
          update(r.id, { status: "downloaded", chaptarr_book_id: book.id, progress: 100, message: "Downloaded by Chaptarr.", checked_at: now });
        } else if (q || book.grabbed) {
          const progress = q?.size ? Math.round(((q.size - (q.sizeleft ?? 0)) / q.size) * 100) : null;
          update(r.id, {
            status: "downloading",
            chaptarr_book_id: book.id,
            progress,
            message: q?.errorMessage || (q?.timeleft ? `Downloading, ${q.timeleft} left.` : "Downloading."),
            checked_at: now,
          });
        } else {
          update(r.id, {
            status: "requested",
            chaptarr_book_id: book.id,
            progress: null,
            message: book.monitored === false ? "In Chaptarr but not monitored." : "Waiting for Chaptarr to find a release.",
            checked_at: now,
          });
        }
      } catch (err) {
        // The connection dropped: the notice in Shelfhelp says so, and the request keeps its last message.
        if (err instanceof ChaptarrConnectionError) continue;
        update(r.id, { checked_at: now, message: `Couldn't check Chaptarr: ${(err as Error).message}` });
      }
    }
  }

  const arrived = await markAvailable(s.absUrl && s.absToken ? true : false);
  if (connected) await tagInChaptarr();
  // Collections made from requests pick up books as they arrive.
  if (arrived) {
    const { syncList } = await import("./sync.js");
    const lists = db.prepare("SELECT id FROM lists WHERE source_type = 'requests' AND enabled = 1").all() as { id: number }[];
    for (const l of lists) await syncList(l.id).catch(() => {});
  }
}

/** Audiobook requests that show up in Audiobookshelf become Available. */
async function markAvailable(absReady: boolean) {
  const waiting = db
    .prepare("SELECT * FROM requests WHERE format = 'audiobook' AND status IN ('requested', 'downloading', 'downloaded')")
    .all() as unknown as RequestRow[];
  if (!waiting.length) return 0;
  // Pull a fresh copy of the library once something has downloaded.
  if (absReady && waiting.some((r) => r.status === "downloaded")) {
    try {
      for (const lib of await new Abs().selectedLibraries()) await refreshLibrary(lib.id, { maxAgeMs: 10 * 60_000 });
    } catch {
      /* Audiobookshelf unreachable; try again next time */
    }
  }
  const found = inLibrary(waiting.map((r) => r.hc_book_id));
  let newlyAvailable = 0;
  const libs = (db.prepare("SELECT DISTINCT library_id FROM abs_items").all() as { library_id: string }[]).map((l) => l.library_id);
  for (const r of waiting) {
    let itemId = found.get(r.hc_book_id) ?? null;
    if (!itemId && r.status === "downloaded") {
      // No ASIN/ISBN link yet: fall back to a confident title and author match.
      for (const lib of libs) {
        const m = matchBook({ id: r.hc_book_id, title: r.title, authors: json<string[]>(r.authors, []) }, libraryIndex(lib), idLinks(lib), "strict", rejectedPairs());
        if (m.status === "matched" && m.absItemId) {
          itemId = m.absItemId;
          break;
        }
      }
    }
    if (itemId) {
      update(r.id, { status: "available", abs_item_id: itemId, progress: 100, message: "In Audiobookshelf." });
      newlyAvailable++;
    }
  }
  return newlyAvailable;
}

/** The Chaptarr tag for a requester, from the format in Settings. */
export function requesterTag(username: string, format = getSettings().chaptarrTagFormat) {
  return (format || "{user}").replace(/\{user\}/g, username).trim().toLowerCase();
}

function requesterLabel(userId: number): string | null {
  const u = db.prepare("SELECT COALESCE(username, display_name, email) AS name FROM users WHERE id = ?").get(userId) as { name: string | null } | undefined;
  return u?.name ? requesterTag(u.name) : null;
}

/**
 * Tags the author of each requested book in Chaptarr with who asked for it,
 * like Seerr tags requests in Sonarr and Radarr. Chaptarr keeps tags on
 * authors (per format), not on single books. Each requester is tagged once;
 * a tag you remove in Chaptarr isn't put back.
 */
export async function tagInChaptarr() {
  const s = getSettings();
  if (!s.chaptarrTagRequests || !s.chaptarrUrl || !s.chaptarrApiKey) return;
  const todo = db
    .prepare(
      `SELECT ru.request_id, ru.user_id, r.chaptarr_book_id, r.format FROM request_users ru JOIN requests r ON r.id = ru.request_id
       WHERE r.chaptarr_book_id IS NOT NULL AND r.status != 'failed' AND ru.chaptarr_tagged_at IS NULL`,
    )
    .all() as { request_id: number; user_id: number; chaptarr_book_id: number; format: Format }[];
  if (!todo.length) return;
  const c = new Chaptarr(undefined, undefined, s);
  const tagIds = new Map<string, number>();
  for (const t of todo) {
    try {
      const label = requesterLabel(t.user_id);
      if (label) {
        if (!tagIds.has(label)) tagIds.set(label, await c.ensureTag(label));
        const book = await c.book(t.chaptarr_book_id);
        const authorId = book.authorId ?? book.author?.id;
        if (!authorId) continue;
        if (await c.tagAuthor(authorId, t.format, tagIds.get(label)!)) {
          log("info", `Tagged ${book.author?.authorName ?? "an author"} in Chaptarr with "${label}"`);
        }
      }
      db.prepare("UPDATE request_users SET chaptarr_tagged_at = ? WHERE request_id = ? AND user_id = ?").run(new Date().toISOString(), t.request_id, t.user_id);
    } catch (err) {
      // The book is gone from Chaptarr: nothing to tag.
      if (err instanceof ChaptarrError && err.status === 404) {
        db.prepare("UPDATE request_users SET chaptarr_tagged_at = ? WHERE request_id = ? AND user_id = ?").run(new Date().toISOString(), t.request_id, t.user_id);
        continue;
      }
      log("warn", `Couldn't tag a requested author in Chaptarr: ${(err as Error).message}`);
    }
  }
}

/** A collection source: one person's requests (userId) or everyone's (0). */
export function requestSource(userId: number) {
  const rows = (
    userId
      ? db
          .prepare(
            `SELECT r.* FROM requests r JOIN request_users ru ON ru.request_id = r.id WHERE ru.user_id = ?
             GROUP BY r.hc_book_id ORDER BY MAX(ru.created_at) DESC`,
          )
          .all(userId)
      : db.prepare("SELECT r.* FROM requests r GROUP BY r.hc_book_id ORDER BY MAX(r.requested_at) DESC").all()
  ) as unknown as RequestRow[];
  const u = userId ? (db.prepare("SELECT COALESCE(display_name, username, email) AS name FROM users WHERE id = ?").get(userId) as { name: string } | undefined) : null;
  if (userId && !u) throw new Error("That person isn't a Shelfhelp user anymore.");
  const who = u?.name ?? null;
  const name = who ? `${who.charAt(0).toUpperCase()}${who.slice(1)}${/s$/i.test(who) ? "'" : "'s"} requests` : "Everyone's requests";
  const books = rows.map((r, i) => ({
    id: r.hc_book_id,
    position: i,
    slug: r.slug,
    title: r.title,
    subtitle: null,
    authors: json<string[]>(r.authors, []),
    seriesName: null,
    seriesPosition: null,
    coverUrl: r.cover_url,
    releaseYear: r.release_year,
    audioSeconds: null,
  }));
  return {
    info: {
      id: userId,
      slug: null,
      name,
      description: who ? `Books ${who} requested in Shelfhelp.` : "Books requested in Shelfhelp.",
      booksCount: books.length,
      owner: null,
      coverUrls: books.slice(0, 6).map((b) => b.coverUrl).filter((x): x is string => !!x),
    },
    books,
  };
}

/** Request sources for the New Collection picker. */
export function requestSources() {
  const people = db
    .prepare(
      `SELECT ru.user_id AS id, COUNT(DISTINCT r.hc_book_id) AS n FROM request_users ru JOIN requests r ON r.id = ru.request_id
       GROUP BY ru.user_id ORDER BY n DESC`,
    )
    .all() as { id: number; n: number }[];
  return [{ id: 0 }, ...people].map((p) => {
    const { info } = requestSource(p.id);
    return { ...info, sourceType: "requests" as const, defaultCollectionName: info.name };
  });
}

let timer: NodeJS.Timeout | null = null;

/** Checks the connection to Chaptarr and open requests every few minutes, and every minute while Chaptarr can't be reached. */
export function startRequestWatcher(everyMs = 60_000, normalEvery = 5) {
  if (timer) return;
  // Clean up and catch up shortly after starting.
  setTimeout(() => refreshRequests(0).catch(() => {}), 10_000).unref();
  let ticks = 0;
  timer = setInterval(() => {
    ticks++;
    if (chaptarrProblem() || ticks % normalEvery === 0) refreshRequests(0);
  }, everyMs);
  timer.unref();
}

export function requestCounts(userId?: number) {
  const rows = (
    userId === undefined
      ? db.prepare("SELECT status, COUNT(*) AS n FROM requests GROUP BY status").all()
      : db
          .prepare("SELECT r.status, COUNT(*) AS n FROM requests r JOIN request_users ru ON ru.request_id = r.id WHERE ru.user_id = ? GROUP BY r.status")
          .all(userId)
  ) as { status: RequestStatus; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Partial<Record<RequestStatus, number>>;
}
