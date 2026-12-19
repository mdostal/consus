import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ThemeSkinPicker } from "./ThemeSkinPicker";

describe("ThemeSkinPicker", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-skin");
  });

  afterEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-skin");
  });

  it("renders a theme control offering all three options: light, dark, system", () => {
    render(<ThemeSkinPicker />);
    const themeControl = screen.getByLabelText(/theme/i);
    expect(themeControl).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /light/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /dark/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /system/i })).toBeInTheDocument();
  });

  it("renders a skin control offering all four skins: Granary, Drafting Table, Case Board, Harness", () => {
    render(<ThemeSkinPicker />);
    expect(screen.getByLabelText(/skin/i)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^granary$/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /drafting table/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /case board/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^harness$/i })).toBeInTheDocument();
  });

  it("selecting a theme option applies data-theme to the document root", () => {
    render(<ThemeSkinPicker />);
    fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "dark" } });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("selecting 'system' for theme removes the data-theme attribute", () => {
    render(<ThemeSkinPicker />);
    fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "dark" } });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "system" } });
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("selecting a skin option applies data-skin to the document root", () => {
    render(<ThemeSkinPicker />);
    fireEvent.change(screen.getByLabelText(/skin/i), { target: { value: "case-board" } });
    expect(document.documentElement.getAttribute("data-skin")).toBe("case-board");
  });

  it("reflects the currently-applied skin and theme as the controls' selected values", () => {
    window.localStorage.setItem("consus:theme-preference", "light");
    window.localStorage.setItem("consus:skin-preference", "harness");
    render(<ThemeSkinPicker />);
    expect((screen.getByLabelText(/theme/i) as HTMLSelectElement).value).toBe("light");
    expect((screen.getByLabelText(/skin/i) as HTMLSelectElement).value).toBe("harness");
  });

  describe("theme wipe (motion kit)", () => {
    type VtDoc = { startViewTransition?: unknown };
    const root = document.documentElement as unknown as { animate?: unknown };

    function mockViewTransitions() {
      const start = vi.fn((fn: () => void) => {
        fn();
        return { ready: Promise.resolve(), finished: Promise.resolve() };
      });
      (document as unknown as VtDoc).startViewTransition = start;
      const animate = vi.fn();
      root.animate = animate;
      return { start, animate };
    }

    afterEach(() => {
      delete (document as unknown as VtDoc).startViewTransition;
      delete root.animate;
      document.documentElement.removeAttribute("data-motion");
      document.documentElement.classList.remove("mk-wiping");
    });

    it("changing the theme runs inside one view transition and spreads a circle from the control", async () => {
      const { start, animate } = mockViewTransitions();
      render(<ThemeSkinPicker />);
      fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "dark" } });
      expect(start).toHaveBeenCalledTimes(1);
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      await vi.waitFor(() => expect(animate).toHaveBeenCalledTimes(1));
      const [keyframes, options] = animate.mock.calls[0];
      expect(keyframes.clipPath[0]).toMatch(/^circle\(0px at /);
      expect(keyframes.clipPath[1]).toMatch(/^circle\(\d/);
      expect(options.pseudoElement).toBe("::view-transition-new(root)");
    });

    it("changes the theme at once, with no transition, under reduced motion", () => {
      const { start } = mockViewTransitions();
      document.documentElement.setAttribute("data-motion", "reduce");
      render(<ThemeSkinPicker />);
      fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "dark" } });
      expect(start).not.toHaveBeenCalled();
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    });

    it("still changes the theme where View Transitions do not exist", () => {
      render(<ThemeSkinPicker />);
      fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "light" } });
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    });

    it("changing the skin does not start a transition", () => {
      const { start } = mockViewTransitions();
      render(<ThemeSkinPicker />);
      fireEvent.change(screen.getByLabelText(/skin/i), { target: { value: "harness" } });
      expect(start).not.toHaveBeenCalled();
    });
  });
});
