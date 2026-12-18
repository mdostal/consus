import { useCallback, useEffect, useState } from "react";

export type Tab = "inbox" | "decisions" | "projects" | "kb" | "docs" | "events";

export const TABS: { id: Tab; label: string; blurb: string }[] = [
  { id: "inbox", label: "Inbox", blurb: "Everything waiting on you" },
  { id: "decisions", label: "Decisions", blurb: "Questions and verdicts" },
  { id: "projects", label: "Projects", blurb: "Repos, diagrams and docs" },
  { id: "kb", label: "KB", blurb: "What you decided" },
  { id: "docs", label: "Docs", blurb: "Briefs, PRDs and plans" },
  { id: "events", label: "Events", blurb: "Changes to review" },
];

/** Decisions is the home view, so it keeps "/" (and its ?selected= / ?survey= deep links). */
const PATHS: Record<Tab, string> = {
  decisions: "/",
  inbox: "/inbox",
  projects: "/projects",
  kb: "/kb",
  docs: "/docs",
  events: "/events",
};

/** The app can be served under a prefix (vite `base`); routes live below it. */
function basePath(): string {
  const base = (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

export function tabFromPathname(pathname: string): Tab {
  const base = basePath();
  const path = (base && pathname.startsWith(base) ? pathname.slice(base.length) : pathname).replace(/\/+$/, "") || "/";
  const hit = (Object.entries(PATHS) as [Tab, string][]).find(([, p]) => p === path);
  return hit ? hit[0] : "decisions";
}

export function pathForTab(tab: Tab): string {
  return `${basePath()}${PATHS[tab]}`;
}

/**
 * The active tab, kept in the URL so Back, reload and shared links all work.
 * `go` pushes a history entry; only Decisions keeps the query string, because
 * `?selected=` and `?survey=` belong to it.
 */
export function useTabRoute(): [Tab, (tab: Tab) => void] {
  const [tab, setTab] = useState<Tab>(() => tabFromPathname(window.location.pathname));

  useEffect(() => {
    const onPop = () => setTab(tabFromPathname(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const label = TABS.find((t) => t.id === tab)?.label ?? "Consus";
    document.title = `${label} · Consus`;
  }, [tab]);

  const go = useCallback((next: Tab) => {
    const target = pathForTab(next) + (next === "decisions" ? window.location.search : "");
    if (target !== window.location.pathname + window.location.search) {
      window.history.pushState(window.history.state, "", target);
    }
    setTab(next);
  }, []);

  return [tab, go];
}
