"""MkDocs hook: publish Consus's curated planning and design record (PANT-2952).

Consus plans itself in `.pHive/`. Those files stay where Hive writes them; this hook (wired in mkdocs.yml)
adds a curated subset to the docs build under `process/`, so the published
"Process / Design" section is always the committed record, never a hand-copied
snapshot that drifts.

Curated means the design story, not the per-epic churn: the planning docs and the
brand system (including its HTML sidecars and the images they load). Epic and
story YAML, cycle state and episodes are left out on purpose.

Add a source here and a nav entry in mkdocs.yml together; a nav entry pointing at
a file this hook doesn't add makes `mkdocs build --strict` fail.
"""

from __future__ import annotations

import logging
from pathlib import Path

from mkdocs.structure.files import File, Files

log = logging.getLogger("mkdocs.hooks.process_design")

# (source under the repo root, destination under docs/, glob or None for a single file)
SOURCES: list[tuple[str, str, str | None]] = [
    (".pHive/planning/vision-and-way-of-working.md", "process/planning/vision-and-way-of-working.md", None),
    (".pHive/planning/backlog.md", "process/planning/backlog.md", None),
    (".pHive/planning/uat-standalone-onboarding.md", "process/planning/uat-standalone-onboarding.md", None),
    (".pHive/planning/product-discovery-brief.md", "process/planning/product-discovery-brief.md", None),
    (".pHive/planning/product-brief.md", "process/planning/product-brief.md", None),
    (".pHive/planning/prd.md", "process/planning/prd.md", None),
    (".pHive/planning/architecture.md", "process/planning/architecture.md", None),
    (".pHive/planning/roadmap.md", "process/planning/roadmap.md", None),
    # Brand system: the HTML guide plus the logo files it loads by relative path.
    (".pHive/brand/brand-guide.html", "process/brand/brand-guide.html", None),
    (".pHive/brand/logo", "process/brand/logo", "*"),
    # Logo exploration contact sheets and the images they show.
    (".pHive/brand/logo-explorations", "process/brand/logo-explorations", "**/*.html"),
    (".pHive/brand/logo-explorations", "process/brand/logo-explorations", "**/*.png"),
]


def _add(files: Files, config, src: Path, dest_uri: str) -> None:
    if files.get_file_from_path(dest_uri) is not None:
        return
    files.append(File.generated(config, dest_uri, abs_src_path=str(src)))


def on_files(files: Files, config) -> Files:
    root = Path(config.config_file_path).resolve().parent
    for source, dest, pattern in SOURCES:
        src = root / source
        if pattern is None:
            if not src.is_file():
                log.warning("process_design: %s is missing; skipped", source)
                continue
            _add(files, config, src, dest)
            continue
        if not src.is_dir():
            log.warning("process_design: %s is missing; skipped", source)
            continue
        for path in sorted(src.glob(pattern)):
            if path.is_file():
                _add(files, config, path, f"{dest}/{path.relative_to(src).as_posix()}")
    return files
