import { HardcoverClient, RateLimitError, fetchTransport, type Transport, type RateLimitState, type CachedContributor, type CachedFeaturedSeries, type CachedImage } from "@hardcover/sdk";
import { config } from "./config.js";
import { getSettings } from "./settings.js";
import { isbnForms, seriesNumber, languageRank } from "./normalize.js";
import { oauthUserId, sessionFor } from "./hcauth.js";
import { log } from "./activity.js";

const clients = new Map<string, HardcoverClient>();

/** The latest rate-limit report per token, from Hardcover's response headers. */
const usage = new Map<string, { state: RateLimitState; at: number }>();

/** API usage for a token, as Hardcover last reported it. Pass probe to ask Hardcover now if nothing's known yet. */
export async function hardcoverUsage(token: string, probe = false) {
  let hit = usage.get(token);
  if (!hit && probe) {
    await hardcover(token).books.getMany([1]).catch(() => null);
    hit = usage.get(token);
  }
  if (!hit) return null;
  const { burst, daily, tier } = hit.state;
  const ago = (Date.now() - hit.at) / 1000;
  const left = (s: number | undefined) => (s === undefined ? null : Math.max(0, Math.round(s - ago)));
  return {
    plan: tier ?? null,
    perMinute: burst?.perMinute ?? burst?.limit ?? null,
    dailyLimit: daily?.limit ?? null,
    dailyRemaining: daily?.remaining ?? null,
    dailyUsed: daily?.limit != null && daily.remaining != null ? daily.limit - daily.remaining : null,
    dailyResetsIn: left(daily?.resetSeconds),
    seenAt: new Date(hit.at).toISOString(),
  };
}

/**
 * Hardcover bans clients that keep sending after a 429, so after one Shelfhelp
 * holds every request with that token until Retry-After has passed. A short
 * wait (the per-minute allowance) is waited out; a long one (the daily limit)
 * fails at once with HardcoverPausedError, without asking Hardcover.
 */
const holds = new Map<string, number>();
const LONG_WAIT_S = 120;

/** Hardcover's daily limit is used up for this token, so Shelfhelp isn't asking it. */
export class HardcoverPausedError extends Error {
  constructor(
    readonly until: number,
    what = "Hardcover's daily limit is used up",
  ) {
    super(`${what}. Shelfhelp will ask Hardcover again after ${new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`);
    this.name = "HardcoverPausedError";
  }
}

/** True for errors that mean "stop asking Hardcover for now": a 429 or a held token. */
export function isRateLimited(err: unknown): boolean {
  return err instanceof HardcoverPausedError || err instanceof RateLimitError;
}

/** When a long hold on this token ends (ms), or null when Hardcover can be asked now. */
export function heldUntil(token = getSettings().hardcoverToken): number | null {
  const until = token ? holds.get(token) : undefined;
  if (!until || until <= Date.now()) return null;
  return until - Date.now() > LONG_WAIT_S * 1000 || dailySpent(token) ? until : null;
}

function dailySpent(token: string) {
  return usage.get(token)?.state.daily?.remaining === 0;
}

/** Queries Hardcover refused (e.g. its query analyzer), logged once an hour each. */
const refusedLogged = new Map<string, number>();

function guardedTransport(token: string): Transport {
  const inner = fetchTransport();
  return {
    async send(request) {
      const until = holds.get(token);
      if (until && until > Date.now()) {
        if (until - Date.now() > LONG_WAIT_S * 1000 || dailySpent(token)) throw new HardcoverPausedError(until);
        await new Promise((r) => setTimeout(r, until - Date.now()));
      }
      const res = await inner.send(request);
      if (res.status === 429) {
        const after = Number(res.headers["retry-after"]);
        const seconds = Number.isFinite(after) && after > 0 ? after : 60;
        const next = Date.now() + seconds * 1000;
        if (next > (holds.get(token) ?? 0)) holds.set(token, next);
        if (seconds > LONG_WAIT_S) log("warn", `Hardcover's rate limit was reached. Shelfhelp stops asking Hardcover with this key for ${Math.ceil(seconds / 60)} minutes.`);
      } else if (res.status === 200 && res.body.includes('"errors"')) {
        noteRefused(request.body, res.body);
      }
      return res;
    },
  };
}

function noteRefused(requestBody: string, responseBody: string) {
  try {
    const { operationName } = JSON.parse(requestBody) as { operationName?: string };
    const { errors } = JSON.parse(responseBody) as { errors?: { message?: string }[] };
    if (!errors?.length) return;
    const name = operationName || "a query";
    const last = refusedLogged.get(name) ?? 0;
    if (Date.now() - last < 3600_000) return;
    refusedLogged.set(name, Date.now());
    log("warn", `Hardcover refused ${name}: ${errors.map((e) => e.message).filter(Boolean).join("; ").slice(0, 300)}`);
  } catch {
    // Not JSON: the SDK reports it.
  }
}

