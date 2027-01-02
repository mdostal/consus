// Produce a reviewable npm package without publishing it.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = resolve(process.argv[2] || join(root, 'build/package'));
if (existsSync(dest)) throw new Error('Package destination already exists; use a fresh directory.');
for (const path of ['dist-web/index.html', 'dist-server/cli.js']) {
  if (!existsSync(join(root, path))) throw new Error(`Build first: missing ${path}`);
}
mkdirSync(dest, { recursive: true });
for (const path of ['dist-server', 'dist-web', 'LICENSE']) cpSync(join(root, path), join(dest, path), { recursive: true });
mkdirSync(join(dest, 'bin'));
cpSync(join(root, 'bin/consus.mjs'), join(dest, 'bin/consus.mjs'));
const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
writeFileSync(join(dest, 'README.md'), readFileSync(join(root, 'docs/package-readme.md'), 'utf8').replaceAll('__PACKAGE_NAME__', source.name));
const runtime = ['@fastify/multipart', '@fastify/static', 'better-sqlite3', 'fastify', 'js-yaml', 'marked'];
writeFileSync(join(dest, 'package.json'), JSON.stringify({
  name: source.name, version: source.version, description: source.description,
  type: 'module', license: source.license, author: source.author, engines: source.engines,
  repository: source.repository, homepage: source.homepage, bugs: source.bugs,
  publishConfig: { access: 'public' },
  bin: { consus: './bin/consus.mjs' },
  files: ['bin', 'dist-server', 'dist-web', 'LICENSE', 'README.md'],
  dependencies: Object.fromEntries(runtime.map(name => [name, source.dependencies[name]])),
}, null, 2) + '\n');
// Gate the actual shipped bytes, including bundled assets and metadata. The author's name and the `mdostal` names
// are public; personal email addresses, home folders and machine names are not.
const forbidden = /[\w.+-]+@(?:gmail|outlook|mdostal)\.com|\/(?:Users|home)\/(?!you\b|node\b|user\b)\w|\.tail[a-z0-9]+\.ts\.net|\.lan\b/i;
function audit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) audit(path);
    else {
      const content = readFileSync(path).toString('utf8');
      const found = content.match(forbidden);
      if (found) throw new Error(`Private identity in package: ${path}: ${found[0]}`);
    }
  }
}
audit(dest);
console.log(`Package staged at ${dest}. Review with npm pack; publishing requires owner approval.`);
