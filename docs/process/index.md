# Process and design

Consus is planned in the open. Its planning record lives in the repo under `.pHive/`, the tree Hive writes while it plans and builds, and the pages in this section are built straight from those files on every deploy. Nothing here is a hand-kept copy: when a planning doc changes on `main`, this section changes with it.

This is the design story, not every ticket. Epic and story files, cycle state and per-run logs stay in the repo; [the backlog](planning/backlog.md) is where each shipped phase is traced back to its commits and PRs.

## Read in this order

| Doc | What it is |
|-----|------------|
| [Vision and way of working](planning/vision-and-way-of-working.md) | **Current direction.** What Consus is, the core loop (index → open → interact → propose → shared-truth KB), and how work gets done. Supersedes the v1 docs below wherever they disagree. |
| [Backlog](planning/backlog.md) | Every capability by theme, with status and the commit range or PR it came from. |
| [UAT: standalone onboarding](planning/uat-standalone-onboarding.md) | The acceptance pass for the change that made Consus stand alone. |

## The v1 planning pass (historical)

These came first, before any code existed, and assumed Consus would be wired directly into other Pantheon systems. That coupling was later stripped out; the docs are kept to show how the design got here.

| Doc | What it is |
|-----|------------|
| [Product discovery brief](planning/product-discovery-brief.md) | The original problem: planning output nobody could read from a terminal. |
| [Product brief](planning/product-brief.md) | The first product framing, reconciled against [prior art](../prior-art.md). |
| [PRD](planning/prd.md) | The v1 requirements. |
| [Architecture](planning/architecture.md) | The v1 architecture proposal. |
| [Roadmap](planning/roadmap.md) | The post-v1 phases, drawn from the [lineage inventory](../delphi-lineage-inventory.md). |

## Brand and visual design

The brand system is kept as HTML sidecars, published as they are:

- [Brand guide](brand/brand-guide.html): palette, type, logo and usage.
- [Logo explorations, 2026-12-18](brand/logo-explorations/20261218T032517Z/contact-sheet.html): the contact sheet of candidate directions the logo was chosen from.

How the brand reaches the product is in [Skins](../visual/skins.md) and [Themes](../visual/themes.md).

## Why the docs run on MkDocs Material, not Astro Starlight

Decided for PANT-2952, after comparing both against what this site needs:

- **It is already on brand.** The site uses the Consus palette (deep indigo `#362b6b` with an amber accent, in light and dark), self-hosted IBM Plex, the Consus logo, and the same theme wipe as the [landing page](https://mdostal.github.io/consus/). Starlight would have to redo all of that to end up where the site already is.
- **The landing page is the showcase.** The branded, animated public face is the hand-built page at `/consus/`. The docs at `/consus/docs/` are reference reading, where search, navigation and Mermaid matter more than layout freedom.
- **One build, no second toolchain.** MkDocs needs only Python and one package. Starlight would add an Astro and Node build next to the app's own Vite build.
- **Publishing `.pHive` takes one small hook.** MkDocs hooks can add files from outside `docs/` to the build; that is all this section needs.

To watch: Material for MkDocs reaches end of life on 2027-05-05 (the build prints this notice). Its maintained successor, Zensical, comes from the same team and reads an existing `mkdocs.yml`, so that is the move to evaluate before then. Starlight stays the fallback if that move goes badly.

## How this section is built

`scripts/mkdocs_hooks/process_design.py` adds a fixed list of `.pHive/` files to the MkDocs build under `process/`. To publish another planning doc, add it to that list and to the `Process / Design` entry in `mkdocs.yml`. The site deploys on every push to `main` (`.github/workflows/pages.yml`).