/** Below this share of the daily limit, background jobs stop so the app itself keeps working. */
const RESERVE = 0.15;

/**
 * Throws when background work shouldn't use Hardcover now: a token is held after
 * a 429, or less than 15% of its daily limit is left. Jobs call this before each
 * lookup, so they stop cleanly and pick up again on a later run.
 */
export function assertBudget(...tokens: (string | undefined | null)[]) {
  for (const token of new Set(tokens.length ? tokens : [getSettings().hardcoverToken])) {
    if (!token) continue;
    const until = heldUntil(token);
    if (until) throw new HardcoverPausedError(until);
    const hit = usage.get(token);
    const daily = hit?.state.daily;
    if (!hit || daily?.limit == null || daily.remaining == null) continue;
    const resetAt = hit.at + (daily.resetSeconds ?? 0) * 1000;
    if (daily.resetSeconds != null && resetAt <= Date.now()) continue;
    if (daily.remaining < daily.limit * RESERVE) {
      throw new HardcoverPausedError(
        daily.resetSeconds != null ? resetAt : Date.now() + 3600_000,
        `Paused to save Hardcover's daily limit (${daily.remaining} of ${daily.limit} left)`,
      );
    }
  }
}

/**
 * A Hardcover client. With no token, the server's own key from Settings (shared
 * data only). A reader's token is either a pasted key or `oauth:<userId>` for
 * someone who signed in with Hardcover, whose tokens refresh themselves.
 */
export function hardcover(token = getSettings().hardcoverToken): HardcoverClient {
  if (!token) throw new Error("Hardcover isn't set up yet. Add the server's Hardcover key in Settings.");
  const userId = oauthUserId(token);
  const key = userId != null ? `${token}|${getSettings().hardcoverClientId}` : token;
  const hit = clients.get(key);
  if (hit) return hit;
  const client = new HardcoverClient({
    ...(userId != null ? { auth: sessionFor(userId) } : { token }),
    // Hardcover reports the plan, per-minute allowance and daily usage on each answer.
    onRateLimit: (state) => usage.set(token, { state, at: Date.now() }),
    transport: guardedTransport(token),
    ...(process.env.HARDCOVER_ENDPOINT ? { endpoint: process.env.HARDCOVER_ENDPOINT } : {}),
    userAgent: `shelfhelp/${config.version}`,
    onWarning: (m) => console.warn(`[hardcover] ${m}`),
  });
  clients.set(key, client);
  return client;
}

/** Forgets cached clients and checks for a token, after someone signs in again or disconnects. */
export function forgetToken(token: string) {
  for (const k of [...clients.keys()]) if (k === token || k.startsWith(`${token}|`)) clients.delete(k);
  checks.delete(token);
}

export interface ListBook {
  id: number;
  position: number;
  slug: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  seriesName: string | null;
  seriesPosition: number | null;
  coverUrl: string | null;
  releaseYear: number | null;
  audioSeconds: number | null;
}

export interface ListInfo {
  id: number;
  slug: string | null;
  name: string;
  description: string | null;
  booksCount: number;
  owner: string | null;
  coverUrls: string[];
}

interface BookLike {
  id: number;
  slug?: string | null;
  title?: string | null;
  subtitle?: string | null;
  releaseYear?: number | null;
  audioSeconds?: number | null;
  cachedImage?: CachedImage | null;
  cachedContributors?: CachedContributor[] | null;
  cachedFeaturedSeries?: CachedFeaturedSeries | null;
}

export function authorsOf(contributors: CachedContributor[] | null | undefined): string[] {
  const list = Array.isArray(contributors) ? contributors : [];
  const writers = list.filter((c) => !c.contribution || /author|writer/i.test(c.contribution));
  return [...new Set((writers.length ? writers : list).map((c) => c.author?.name).filter((n): n is string => !!n))];
}

export function toListBook(b: BookLike, position: number): ListBook {
  const fs = b.cachedFeaturedSeries && "series" in b.cachedFeaturedSeries ? b.cachedFeaturedSeries : null;
  return {
    id: b.id,
    position,
    slug: b.slug ?? null,
    title: b.title ?? "Untitled",
    subtitle: b.subtitle ?? null,
    authors: authorsOf(b.cachedContributors),
    seriesName: fs?.series?.name ?? null,
    seriesPosition: seriesNumber(fs?.position ?? fs?.details ?? null),
    coverUrl: b.cachedImage?.url ?? null,
    releaseYear: b.releaseYear ?? null,
    audioSeconds: b.audioSeconds ?? null,
  };
}

