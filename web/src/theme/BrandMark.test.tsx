import { describe, it, expect, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { BrandMark, MastheadMark } from "./BrandMark";

afterEach(() => {
  document.documentElement.removeAttribute("data-skin");
});

describe("MastheadMark", () => {
  it.each(["granary", "drafting", "case-board", "harness"])("renders the real mark under the %s skin", (skin) => {
    document.documentElement.setAttribute("data-skin", skin);
    render(<MastheadMark />);
    const svg = screen.getByRole("img", { name: "Consus" });
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(screen.queryByText("◈")).not.toBeInTheDocument();
  });

  it("draws the open C and the grain with live tokens, never fixed brand hexes (the fixed indigo is 1.4:1 on Granary dark)", () => {
    render(<BrandMark />);
    const html = screen.getByRole("img", { name: "Consus" }).innerHTML;
    expect(html).not.toMatch(/#362B6B|#FAF7F0|#B87A1E/i);
    expect(html).toContain("var(--consus-accent)");
    expect(html).toContain("var(--consus-grain, var(--consus-accent))");
  });

  it("cuts the crease out with a mask so it shows the background, and gives each instance its own mask id", () => {
    render(
      <>
        <BrandMark />
        <BrandMark />
      </>,
    );
    const [a, b] = screen.getAllByRole("img", { name: "Consus" });
    const ids = [a, b].map((svg) => svg.querySelector("mask")?.getAttribute("id"));
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("accepts a size prop for the onboarding screen's larger rendering", () => {
    render(<MastheadMark size={36} />);
    const svg = screen.getByRole("img", { name: "Consus" });
    expect(svg.getAttribute("width")).toBe("36");
    expect(svg.getAttribute("height")).toBe("36");
  });
});
