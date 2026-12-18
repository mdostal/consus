import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// .pHive/brand/tokens.json is the source of truth for the Granary skin. These tests keep the CSS the
// app really ships in step with it, and keep every text pair at WCAG AA.
const root = process.cwd();
const tokens = JSON.parse(readFileSync(path.join(root, ".pHive/brand/tokens.json"), "utf8"));
const css = readFileSync(path.join(root, "web/src/theme/tokens.css"), "utf8");

type Mode = Record<string, { $value: string }>;
const modes: Record<"light" | "dark", Mode> = tokens.color.granary;

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function mix(fg: string, bg: string, p: number): string {
  const ch = (i: number) => Math.round(parseInt(fg.slice(i, i + 2), 16) * p + parseInt(bg.slice(i, i + 2), 16) * (1 - p));
  return `#${[1, 3, 5].map((i) => ch(i).toString(16).padStart(2, "0")).join("")}`;
}

describe("brand tokens", () => {
  it("tokens.css is generated from tokens.json (run `npm run tokens`)", () => {
    expect(() => execFileSync("node", ["scripts/sync-brand-tokens.mjs", "--check"], { cwd: root, stdio: "pipe" })).not.toThrow();
  });

  it("ships every Granary token in both themes", () => {
    for (const mode of ["light", "dark"] as const) {
      for (const [name, t] of Object.entries(modes[mode])) {
        expect(css, `${mode} ${name}`).toContain(`--consus-${name}: ${t.$value};`);
      }
    }
  });

  for (const mode of ["light", "dark"] as const) {
    const v = (k: string) => modes[mode][k].$value;
    it(`${mode}: text tokens keep 4.5:1 on the surfaces and tints they sit on`, () => {
      const surfaces = [v("bg"), v("bg-subtle"), mix(v("accent"), v("bg-subtle"), 0.14), mix(v("warn"), v("bg"), 0.16), mix(v("bad"), v("bg"), 0.16)];
      for (const text of ["ink", "ink-muted", "accent", "accent-secondary", "good", "warn", "bad"]) {
        for (const surface of surfaces) {
          expect(ratio(v(text), surface), `${mode} ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
    it(`${mode}: control borders keep 3:1 against the page`, () => {
      expect(ratio(v("control-border"), v("bg"))).toBeGreaterThanOrEqual(3);
    });
  }
});