/** Every book on a list, in list order. `token` reads a private list as its owner (default: the server's key). */
export async function fetchList(listId: number, token?: string): Promise<{ info: ListInfo; books: ListBook[] }> {
  const hc = token ? hardcover(token) : hardcover();
  const books: ListBook[] = [];
  let info: ListInfo | null = null;
  const pageSize = 100;
  for (let offset = 0; ; offset += pageSize) {
    const list = await hc.lists.get(listId, { limit: pageSize, offset });
    if (!list) throw new Error(`Hardcover list ${listId} wasn't found, or your token can't see it.`);
    if (!info) {
      info = {
        id: list.id,
        slug: list.slug ?? null,
        name: list.name ?? `List ${listId}`,
        description: list.description ?? null,
        booksCount: list.booksCount ?? 0,
        owner: null,
        coverUrls: [],
      };
    }
    const rows = list.listBooks ?? [];
    for (const row of rows) {
      if (!row.book) continue;
      books.push(toListBook(row.book as BookLike, books.length));
    }
    if (rows.length < pageSize) break;
  }
  info!.coverUrls = books.slice(0, 6).map((b) => b.coverUrl).filter((u): u is string => !!u);
  return { info: info!, books };
}

/** Hardcover's reading-status shelves. These aren't lists in the API, so they're a separate source. */
export const SHELVES: Record<number, { name: string; slug: string; description: string }> = {
  1: { name: "Want to Read", slug: "want-to-read", description: "Books on your Want to Read shelf." },
  2: { name: "Currently Reading", slug: "currently-reading", description: "Books you're reading now." },
  3: { name: "Read", slug: "read", description: "Books you've finished." },
  4: { name: "Paused", slug: "paused", description: "Books you've paused." },
  5: { name: "Did Not Finish", slug: "did-not-finish", description: "Books you stopped reading." },
};

/** Someone's Hardcover status shelf, read with their own token. */
export async function fetchShelf(statusId: number, token?: string): Promise<{ info: ListInfo; books: ListBook[] }> {
  const shelf = SHELVES[statusId];
  if (!shelf) throw new Error(`Unknown Hardcover shelf ${statusId}`);
  // The server's own key has no shelves worth reading: shelves always need the person's own connection.
  if (!token) throw new Error("This shelf needs its reader's Hardcover connection. Connect Hardcover in My account.");
  const hc = hardcover(token);
  const books: ListBook[] = [];
  const pageSize = 100;
  for (let offset = 0; ; offset += pageSize) {
    const page = await hc.library.list({ status: statusId as 1, limit: pageSize, offset });
    for (const entry of page.items) {
      if (!entry.book) continue;
      books.push(toListBook(entry.book as BookLike, books.length));
    }
    if (page.items.length < page.limit) break;
  }
  const me = (await hc.me.get()) as { username?: string };
  return {
    info: {
      id: statusId,
      slug: shelf.slug,
      name: shelf.name,
      description: shelf.description,
      booksCount: books.length,
      owner: me.username ?? null,
      coverUrls: books.slice(0, 6).map((b) => b.coverUrl).filter((u): u is string => !!u),
    },
    books,
  };
}

export type SourceType = "hardcover_list" | "hardcover_status";

export function fetchSource(type: string, id: number, token?: string) {
  return type === "hardcover_status" ? fetchShelf(id, token) : fetchList(id, token);
}

/** Your status shelves with counts and a few covers, for the picker. */
/** "Robin's Want to Read": the default collection name for a shelf. */
export function shelfCollectionName(username: string | null | undefined, shelf: string) {
  if (!username) return shelf;
  const who = username.charAt(0).toUpperCase() + username.slice(1);
  return `${who}${/s$/i.test(who) ? "'" : "'s"} ${shelf}`;
}

export async function myShelves(token: string) {
  const hc = hardcover(token);
  const me = (await hc.me.get()) as { username?: string };
  const out = [];
  for (const id of [1, 2, 3, 5]) {
    const [count, first] = await Promise.all([hc.library.count({ status: id as 1 }), hc.library.list({ status: id as 1, limit: 4 })]);
    out.push({
      id,
      sourceType: "hardcover_status" as const,
      slug: SHELVES[id].slug,
      name: SHELVES[id].name,
      defaultCollectionName: shelfCollectionName(me.username, SHELVES[id].name),
      description: SHELVES[id].description,
      booksCount: count,
      owner: me.username ?? null,
      coverUrls: first.items.map((e) => (e.book as BookLike | null)?.cachedImage?.url).filter((u): u is string => !!u),
    });
  }
  return out;
}

