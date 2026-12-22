export type BookStatus = "matched" | "review" | "missing" | "ignored";

export interface Counts {
  matched: number;
  review: number;
  missing: number;
  ignored: number;
  total: number;
}

export type SourceType = "hardcover_list" | "hardcover_status" | "requests" | "hardcover_tag";

export interface List {
  id: number;
  sourceType: SourceType;
  hcListId: number;
  hcSlug: string | null;
  hcOwner: string | null;
  hcUrl: string | null;
  name: string;
  description: string | null;
  absLibraryId: string;
  absCollectionId: string | null;
  collectionName: string;
  removeMissing: boolean;
  keepOrder: boolean;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  syncing: boolean;
  counts: Counts;
  covers: string[];
}

export interface AbsItem {
  id: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  narrators: string[];
  series: { name: string; sequence: number | null }[];
  asin: string | null;
  isbn: string | null;
  duration: number | null;
  publishedYear: number | null;
  coverUrl: string;
}

export interface Candidate {
  absItemId: string;
  score: number;
  titleSim: number;
  authorSim: number | null;
  idVia: string[];
  notes: string[];
  item: AbsItem | null;
}

export interface Book {
  listId: number;
  hcBookId: number;
  position: number;
  slug: string | null;
  hcUrl: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  seriesName: string | null;
  seriesPosition: number | null;
  coverUrl: string | null;
  releaseYear: number | null;
  status: BookStatus;
  matchSource: "auto" | "manual" | null;
  absItemId: string | null;
  absItem: AbsItem | null;
  score: number | null;
  reasons: string[];
  candidates: Candidate[];
  libraryId?: string;
  lists?: { id: number; name: string }[];
}

export interface ListDetail extends List {
  books: Book[];
}

export interface HcList {
  id: number;
  slug: string | null;
  name: string;
  description: string | null;
  booksCount: number;
  owner: string | null;
  coverUrls: string[];
  followed?: boolean;
  sourceType?: SourceType;
  defaultCollectionName?: string;
}

export interface Library {
  id: string;
  name: string;
  mediaType: string;
}

export interface Settings {
  hardcoverToken: string;
  hardcoverClientId: string;
  hardcoverClientSecret: string;
  /** Read only: the redirect link to register on the Hardcover app. */
  hardcoverRedirectUri?: string;
  hardcoverSignInScopes?: string[];
  autoWantToRead: boolean;
  absUrl: string;
  absToken: string;
  absPublicUrl: string;
  syncIntervalMinutes: number;
  matchStrictness: "strict" | "balanced" | "loose";
  readingEnabled: boolean;
  readingAutoSend: boolean;
  readingMinProgress: number;
  readingMarkOwned: boolean;
  absLibraries: string[];
  authMode: AuthMode;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcInternalUrl: string;
  oidcAdminGroup: string;
  oidcLabel: string;
  cfTeamDomain: string;
  cfAudience: string;
  chaptarrUrl: string;
  chaptarrApiKey: string;
  requestsEnabled: boolean;
  requestFormat: RequestFormat;
  requestSearchNow: boolean;
  chaptarrTagRequests: boolean;
  chaptarrTagFormat: string;
  chaptarrAudiobookRoot: string;
  chaptarrEbookRoot: string;
  chaptarrAudiobookQuality: number;
  chaptarrEbookQuality: number;
  chaptarrAudiobookMetadata: number;
  chaptarrEbookMetadata: number;
  lockedByEnv: string[];
}

export type Format = "audiobook" | "ebook";
export type RequestFormat = Format | "both";
export type RequestStatus = "pending" | "requested" | "downloading" | "downloaded" | "available" | "failed";
export type RequestMap = Partial<Record<Format, { id: number; status: RequestStatus }>>;

export interface BookRequest {
  id: number;
  hcBookId: number;
  format: Format;
  title: string;
  authors: string[];
  slug: string | null;
  hcUrl: string | null;
  coverUrl: string | null;
  releaseYear: number | null;
  requestedBy: string[];
  status: RequestStatus;
  message: string | null;
  chaptarrBookId: number | null;
  absItemId: string | null;
  progress: number | null;
  requestedAt: string;
  updatedAt: string;
  checkedAt: string | null;
  /** The exact Hardcover edition asked for, if any. */
  editionId?: number | null;
  edition?: string | null;
  /** Saved while Chaptarr couldn't be reached; sent when it's back. */
  waitingForConnection?: boolean;
}

