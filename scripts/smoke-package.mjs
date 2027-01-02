// Run after installing the packed tarball in a clean Node environment.
// Usage: node smoke-package.mjs /install/node_modules/<package>/bin/consus.mjs
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const executable = resolve(process.argv[2]);
const work = mkdtempSync(join(tmpdir(), 'consus-package-'));
const repo = join(work, 'repo');
mkdirSync(join(repo, '.pHive', 'planning'), { recursive: true });
const doc = '# Release plan\n\n```decision-request\n' + JSON.stringify({
  version: 'dostal:decision-request/v1', title: 'Choose a release', context: 'Release plan',
  options: [{ id: 'A', title: 'Small', tradeoffs: 'Less scope' }, { id: 'B', title: 'Large', tradeoffs: 'More scope' }], recommended: 'A',
}) + '\n```\n';
writeFileSync(join(repo, '.pHive', 'planning', 'release.md'), doc);
execFileSync('git', ['init', '-q', repo]);
execFileSync('git', ['add', '.'], { cwd: repo });
execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Package smoke fixture\n\nPantheon-Agent: auriga-build ((see board))'], { cwd: repo });
const status = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
const before = status();
assert.equal(before, '', 'fixture starts with a clean repository');
const start = Date.now();
const child = spawn(process.execPath, [executable, '--no-open'], {
  cwd: repo, env: { ...process.env, CONSUS_DATA_DIR: join(work, 'data') }, stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
try {
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup exceeded one minute: ' + output)), 60_000);
    child.once('error', reject);
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Early exit: ' + output)); });
    child.stderr.on('data', data => { output += data; });
    child.stdout.on('data', data => {
      output += data;
      const match = output.match(/Consus: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const html = await (await fetch(url)).text();
  assert.match(html, /<div id="root">/);
  const asset = html.match(/src="([^"]+\.js)"/);
  assert.ok(asset, 'prebuilt application script');
  assert.equal((await fetch(new URL(asset[1], url))).status, 200);
  assert.equal((await fetch(url + '/docs')).status, 200);
  const docs = await (await fetch(url + '/api/docs')).text();
  assert.ok(docs.includes('release.md'), docs);
  const decisions = await (await fetch(url + '/api/decisions')).json();
  assert.ok(decisions.some(item => item.title === 'Choose a release'), JSON.stringify(decisions));
  assert.equal(status(), before);
  assert.deepEqual(readdirSync(join(repo, '.pHive')), ['planning']);
  assert.equal(readFileSync(join(repo, '.pHive', 'planning', 'release.md'), 'utf8'), doc);
  console.log(`Packaged UI, plans and open decisions ready in ${Date.now() - start}ms; repo unchanged.`);
} finally {
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(timer);
  rmSync(work, { recursive: true, force: true });
}
