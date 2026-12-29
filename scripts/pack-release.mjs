import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [tag, destination] = process.argv.slice(2);
assert.ok(destination && /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag),
  'Usage: npm run release:pack -- vX.Y.Z <artifact-directory>');
const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(tag, `v${version}`, 'Tag must match the version in package.json');

const changelog = readFileSync('CHANGELOG.md', 'utf8').replace(/\r\n/g, '\n');
const sections = changelog.split(/^## /m).slice(1);
const matching = sections.filter((section) => section.startsWith(`[${version}] - `));
assert.equal(matching.length, 1, `CHANGELOG.md must contain one dated section for ${version}`);
const [heading, ...lines] = matching[0].split('\n');
const notes = lines.join('\n').trim();
assert.match(heading, / - \d{4}-\d{2}-\d{2}$/);
assert.ok(notes, `CHANGELOG.md section for ${version} must not be empty`);

const output = resolve(destination);
mkdirSync(output, { recursive: true });
const [{ filename, files }] = JSON.parse(execFileSync('npm', [
  'pack', '--json', '--ignore-scripts', '--pack-destination', output,
], { encoding: 'utf8' }));
const paths = new Set(files.map((file) => file.path));
for (const path of ['dist/cli.js', 'dist/managed-release.js', 'CHANGELOG.md',
  'sandbox/Dockerfile', 'sandbox/package.json', 'sandbox/package-lock.json', 'sandbox/runner.js']) {
  assert.ok(paths.has(path), `Missing release asset: ${path}`);
}
assert.ok(!files.some(({ path }) => path.endsWith('.test.js')), 'Tarball contains compiled tests');

const scratch = mkdtempSync(join(tmpdir(), 'kz-codemode-package-'));
try {
  execFileSync('npm', ['install', '--global', '--prefix', scratch, '--no-audit', '--no-fund', join(output, filename)], { stdio: 'inherit' });
  const installed = join(scratch, 'lib', 'node_modules', name);
  const { installRelease, verifyRelease } = await import(pathToFileURL(join(installed, 'dist/managed-release.js')).href);
  try {
    const help = execFileSync(join(scratch, 'bin', 'kz-codemode'), ['--help'], { encoding: 'utf8' });
    assert.match(help, /^Usage: kz-codemode /);
    assert.match(help, /^  setup$/m);
    const release = await installRelease(installed, join(scratch, 'managed'));
    await verifyRelease(release.path, release.digest, process.versions.modules);
    assert.equal(execFileSync(process.execPath, [join(release.path, 'dist', 'cli.js'), '--help'], { encoding: 'utf8' }), help);
  } finally {
    // Managed snapshots seal directories to 0500; make this disposable tree removable.
    execFileSync('chmod', ['-R', 'u+w', scratch]);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
writeFileSync(join(output, 'release-notes.md'), `${notes}\n`);
console.log(`Verified ${filename}: packaged CLI and managed runtime snapshot`);
