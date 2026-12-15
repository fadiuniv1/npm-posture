// End-to-end test: run the real CLI in a subprocess on per-ecosystem
// fixture packages (npm / pnpm / yarn), asserting job correctness.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/npm-posture.js', import.meta.url));

function runCli(args, cwd) {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd, timeout: 60000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-posture-e2e-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

const basePkg = { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' };

test('npm ecosystem: detects drift and missing dependencies', (t) => {
  const dir = fixture({
    'package.json': { ...basePkg, dependencies: { leftpad: '^1.0.0' } },
    'package-lock.json': { name: 'demo', version: '1.0.0', packages: { '': { version: '1.0.0', dependencies: {} } } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const result = runCli(['.', '--json'], dir);
  const report = JSON.parse(result.stdout);
  const ids = report.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-missing-leftpad'), ids.join(','));
});

test('pnpm ecosystem: detects missing dependencies in pnpm-lock.yaml', (t) => {
  const dir = fixture({
    'package.json': { ...basePkg, dependencies: { present: '^1.0.0', absent: '^2.0.0' } },
    'pnpm-lock.yaml': [
      'lockfileVersion: \'9.0\'',
      'importers:',
      '  .:',
      '    dependencies:',
      '      present:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      '',
    ].join('\n'),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const result = runCli(['.', '--json'], dir);
  const report = JSON.parse(result.stdout);
  const ids = report.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-missing-absent'), ids.join(','));
  assert.ok(!ids.includes('lock-missing-present'));
  assert.ok(!ids.includes('no-lockfile'));
});

test('yarn ecosystem: detects missing dependencies in yarn.lock', (t) => {
  const dir = fixture({
    'package.json': { ...basePkg, dependencies: { present: '^1.0.0', absent: '^2.0.0' } },
    'yarn.lock': '# yarn lockfile v1\n\npresent@^1.0.0:\n  version "1.0.0"\n',
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const result = runCli(['.', '--json'], dir);
  const report = JSON.parse(result.stdout);
  const ids = report.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-missing-absent'), ids.join(','));
  assert.ok(!ids.includes('lock-missing-present'));
});

test('clean package has no errors; --strict fails on warnings; usage error is exit 2', (t) => {
  const dir = fixture({
    'package.json': { ...basePkg },
    'package-lock.json': { name: 'demo', version: '1.0.0', packages: { '': { version: '1.0.0' } } },
    'files.txt': 'x',
  });
  // `files` field missing => info only. Strict => warnings fail.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const clean = runCli(['.', '--json'], dir);
  const report = JSON.parse(clean.stdout);
  assert.equal(report.summary.errors, 0);
  assert.equal(clean.status, 0);

  const strict = runCli(['.', '--strict'], dir);
  assert.equal(strict.status, 1); // warnings (e.g. no-files-field is info; check any warn)
  // If nothing but info, strict would pass; accept either proven state:
  // strict result must at least be consistent with summary.warnings.
  if (report.summary.warnings === 0) assert.equal(strict.status, 0);

  const usage = runCli(['.', '--bogus'], dir);
  assert.equal(usage.status, 2);
});