/** The signed-in user's own lists and the lists they follow. */
export async function myLists(token: string): Promise<(ListInfo & { followed: boolean })[]> {
  const hc = hardcover(token);
  const query = `
    query MyLists($userId: Int!) {
      mine: lists(where: { user_id: { _eq: $userId } }, order_by: { updated_at: desc_nulls_last }, limit: 100) {
        id slug name description books_count
        list_books(order_by: { position: asc }, limit: 4) { book { cached_image } }
      }
      followed: followed_lists(where: { user_id: { _eq: $userId } }, order_by: { created_at: desc }, limit: 100) {
        list {
          id slug name description books_count
          list_books(order_by: { position: asc }, limit: 4) { book { cached_image } }
        }
      }
    }`;
  const userId = await hc.me.id();
  const me = (await hc.me.get()) as { username?: string };
  type Row = {
    id: number;
    slug: string | null;
    name: string;
    description: string | null;
    books_count: number;
    list_books?: { book?: { cached_image?: CachedImage | null } | null }[];
  };
  const data = await hc.graphql<{ mine: Row[]; followed: { list: Row | null }[] }>(query, { userId });
  const shape = (r: Row, followed: boolean) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    booksCount: r.books_count ?? 0,
    owner: followed ? null : (me.username ?? null),
    coverUrls: (r.list_books ?? []).map((lb) => lb.book?.cached_image?.url).filter((u): u is string => !!u),
    followed,
  });
  return [
    ...data.mine.map((r) => shape(r, false)),
    ...data.followed.map((f) => f.list).filter((l): l is Row => !!l).map((r) => shape(r, true)),
  ];
}

