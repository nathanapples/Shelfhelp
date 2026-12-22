import type React from "react";
import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  ArrowPathIcon,
  ArrowRightOnRectangleIcon,
  Bars3Icon,
  BookOpenIcon,
  BuildingLibraryIcon,
  CogIcon,
  ExclamationTriangleIcon,
  SparklesIcon,
  InboxArrowDownIcon,
  MagnifyingGlassIcon,
  RectangleStackIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { api, isAdmin, timeAgo, type Status } from "../lib/api";
import { jobStarted, useApi, useBackToClose, useJobs } from "../lib/hooks";
import { Spinner } from "./ui";
import { useToast } from "./toast";
import { useAutoUpdate } from "../lib/pwa";

type NavEntry = { to: string; label: string; icon: React.ComponentType<{ className?: string }>; end?: boolean; count?: string; admin?: boolean };

/** The sidebar, in groups separated by a line (labels kept for later). A group with nothing you can open is left out. */
const groups: { label: string | null; items: NavEntry[] }[] = [
  {
    label: "Requests",
    items: [
      { to: "/", label: "Discover", icon: SparklesIcon, end: true },
      { to: "/requests", label: "Requests", icon: InboxArrowDownIcon, count: "requests" },
      { to: "/issues", label: "Issues", icon: ExclamationTriangleIcon, count: "issues" },
    ],
  },
  {
    label: "Sync",
    items: [
      { to: "/reading", label: "Reading", icon: BookOpenIcon },
      { to: "/collections", label: "Collections", icon: RectangleStackIcon, admin: true },
    ],
  },
  { label: "Tools", items: [{ to: "/library", label: "Library", icon: BuildingLibraryIcon, admin: true }] },
  { label: null, items: [{ to: "/settings", label: "Settings", icon: CogIcon, admin: true }] },
];

export function Logo({ className = "" }: { className?: string }) {
  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <img src="/logo.svg" alt="" className="h-9 w-9" />
      <span className="bg-gradient-to-br from-indigo-400 to-purple-400 bg-clip-text text-2xl font-extrabold tracking-tight text-transparent">
        Shelfhelp
      </span>
    </div>
  );
}

function NavItems({
  counts,
  onNavigate,
  showRequests,
  admin,
}: {
  counts: Record<string, number> | null;
  onNavigate?: () => void;
  showRequests: boolean;
  admin: boolean;
}) {
  return (
    <nav className="mt-6 flex-1 space-y-5 px-4">
      {groups.map((g, gi) => {
        const items = g.items.filter((n) => (showRequests || n.to !== "/requests") && (admin || !n.admin));
        if (!items.length) return null;
        return (
          <div key={g.label ?? gi} className={gi > 0 ? "border-t border-gray-700/70 pt-4" : ""}>
            <div className="space-y-1">
              {items.map((n) => {
                const count = n.count ? (counts?.[n.count] ?? 0) : 0;
                return (
                  <NavLink
                    key={n.to}
                    to={n.to}
                    end={n.end}
                    // From the phone menu, replace the menu's Back step so Back doesn't stop on it later.
                    replace={!!onNavigate}
                    onClick={onNavigate}
                    className={({ isActive }) =>
                      `group flex items-center rounded-md px-3 py-2 text-base font-medium leading-6 text-white transition duration-150 ${
                        isActive
                          ? "bg-gradient-to-br from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500"
                          : "hover:bg-gray-700 focus:bg-gray-700"
                      }`
                    }
                  >
                    <n.icon className="mr-3 h-6 w-6" />
                    <span className="flex-1">{n.label}</span>
                    {count > 0 && (
                      <span className="rounded-full bg-gray-900/60 px-2 text-xs font-semibold leading-5 text-gray-200 ring-1 ring-gray-600">{count}</span>
                    )}
                  </NavLink>
                );
              })}
            </div>
          </div>
        );
      })}
    </nav>
  );
}