/** One edition of a book on Hardcover. */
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
  label: string;
}

export interface RequestOutcome {
  format: Format;
  status: RequestStatus;
  message: string;
  request: BookRequest;
}

export interface ChaptarrChoice {
  rootFolderPath: string | null;
  qualityProfileId: number | null;
  metadataProfileId: number | null;
  problem: string | null;
}

export interface ChaptarrOptions {
  rootFolders: { id: number; name: string | null; path: string; folderType: number; defaultAudiobook: boolean; defaultEbook: boolean; freeSpace: number | null }[];
  qualityProfiles: { id: number; name: string; profileType: string | number | null }[];
  metadataProfiles: { id: number; name: string; profileType: string | number | null }[];
  using: Record<Format, ChaptarrChoice>;
}

export type AuthMode = "none" | "oidc" | "cloudflare";

export interface UserView {
  id: number;
  name: string;
  username: string | null;
  email: string | null;
  role: "admin" | "user";
  isOwner: boolean;
  absUserId: string | null;
  hasHardcover: boolean;
  ownHardcoverToken: boolean;
  /** "signin": signed in with Hardcover; "key": a pasted key. */
  hardcoverVia?: "signin" | "key" | null;
  readingEnabled: boolean;
  lastLoginAt: string | null;
  via?: "open" | "password" | "oidc" | "cloudflare" | "recovery";
}

export interface Status {
  version: string;
  authMode: AuthMode;
  authRequired: boolean;
  passwordLogin: boolean;
  /** LOG_RECOVERY_LINK is on: "Can't sign in?" can put a one-time link in the container log. */
  recoveryLink?: boolean;
  oidcLabel: string;
  signedIn: boolean;
  signinProblem: string | null;
  user: UserView | null;
  configured: { hardcover: boolean; abs: boolean; chaptarr: boolean };
  /** "Sign in with Hardcover" is set up (the app's client ID is in Settings). */
  hardcoverSignIn?: boolean;
  requestsEnabled: boolean;
  requestFormat: RequestFormat;
  /** The Audiobookshelf address for links (Settings, Audiobookshelf, Address for links). */
  absWebUrl?: string | null;
}

let absWeb: string | null = null;
/** Remembers where Audiobookshelf opens in a browser, from /api/status. */
export function setAbsWeb(url: string | null | undefined) {
  absWeb = url || null;
}
/** A link that opens this book in Audiobookshelf (its /library/<library>/item/<book> page), or null when it isn't set up. */
export function absItemUrl(itemId: string, libraryId?: string | null): string | null {
  if (!absWeb) return null;
  const lib = libraryId ? `/library/${encodeURIComponent(libraryId)}` : "";
  return `${absWeb}${lib}/item/${encodeURIComponent(itemId)}`;
}

export const isAdmin = (s: Status) => s.user?.role === "admin";

export interface SearchHit {
  id: number;
  slug: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  coverUrl: string | null;
  releaseYear: number | null;
  seriesName: string | null;
  seriesPosition: number | null;
  hasAudiobook: boolean | null;
  absItemId: string | null;
  mine?: { status: number; statusName: string; progress: number | null } | null;
  requests?: RequestMap;
  rating?: number | null;
  ratingsCount?: number | null;
}

export interface Activity {
  id: number;
  ts: string;
  level: "info" | "warn" | "error";
  listId: number | null;
  listName: string | null;
  message: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) {
    if (res.status === 401 && data?.error === "Sign in required") window.dispatchEvent(new Event("shelfhelp:signedout"));
    throw new ApiError(data?.error ?? `Request failed (${res.status})`, res.status);
  }
  return data as T;
}

