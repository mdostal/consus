import { describe, it, expect, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { pathForTab, tabFromPathname, useTabRoute } from "./routes";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  document.title = "";
});

describe("tab routes", () => {
  it("maps every tab to its own path and back", () => {
    for (const tab of ["inbox", "decisions", "projects", "kb", "docs", "events"] as const) {
      expect(tabFromPathname(pathForTab(tab))).toBe(tab);
    }
  });

  it("keeps Decisions at / and falls back to it for an unknown path", () => {
    expect(pathForTab("decisions")).toBe("/");
    expect(tabFromPathname("/nope")).toBe("decisions");
    expect(tabFromPathname("/kb/")).toBe("kb");
  });

  it("opens on the tab named in the URL and titles the document after it", () => {
    window.history.replaceState(null, "", "/kb");
    const { result } = renderHook(() => useTabRoute());
    expect(result.current[0]).toBe("kb");
    expect(document.title).toBe("KB · Consus");
  });

  it("pushes a history entry per tab, so Back returns to the previous one", () => {
    const { result } = renderHook(() => useTabRoute());
    act(() => result.current[1]("events"));
    expect(window.location.pathname).toBe("/events");
    expect(result.current[0]).toBe("events");

    act(() => {
      window.history.back();
    });
    return new Promise<void>((resolve) => {
      window.addEventListener(
        "popstate",
        () => {
          setTimeout(() => {
            expect(window.location.pathname).toBe("/");
            resolve();
          }, 0);
        },
        { once: true },
      );
    });
  });

  it("keeps ?selected= only when going to Decisions", () => {
    window.history.replaceState(null, "", "/inbox?selected=abc");
    const { result } = renderHook(() => useTabRoute());
    act(() => result.current[1]("decisions"));
    expect(window.location.search).toBe("?selected=abc");
    act(() => result.current[1]("projects"));
    expect(window.location.search).toBe("");
  });
});