/** Accepts a list URL (hardcover.app/@user/lists/slug) or a numeric id. */
export async function resolveList(input: string): Promise<number> {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const m = trimmed.match(/@([^/\s]+)\/lists\/([^/?#\s]+)/);
  if (!m) throw new Error("Paste a Hardcover list link, like https://hardcover.app/@you/lists/my-list");
  const username = decodeURIComponent(m[1]);
  const slug = decodeURIComponent(m[2]);
  const hc = hardcover();

  // Hardcover only lets a key query lists by owner for its own account, so a
  // lookup by user and slug can't find anyone else's list. Search can: it
  // covers every public list and needs only read:catalog. Search by the
  // slug's words, then pick the hit with this owner and slug.
  const want = norm(slug);
  const isMatch = (l: { slug?: string | null; name?: string | null; user?: { username?: string } | null }) =>
    (l.user?.username ?? "").toLowerCase() === username.toLowerCase() && (norm(l.slug ?? "") === want || norm(l.name ?? "") === want);
  for (const q of [slug.replace(/-/g, " "), `${slug.replace(/-/g, " ")} ${username}`]) {
    const res = await hc.search.lists(q, { perPage: 25 });
    const hit = res.hits.find(isMatch);
    if (hit) return hit.id;
  }

  // The server account's own lists don't always show up in search.
  const own = await hc.graphql<{ lists: { id: number }[] }>(
    `query FindList($username: citext!, $slug: String!) {
       lists(where: { user: { username: { _eq: $username } }, slug: { _eq: $slug } }, limit: 1) { id }
     }`,
    { username, slug },
  ).catch(() => null);
  const id = own?.lists[0]?.id;
  if (id) return id;
  throw new Error(`Couldn't find @${username}/lists/${slug} on Hardcover. Check that the list is public, or search for it by name above.`);
}

function norm(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Which Hardcover books these ASINs and ISBNs belong to: edition ASINs and
 * ISBNs, plus Audible/Amazon ID mappings. Returns [identifier, bookId, via].
 */
export async function lookupIdentifiers(
  asins: string[],
  isbns: string[],
  onProgress?: (done: number, total: number) => void,
): Promise<[string, number, string][]> {
  const hc = hardcover();
  const out: [string, number, string][] = [];
  const chunk = 150;
  const total = Math.max(asins.length, isbns.length);
  for (let i = 0; i < total; i += chunk) {
    onProgress?.(i, total);
    const a = asins.slice(i, i + chunk);
    const n = isbns.slice(i, i + chunk);
    // Each ISBN in both forms (ISBN-10 and ISBN-13), credited to the one asked about.
    const asked = new Map<string, string[]>();
    for (const code of n) for (const form of new Set([code, ...isbnForms(code)])) asked.set(form, [...(asked.get(form) ?? []), code]);
    const data = await hc.graphql<{
      byAsin: { asin: string | null; book_id: number }[];
      byIsbn: { isbn_10: string | null; isbn_13: string | null; book_id: number }[];
      audible: { external_id: string; book: { id: number } | null }[];
      amazon: { external_id: string; book: { id: number } | null }[];
    }>(
      `query Identify($asins: [String!]!, $isbns: [String!]!) {
         byAsin: editions(where: { asin: { _in: $asins } }) { asin book_id }
         byIsbn: editions(where: { _or: [{ isbn_13: { _in: $isbns } }, { isbn_10: { _in: $isbns } }] }) { isbn_10 isbn_13 book_id }
         audible: book_mappings(where: { platform_id: { _eq: 32 }, external_id: { _in: $asins } }) { external_id book { id } }
         amazon: book_mappings(where: { platform_id: { _in: [19, 22, 24, 26] }, external_id: { _in: $asins } }) { external_id book { id } }
       }`,
      { asins: a, isbns: [...asked.keys()] },
    );
    for (const e of data.byAsin) if (e.asin) out.push([`asin:${e.asin.toUpperCase()}`, e.book_id, "asin"]);
    for (const e of data.byIsbn) {
      const codes = new Set([e.isbn_13, e.isbn_10].flatMap((c) => asked.get(c ?? "") ?? []));
      for (const code of codes) out.push([`isbn:${code}`, e.book_id, "isbn"]);
    }
    for (const m of data.audible) if (m.book) out.push([`asin:${m.external_id.toUpperCase()}`, m.book.id, "audible"]);
    for (const m of data.amazon) if (m.book) out.push([`asin:${m.external_id.toUpperCase()}`, m.book.id, "amazon"]);
  }
  return out;
}

export async function searchBooks(q: string, perPage = 24) {
  const res = await hardcover().search.books(q, { perPage });
  return res.hits.map((h) => ({
    id: Number(h.id),
    slug: h.slug ?? null,
    title: h.title ?? "Untitled",
    subtitle: h.subtitle ?? null,
    authors: h.authorNames ?? [],
    coverUrl: h.image?.url ?? null,
    releaseYear: h.releaseYear ?? null,
    seriesName: h.seriesNames?.[0] ?? null,
    seriesPosition: h.featuredSeriesPosition ?? null,
    hasAudiobook: h.hasAudiobook ?? null,
    rating: h.rating ?? null,
    ratingsCount: h.ratingsCount ?? null,
  }));
}

export async function testHardcover(token: string) {
  const me = await hardcover(token).me.get();
  return { username: (me as { username?: string }).username ?? "unknown" };
}

/**
 * Checks the server's own key against what it's used for: catalog data and
 * search, public lists and prompts. It doesn't need to see its own profile,
 * so the username is shown only when the key allows it.
 */
export async function testServerKey(token: string): Promise<{ username: string | null; missing: string[] }> {
  const hc = hardcover(token);
  const missing = new Set<string>();
  const probe = async (fn: () => Promise<unknown>, scopes: string[]) => {
    try {
      await fn();
    } catch (err) {
      const m = missingScopes(err, scopes);
      if (!m) throw err;
      for (const x of m) missing.add(x);
    }
  };
  try {
    await probe(() => hc.books.getMany([1]), ["read:catalog"]);
  } catch (err) {
    throw new Error(
      `Hardcover refused this key outright: "${(err as Error).message}". It isn't a missing permission. Check that the whole key was pasted, that it's an API key from hardcover.app/account/api (not the developer app's client ID or secret), and that it was made while signed in to the account it belongs to.`,
    );
  }
  await probe(() => hc.search.books("dune", { perPage: 1 }), ["read:catalog"]);
  await probe(() => hc.prompts.list({ featured: true, limit: 1 }), ["read:prompts"]);
  await probe(() => hc.activities.forBook(1, { limit: 1 }), ["read:social"]);
  // Only a permission error counts here; anything else about this query isn't the key's fault.
  await probe(() => hc.graphql("query ServerKeyLists { lists(limit: 1) { id } }").catch((err) => {
    if (missingScopes(err, ["read:lists"])) throw err;
  }), ["read:lists"]);
  let username: string | null = null;
  try {
    username = ((await hc.me.get()) as { username?: string }).username ?? null;
  } catch {
    /* fine: the server key doesn't need read:me */
  }
  return { username, missing: [...missing] };
}

/**
 * The Hardcover permissions (scopes) a reader's key needs: their shelves and
 * Want to Read, reading progress, Top picks (vibes) and book details.
 */
export const READER_SCOPES = ["read:me:content", "read:library", "write:library", "read:vibes", "read:catalog", "read:lists"] as const;

/** The scopes a Hardcover error says are missing, or null when it isn't a missing-permission error. */
export function missingScopes(err: unknown, fallback: string[]): string[] | null {
  const e = err as { missingScopes?: string[]; message?: string; name?: string } | null;
  if (e?.missingScopes) return e.missingScopes.length ? e.missingScopes : fallback;
  const m = e?.message?.match(/missing scopes?:?\s*([\w:,\s]+)/i);
  if (m) return m[1].split(/[\s,]+/).filter((x) => x.includes(":"));
  if (/insufficient_scope/i.test(e?.message ?? "")) return fallback;
  return null;
}

/**
 * Checks a reader's key: who it belongs to, and which permissions Shelfhelp
 * needs that it doesn't have. Only reads are tried (write:library can't be
 * checked without changing something), so that one is listed as needed.
 */
export async function checkHardcoverToken(token: string): Promise<{ username: string; missing: string[] }> {
  const hc = hardcover(token);
  const { username } = await testHardcover(token);
  const missing = new Set<string>();
  const probe = async (fn: () => Promise<unknown>, scopes: string[]) => {
    try {
      await fn();
    } catch (err) {
      const m = missingScopes(err, scopes);
      if (!m) throw err;
      for (const s of m) missing.add(s);
    }
  };
  await probe(() => hc.library.count({ status: 1 }), ["read:library"]);
  await probe(() => hc.vibes.mine({ limit: 1 }), ["read:vibes"]);
  await probe(() => hc.books.getMany([1]), ["read:catalog"]);
  return { username, missing: [...missing] };
}

const checks = new Map<string, { at: number; problem: string | null; username: string | null }>();

/** What's wrong with a reader's key, if anything, checked at most once an hour. */
export async function hardcoverProblem(token: string): Promise<string | null> {
  return (await hardcoverStatus(token)).problem;
}

/** Whether a reader's Hardcover connection works, and as whom. Checked at most once an hour. */
export async function hardcoverStatus(token: string, fresh = false): Promise<{ problem: string | null; username: string | null; checkedAt: number }> {
  const hit = checks.get(token);
  if (!fresh && hit && Date.now() - hit.at < 3600_000) return { problem: hit.problem, username: hit.username, checkedAt: hit.at };
  let problem: string | null = null;
  let username: string | null = null;
  try {
    const c = await checkHardcoverToken(token);
    username = c.username;
    if (c.missing.length) problem = scopeHelp(c.missing, oauthUserId(token) != null);
  } catch (err) {
    problem = oauthUserId(token) != null
      ? `Hardcover didn't accept your sign-in: ${(err as Error).message}. Connect Hardcover again in My account.`
      : `Hardcover didn't accept your key: ${(err as Error).message}`;
  }
  const at = Date.now();
  checks.set(token, { at, problem, username });
  return { problem, username, checkedAt: at };
}

/** One line telling someone how to fix a key that's missing permissions. */
export function scopeHelp(missing: string[], signedIn = false) {
  if (signedIn) {
    return `Your Hardcover sign-in is missing ${missing.length === 1 ? "this permission" : "these permissions"}: ${missing.join(", ")}. Connect Hardcover again in My account and allow everything Shelfhelp asks for.`;
  }
  return `Your Hardcover key is missing ${missing.length === 1 ? "this permission" : "these permissions"}: ${missing.join(", ")}. Make a new key at hardcover.app (Account, API Access) with ${READER_SCOPES.join(", ")}, then paste it here.`;
}

/** One edition of a book, for picking the exact version to request. */
export interface HcEdition {
  id: number;
  format: "audiobook" | "ebook" | "print";
  title: string | null;
  narrators: string[];
  publisher: string | null;
  language: string | null;
  releaseDate: string | null;
  audioSeconds: number | null;
  pages: number | null;
  asin: string | null;
  isbn13: string | null;
  isbn10: string | null;
  editionFormat: string | null;
  coverUrl: string | null;
  readers: number;
}

type EditionRow = {
  id: number;
  title?: string | null;
  asin?: string | null;
  isbn_13?: string | null;
  isbn_10?: string | null;
  audio_seconds?: number | null;
  pages?: number | null;
  release_date?: string | null;
  edition_format?: string | null;
  reading_format_id?: number | null;
  users_count?: number | null;
  publisher?: { name?: string | null } | null;
  language?: { language?: string | null } | null;
  image?: { url?: string | null } | null;
  contributions?: { contribution?: string | null; author?: { name?: string | null } | null }[] | null;
};

function toEdition(e: EditionRow): HcEdition {
  const fmt = (e.edition_format ?? "").toLowerCase();
  const format: HcEdition["format"] =
    e.reading_format_id === 2 || e.audio_seconds || /audio/.test(fmt)
      ? "audiobook"
      : e.reading_format_id === 4 || /kindle|e-?book|epub|digital/.test(fmt)
        ? "ebook"
        : "print";
  return {
    id: e.id,
    format,
    title: e.title ?? null,
    narrators: [
      ...new Set(
        (e.contributions ?? [])
          .filter((c) => /narrat|read by|reader/i.test(c.contribution ?? ""))
          .map((c) => c.author?.name)
          .filter((n): n is string => !!n),
      ),
    ],
    publisher: e.publisher?.name ?? null,
    language: e.language?.language ?? null,
    releaseDate: e.release_date ?? null,
    audioSeconds: e.audio_seconds ?? null,
    pages: e.pages ?? null,
    asin: e.asin ?? null,
    isbn13: e.isbn_13 ?? null,
    isbn10: e.isbn_10 ?? null,
    editionFormat: e.edition_format ?? null,
    coverUrl: e.image?.url ?? null,
    readers: e.users_count ?? 0,
  };
}

const editionCache = new Map<number, { at: number; editions: HcEdition[] }>();

/** Every edition of a book on Hardcover, most read first. Cached for an hour. */
export async function bookEditions(bookId: number): Promise<HcEdition[]> {
  const hit = editionCache.get(bookId);
  if (hit && Date.now() - hit.at < 3600_000) return hit.editions;
  const full = `query BookEditions($bookId: Int!) {
    editions(where: { book_id: { _eq: $bookId } }, order_by: { users_count: desc_nulls_last }, limit: 100) {
      id title asin isbn_13 isbn_10 audio_seconds pages release_date edition_format reading_format_id users_count
      publisher { name } language { language } image { url }
      contributions { contribution author { name } }
    }
  }`;
  // If Hardcover ever renames one of the extra fields, fall back to the basics.
  const basic = `query BookEditionsBasic($bookId: Int!) {
    editions(where: { book_id: { _eq: $bookId } }, order_by: { users_count: desc_nulls_last }, limit: 100) {
      id title asin isbn_13 isbn_10 audio_seconds pages release_date edition_format reading_format_id users_count
    }
  }`;
  const hc = hardcover();
  const data = await hc
    .graphql<{ editions: EditionRow[] }>(full, { bookId })
    .catch(() => hc.graphql<{ editions: EditionRow[] }>(basic, { bookId }));
  const editions = (data.editions ?? []).map(toEdition);
  editionCache.set(bookId, { at: Date.now(), editions });
  return editions;
}

/** Hardcover's Audible and Amazon (Kindle and store) platforms in book_mappings. */
const ASIN_PLATFORMS = [32, 19, 22, 24, 26];

export interface AsinMapping {
  asin: string;
  editionId: number | null;
}

const mappingCache = new Map<number, { at: number; mappings: AsinMapping[] }>();

/**
 * A book's ASINs that Hardcover keeps as mappings (Audible, Amazon) rather than
 * in an edition's ASIN field. A mapping can point at one edition. Cached for an hour.
 */
export async function asinMappings(bookId: number): Promise<AsinMapping[]> {
  const hit = mappingCache.get(bookId);
  if (hit && Date.now() - hit.at < 3600_000) return hit.mappings;
  const data = await hardcover()
    .graphql<{ book_mappings: { external_id: string | null; edition_id: number | null }[] }>(
      `query AsinMappings($bookId: Int!, $platforms: [Int!]!) {
        book_mappings(where: { book_id: { _eq: $bookId }, platform_id: { _in: $platforms } }) { external_id edition_id }
      }`,
      { bookId, platforms: ASIN_PLATFORMS },
    )
    .catch(() => ({ book_mappings: [] }));
  const mappings = (data.book_mappings ?? [])
    .filter((m) => m.external_id)
    .map((m) => ({ asin: m.external_id!.trim().toUpperCase(), editionId: m.edition_id ?? null }));
  mappingCache.set(bookId, { at: Date.now(), mappings });
  return mappings;
}

/**
 * Editions and ASIN mappings of several books in one request (for covers in the
 * Library list): only what choosing an edition needs, most read first.
 */
export async function editionsOfBooks(bookIds: number[]): Promise<Map<number, { editions: HcEdition[]; mappings: AsinMapping[] }>> {
  const data = await hardcover().graphql<{
    books: { id: number; editions: EditionRow[] }[];
    book_mappings: { book_id: number; external_id: string | null; edition_id: number | null }[];
  }>(
    `query EditionsOfBooks($ids: [Int!]!, $platforms: [Int!]!) {
      books(where: { id: { _in: $ids } }) {
        id
        editions(order_by: { users_count: desc_nulls_last }, limit: 100) {
          id asin isbn_13 isbn_10 audio_seconds edition_format reading_format_id users_count language { language } image { url }
        }
      }
      book_mappings(where: { book_id: { _in: $ids }, platform_id: { _in: $platforms } }) { book_id external_id edition_id }
    }`,
    { ids: bookIds, platforms: ASIN_PLATFORMS },
  );
  return new Map(
    data.books.map((b) => [
      b.id,
      {
        editions: b.editions.map(toEdition),
        mappings: data.book_mappings
          .filter((m) => m.book_id === b.id && m.external_id)
          .map((m) => ({ asin: m.external_id!.trim().toUpperCase(), editionId: m.edition_id ?? null })),
      },
    ]),
  );
}

/** An edition's ASINs: its own ASIN field plus any Audible or Amazon mapping pointing at it. */
export function editionAsins(e: HcEdition, mappings: AsinMapping[]): string[] {
  const own = e.asin ? [e.asin.trim().toUpperCase()] : [];
  return [...new Set([...own, ...mappings.filter((m) => m.editionId === e.id).map((m) => m.asin)])];
}

/** A short name for an edition, like "Audible Audio · Ada Reader · Audible Studios · 2021 · ASIN B0...". Says the language when it isn't English. */
export function editionName(e: HcEdition, asins: string[] = e.asin ? [e.asin] : []): string {
  const format = e.editionFormat?.trim() || { audiobook: "Audiobook", ebook: "Ebook", print: "Print" }[e.format];
  return [
    format,
    e.narrators.length ? `read by ${e.narrators.join(", ")}` : null,
    e.publisher,
    e.releaseDate?.slice(0, 4),
    languageRank(e.language) === 2 ? e.language : null,
    asins.length ? `ASIN ${asins.join(", ")}` : e.isbn13 || e.isbn10 ? `ISBN ${e.isbn13 ?? e.isbn10}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

type TagRef = { slug: string; name: string };
type BookAbout = { description: string | null; genres: TagRef[]; moods: TagRef[] };
const descriptions = new Map<number, { at: number; about: BookAbout }>();

/** The book's top tags in one category of Hardcover's cached_tags ("Genre", "Mood"), most-tagged first. */
function topTags(cached: unknown, category: string, limit = 6): TagRef[] {
  let v = cached;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  const list = (v as Record<string, unknown> | null)?.[category];
  if (!Array.isArray(list)) return [];
  const out: TagRef[] = [];
  for (const t of list) {
    const name = (typeof t === "string" ? t : (t as { tag?: string })?.tag)?.trim();
    // Skip stray quoted or bracketed tags.
    if (!name || /^[\["']|["'\]]$/.test(name)) continue;
    const slug = (typeof t === "object" && (t as { tagSlug?: string }).tagSlug) || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!out.some((x) => x.slug === slug)) out.push({ slug, name });
    if (out.length >= limit) break;
  }
  return out;
}

/** A book's description, genres and moods from Hardcover. Cached for a day. */
export async function bookDescription(bookId: number): Promise<BookAbout> {
  const hit = descriptions.get(bookId);
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.about;
  const book = (await hardcover().books.get(bookId)) as { description?: string | null; cachedTags?: unknown } | null;
  const about = {
    description: book?.description?.trim() || null,
    genres: topTags(book?.cachedTags, "Genre"),
    moods: topTags(book?.cachedTags, "Mood"),
  };
  descriptions.set(bookId, { at: Date.now(), about });
  return about;
}

const SHELF_NAMES: Record<number, string> = { 1: "Want to Read", 2: "Currently Reading", 3: "Read", 4: "Paused", 5: "Did Not Finish" };

/**
 * Adds a book to someone's Want to Read shelf on Hardcover, with their own
 * token. A book already on one of their shelves is left where it is.
 */
export async function addToWantToRead(userId: number, bookId: number) {
  const { readerById } = await import("./users.js");
  const { db } = await import("./db.js");
  const token = readerById(userId)?.hardcoverToken;
  if (!token) throw new Error("Connect Hardcover in My account first.");
  const hc = hardcover(token);
  const existing = (await hc.library.forBook(bookId)) as { id: number; statusId?: number | null } | null;
  let entryId: number;
  let status = 1;
  let added = false;
  if (existing) {
    entryId = existing.id;
    status = existing.statusId ?? 1;
  } else {
    const entry = (await hc.library.add(bookId)) as { id: number };
    entryId = entry.id;
    added = true;
  }
  // Keep Shelfhelp's copy of the shelves current so the book shows its shelf right away.
  db.prepare(
    `INSERT INTO hc_library (user_id, book_id, entry_id, status, progress, refreshed_at) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT(user_id, book_id) DO UPDATE SET entry_id = excluded.entry_id, status = excluded.status, refreshed_at = excluded.refreshed_at`,
  ).run(userId, bookId, entryId, status, new Date().toISOString());
  return { added, status, statusName: SHELF_NAMES[status] ?? "On a shelf" };
}