/** Shown on every page while Shelfhelp can't connect to Chaptarr. Goes away by itself. */
function ChaptarrNotice({ admin }: { admin: boolean }) {
  const { data } = useApi<{ problem: { since: string; message: string | null } | null }>("/requests/connection", { poll: 15000 });
  const p = data?.problem;
  if (!p) return null;
  return (
    <div role="alert" className="mb-6 mt-2 flex gap-3 rounded-lg bg-red-900/30 p-4 text-sm text-red-100 ring-1 ring-red-800">
      <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0 text-red-300" />
      <div className="min-w-0 break-words">
        <p className="font-semibold text-white">Shelfhelp can't connect to Chaptarr</p>
        {p.message && <p className="mt-1">{p.message}</p>}
        <p className="mt-1 text-red-200">
          New requests are saved and will be sent when Chaptarr is back.
          {admin && (
            <>
              {" "}
              Started {timeAgo(p.since)}.{" "}
              <NavLink to="/settings?tab=chaptarr" className="font-semibold underline">
                Chaptarr settings
              </NavLink>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

export function Layout({ children, status }: { children: ReactNode; status: Status }) {
  const version = status.version;
  const authRequired = status.authRequired;
  const showRequests = status.configured.chaptarr;
  const admin = isAdmin(status);
  const [open, setOpen] = useState(false);
  // After the server is updated, load the new version by itself.
  useAutoUpdate();
  // On a phone, Back closes the side menu.
  useBackToClose(open, () => setOpen(false));
  const [scrolled, setScrolled] = useState(false);
  const { data: counts, reload } = useApi<Record<string, number>>("/counts", { poll: 15000 });
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [q, setQ] = useState(location.pathname === "/search" ? (params.get("q") ?? "") : "");
  const toast = useToast();
  const jobs = useJobs();
  const job = jobs?.running[0] ?? null;

  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 20);
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useEffect(() => {
    reload();
  }, [location.pathname, reload]);
  useEffect(() => {
    if (location.pathname !== "/search") setQ("");
  }, [location.pathname]);


  const signOut = async () => {
    const r = await api<{ redirect?: string | null }>("/auth/logout", { method: "POST" }).catch(() => null);
    window.location.href = r?.redirect || "/";
  };

  const sidebarFooter = (
    <div className="space-y-3 px-4 pb-5">
      {status.user && (
        <div className="flex items-center gap-1">
        <NavLink
          to="/account"
          replace={open}
          onClick={() => setOpen(false)}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-sm text-gray-300 transition hover:bg-gray-700"
        >
          <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 text-sm font-bold uppercase text-white">
            {status.user.name.slice(0, 1)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-white">{status.user.name}</span>
            <span className="block text-xs text-gray-500">{status.user.role === "admin" ? "Admin" : "Reader"} · My account</span>
          </span>
        </NavLink>
        {authRequired && (
          <button
            onClick={signOut}
            className="flex-shrink-0 rounded-md p-2 text-gray-400 transition hover:bg-gray-700 hover:text-white"
            title="Sign out"
            aria-label="Sign out"
          >
            <ArrowRightOnRectangleIcon className="h-5 w-5" />
          </button>
        )}
        </div>
      )}
      <a href="https://github.com/nathanapples/shelfhelp" target="_blank" rel="noreferrer" className="block px-2 text-xs text-gray-500 hover:text-gray-300">
        Shelfhelp v{version}
      </a>
    </div>
  );

  return (
    <div className="flex min-h-screen">
      {/* Mobile sidebar */}
      <div className={`fixed inset-0 z-40 lg:hidden ${open ? "" : "pointer-events-none"}`}>
        <div
          className={`absolute inset-0 bg-gray-900/80 transition-opacity duration-300 ${open ? "opacity-100" : "opacity-0"}`}
          onClick={() => setOpen(false)}
        />
        <div
          style={{ paddingTop: "max(1.5rem, env(safe-area-inset-top))", paddingBottom: "env(safe-area-inset-bottom)" }}
          className={`relative flex h-full w-72 max-w-[85%] flex-col bg-gray-800 shadow-xl ring-1 ring-gray-700 transition-transform duration-300 ${
            open ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          <div className="flex items-center justify-between px-5">
            <Logo />
            <button onClick={() => setOpen(false)} className="rounded-md p-1 text-gray-400 hover:text-white" aria-label="Close menu">
              <XMarkIcon className="h-6 w-6" />
            </button>
          </div>
          <NavItems counts={counts} onNavigate={() => setOpen(false)} showRequests={showRequests} admin={admin} />
          {sidebarFooter}
        </div>
      </div>

      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 hidden w-64 flex-col border-r border-gray-700 bg-gray-800 pt-6 lg:flex">
        <div className="px-6">
          <Logo />
        </div>
        <NavItems counts={counts} showRequests={showRequests} admin={admin} />
        {sidebarFooter}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col lg:pl-64">
        <header
          className={`sticky top-0 z-30 flex flex-shrink-0 items-center gap-3 px-4 transition duration-300 sm:px-6 ${
            scrolled ? "bg-gray-700/90 backdrop-blur" : "bg-transparent"
          }`}
          // On an installed iPhone app the page runs under the status bar, so the header grows by its height.
          style={{ paddingTop: "env(safe-area-inset-top)", height: "calc(4rem + env(safe-area-inset-top))" }}
        >
          <button onClick={() => setOpen(true)} className="text-gray-300 hover:text-white lg:hidden" aria-label="Open menu">
            <Bars3Icon className="h-7 w-7" />
          </button>
          <form
            className="relative flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`);
            }}
          >
            <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search Hardcover or paste a link"
              className="block w-full rounded-full border border-gray-600 bg-gray-900/80 py-2 pl-10 pr-4 text-white placeholder-gray-400 transition focus:border-gray-500 focus:bg-gray-900 focus:outline-none focus:ring-0 sm:text-base"
            />
          </form>
          {job && (
            <div
              className="flex min-w-0 max-w-[45%] items-center gap-2 rounded-full bg-gray-800/90 px-3 py-1.5 text-xs text-gray-200 ring-1 ring-indigo-700/60"
              title={`${job.label}: ${job.phase}`}
            >
              <Spinner className="h-4 w-4 flex-shrink-0" />
              <span className="hidden truncate md:inline">
                <span className="font-semibold">{job.label}</span>: {job.phase}
                {job.total ? ` (${job.current}/${job.total})` : ""}
                {jobs && jobs.running.length > 1 ? ` +${jobs.running.length - 1} more` : ""}
              </span>
            </div>
          )}
        </header>
        <main className="relative flex-1 px-4 pb-16 sm:px-6 lg:px-8" style={{ paddingBottom: "max(4rem, env(safe-area-inset-bottom))" }}>
          {showRequests && <ChaptarrNotice admin={admin} />}
          {children}
        </main>
      </div>
    </div>
  );
}
