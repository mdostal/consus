#!/usr/bin/env node
// Writes .pHive/brand/tokens.json into web/src/theme/tokens.css (the Granary skin and the shared
// motion scale), between the @generated markers. `--check` exits 1 when the file is out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tokens = JSON.parse(readFileSync(join(root, ".pHive/brand/tokens.json"), "utf8"));
const cssPath = join(root, "web/src/theme/tokens.css");

const vars = (set) => Object.entries(set).map(([k, t]) => `  --consus-${k}: ${t.$value};`).join("\n");
const g = tokens.color.granary;
const m = tokens.motion;
const bezier = (t) => `cubic-bezier(${t.$value.join(", ")})`;

export function render() {
  const granary = `/* @generated:granary-start — edit .pHive/brand/tokens.json, then \`npm run tokens\` */
[data-skin="granary"] {
${vars(g.light)}

  --consus-font-body: ${tokens.font.body.$value.map((f) => (f.includes(" ") ? `"${f}"` : f)).join(", ")};
  --consus-font-display: ${tokens.font.display.$value.map((f) => (f.includes(" ") ? `"${f}"` : f)).join(", ")};
  --consus-font-ui: var(--consus-font-body);
  --consus-font-mono: ui-monospace, "SFMono-Regular", "IBM Plex Mono", Menlo, Consolas, monospace;

  /* A considered, moderate radius: not Drafting's sharp 0.2, not Case Board's organic 1.3. */
  --consus-radius-scale: 0.75;
  --consus-edge-style: straight;
}

@media (prefers-color-scheme: dark) {
  [data-skin="granary"]:not([data-theme="light"]) {
${vars(g.dark).replace(/^ {2}/gm, "    ")}
  }
}

[data-skin="granary"][data-theme="dark"] {
${vars(g.dark)}
}
/* @generated:granary-end */`;
  const motion = `/* @generated:motion-start */
:root {
  --consus-dur-fast: ${m.duration.fast.$value};
  --consus-dur-base: ${m.duration.base.$value};
  --consus-dur-slow: ${m.duration.slow.$value};
  --consus-ease-out: ${bezier(m.ease.out)};
  --consus-ease-in-out: ${bezier(m.ease["in-out"])};
}
/* @generated:motion-end */`;
  return { granary, motion };
}

const block = (name) => new RegExp(`/\\* @generated:${name}-start[\\s\\S]*?@generated:${name}-end \\*/`);
const { granary, motion } = render();
const before = readFileSync(cssPath, "utf8");
let after = before.replace(block("granary"), () => granary);
after = block("motion").test(after) ? after.replace(block("motion"), () => motion) : `${after.trimEnd()}\n\n${motion}\n`;
if (process.argv.includes("--check")) {
  if (after !== before) {
    console.error("tokens.css is out of date: run `npm run tokens`");
    process.exit(1);
  }
} else if (after !== before) {
  writeFileSync(cssPath, after);
  console.log("tokens.css updated from .pHive/brand/tokens.json");
}
