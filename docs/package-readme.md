# Consus

Browse a repository's `.pHive` plans and open decisions in a local web page.

Requires Node.js 22 or 24 LTS and npm. After the owner approves and publishes
the release, run this from the folder containing `.pHive`:

```sh
npx --yes --package __PACKAGE_NAME__ consus
```

Before publication, use an owner-provided local `.tgz` path in place of the
package name. The package provides a `consus` executable. The release name is
set in the source manifest; this package has not been approved for publication yet.

Consus indexes the current folder, prints its URL, and opens your browser. The
Decisions page shows open choices; Docs shows plans. The server binds only to
127.0.0.1 and chooses a free port. Stop it with Ctrl-C.

Use `consus --no-open` in a headless environment, or `consus --port 8722` for a
fixed port. Missing browser tools do not stop the server.

Runtime data is separate for each checkout and lives outside the repo:

- Linux: `$XDG_DATA_HOME/consus/` or `~/.local/share/consus/`
- macOS: `~/Library/Application Support/consus/`
- Windows: `%LOCALAPPDATA%/consus/`

`CONSUS_DATA_DIR` overrides the checkout's data directory. Advanced overrides
are `CONSUS_DB_PATH`, `CONSUS_PROJECTS_CONFIG`, and `CONSUS_ATTACHMENTS_DIR`.
Placing an override inside the repo opts out of keeping runtime data outside it.
Existing `.pHive/consus.sqlite` databases are not moved or imported automatically.
To retain one, stop the old server, copy its database and any WAL/SHM files to an
external directory, and set `CONSUS_DB_PATH` to the copy.

The web page and server are prebuilt; installing requires no source checkout or
frontend build tools. SQLite uses a native dependency with prebuilt binaries on
supported Node LTS platforms; other platforms may need native build tools.