export function timeAgo(iso: string | null): string {
  if (!iso) return "never";
  const t = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`).getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

export function duration(seconds: number | null): string | null {
  if (!seconds) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h ? `${h} hr ${m} min` : `${m} min`;
}

export type ReadingMatch = "matched" | "review" | "missing" | "ignored";
export type ReadingSync = "synced" | "pending" | "skipped" | "error" | "none" | "held";

export interface HcBookRef {
  id: number;
  slug: string | null;
  title: string;
  authors: string[];
  coverUrl: string | null;
  seriesName: string | null;
  seriesPosition: number | null;
  releaseYear: number | null;
  /** The edition it stands for here, when known: the Hardcover link opens it. */
  editionId?: number | null;
}

export interface MyShelf {
  status: number;
  statusName: string;
  progress: number | null;
}

export interface HcCandidate extends HcBookRef {
  mine?: MyShelf | null;
  score: number;
  titleSim: number;
  authorSim: number | null;
  idVia: string[];
  notes: string[];
}

export interface ReadingBook {
  absItemId: string;
  libraryId: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  narrators: string[];
  series: { name: string; sequence: number | null }[];
  asin: string | null;
  isbn: string | null;
  coverUrl: string;
  progress: number;
  isFinished: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  lastUpdate: number | null;
  duration: number | null;
  matchStatus: ReadingMatch;
  matchSource: "auto" | "manual" | "collection" | "library" | null;
  /** False until Shelfhelp has looked for this book on Hardcover. */
  checked: boolean;
  hcBookId: number | null;
  hcBook: HcBookRef | null;
  score: number | null;
  reasons: string[];
  candidates: HcCandidate[];
  mine: MyShelf | null;
  heldReason: "threshold" | "shelves" | null;
  hcStatus: number | null;
  hcStatusName: string | null;
  hcProgress: number | null;
  /** Dates on the Hardcover read that matches this listen (YYYY-MM-DD), as last seen. */
  hcStartedAt: string | null;
  hcFinishedAt: string | null;
  syncStatus: ReadingSync;
  syncAction: string | null;
  syncedAt: string | null;
}

export interface ReadingData {
  enabled: boolean;
  autoSend: boolean;
  minProgress: number;
  fillDates: boolean;
  running: boolean;
  counts: Record<
    "total" | "listening" | "finished" | "matched" | "review" | "missing" | "unchecked" | "ignored" | "synced" | "pending" | "skipped" | "errors" | "held",
    number
  >;
  books: ReadingBook[];
}

/** A YYYY-MM-DD day as a short date, like shortDate. */
export function shortDay(day: string | null): string | null {
  return day ? shortDate(new Date(`${day.slice(0, 10)}T12:00:00`).getTime()) : null;
}

export function shortDate(ms: number | null): string | null {
  if (!ms) return null;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Joins reasons into readable sentences: "Title and author match. Same series position (#1)." */
export function sentences(parts: string[]): string {
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).replace(/\.$/, "")).join(". ") + (parts.length ? "." : "");
}

export interface HistoryEntry {
  id: number;
  ts: string;
  absItemId: string;
  hcBookId: number;
  title: string;
  description: string;
  kind: string;
  undoneAt: string | null;
  undoNote: string | null;
  coverUrl: string;
}

export interface Job {
  id: string;
  label: string;
  phase: string;
  current: number;
  total: number;
  startedAt: number;
}

export interface LastRun {
  id: string;
  label: string;
  ok: boolean;
  message: string;
  finishedAt: number;
  seconds: number;
}

export interface JobsData {
  running: Job[];
  last: Record<string, LastRun>;
}

export interface DiscoverRowInfo {
  key: string;
  kind: "builtin" | "list" | "genre" | "mood";
  id?: string;
  tag?: string;
  /** A genre or mood's name. */
  name?: string;
  listId?: number;
  owner?: string | null;
  slug?: string | null;
  /** The row's default order, set in Customize. */
  order?: "list" | "list-reverse" | "newest" | "oldest" | "random";
  title: string;
  subtitle: string;
}

export interface DiscoverConfig {
  rows: DiscoverRowInfo[];
  /** Every row, including personal ones hidden until you connect Hardcover (for Customize). */
  allRows?: DiscoverRowInfo[];
  /** Personal rows are hidden because you haven't connected Hardcover. */
  needsHardcover?: boolean;
  /** Your Hardcover key is connected but can't do everything (missing permissions, expired). */
  hardcoverProblem?: string | null;
  custom: boolean;
  defaults: DiscoverRowInfo[];
  builtins: DiscoverRowInfo[];
  genres: DiscoverRowInfo[];
  moods: DiscoverRowInfo[];
  /** Which Browse sections show at the bottom of Discover. */
  show?: BrowseShow;
}

export interface BrowseShow {
  genre: boolean;
  mood: boolean;
}


export type TagKind = "genre" | "mood";

/** A genre or mood on Hardcover. */
export interface HcTag {
  slug: string;
  name: string;
  count: number;
}

/** The page of a genre or mood's top books. The name rides along so any Hardcover tag works. */
export const tagLink = (kind: TagKind, t: { slug: string; name: string }) => `/discover/${kind}-${t.slug}?name=${encodeURIComponent(t.name)}`;

/** A Discover row for a genre or mood, as Customize adds it. */
export const tagRowInfo = (kind: TagKind, t: { slug: string; name: string }): DiscoverRowInfo => ({
  key: `${kind}-${t.slug}`,
  kind,
  tag: t.slug,
  name: t.name,
  title: kind === "genre" ? `Top ${t.name}` : `${t.name} reads`,
  subtitle: kind === "genre" ? `The top ${t.name} books on Hardcover` : `The top books readers call ${t.name.toLowerCase()}`,
});

export interface DiscoverBook extends SearchHit {
  addedAt?: number;
}

export type OwnedFormat = "audiobook" | "ebook" | "comic";

export interface LibraryItemView {
  id: string;
  libraryId?: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  narrators: string[];
  series: { name: string; sequence: number | null }[];
  duration: number | null;
  coverUrl: string;
  asin?: string | null;
  isbn?: string | null;
  publishedYear?: number | null;
  numAudio?: number | null;
  /** What this item holds; one item can have both audio and an ebook file. */
  formats?: OwnedFormat[];
}

export interface Similar {
  confirmed: { via: string; item: LibraryItemView }[];
  similar: { absItemId: string; score: number; titleSim: number; authorSim: number | null; notes: string[]; item: LibraryItemView }[];
  linkedCount: LinkCounts;
}

export interface LinkCounts {
  matched: number;
  review: number;
  missing: number;
  ignored: number;
  unchecked: number;
}

export type LinkStatus = "matched" | "review" | "missing" | "ignored" | "unchecked";

export interface LinkRow {
  absItemId: string;
  item: LibraryItemView;
  status: LinkStatus;
  source: string | null;
  hcBook: HcBookRef | null;
  mine: MyShelf | null;
  score: number | null;
  reasons: string[];
  candidates: (HcBookRef & { mine?: MyShelf | null; score: number; titleSim: number; authorSim: number | null; idVia: string[]; notes: string[] })[];
}

export interface LinkPage {
  total: number;
  counts: LinkCounts;
  /** Books per Audiobookshelf library id. */
  libraries?: Record<string, number>;
  rows: LinkRow[];
}

export interface ReadingUser {
  id: number;
  name: string;
  absUser: string | null;
  hardcoverUser: string | null;
  hasHardcover: boolean;
  image: string | null;
  role: "admin" | "user";
  you: boolean;
  lastRun: { ok: boolean; message: string; finishedAt: number } | null;
  enabled: boolean;
  autoSend: boolean;
  minProgress: number;
  running: boolean;
  counts: Record<
    "synced" | "waiting" | "review" | "notfound" | "skipped" | "under" | "dnf" | "errors" | "issues" | "total" | "listening" | "finished",
    number
  >;
  nowListening: { title: string; progress: number; coverUrl: string } | null;
  covers: string[];
}

export interface Issue {
  id: number;
  hcBookId: number;
  absItemId: string | null;
  title: string;
  authors: string[];
  slug: string | null;
  hcUrl: string | null;
  coverUrl: string | null;
  kind: string;
  kindLabel: string;
  status: "open" | "resolved";
  createdBy: string;
  createdById: number;
  createdAt: string;
  updatedAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  comments: number;
  lastCommentAt: string | null;
  summary: string;
  /** Who asked for the book, on "Request failed" issues. */
  requestedBy: string[];
}

export interface IssueDetail extends Issue {
  /** Failed requests that Retry sends again, on "Request failed" issues. */
  failedRequests?: number[];
  thread: { id: number; userId: number; author: string; admin: boolean; body: string; event: string | null; createdAt: string }[];
}

/** SQLite times are UTC without a zone; make them parse as UTC. */
export const utc = (t: string) => (/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(" ", "T")}Z`);

/** Starts "Sign in with Hardcover"; Hardcover sends you back to `back`. */
export const hardcoverSignInUrl = (back = "/account") => `/api/hardcover/oauth/start?back=${encodeURIComponent(back)}`;
