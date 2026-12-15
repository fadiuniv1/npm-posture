import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkProject } from '../src/checks.js';
import { formatReport, main, parseArgs } from '../src/cli.js';

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-posture-test-'));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    write(rel, content) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
    },
  };
}

test('reports a missing package.json', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const r = checkProject(tmp.dir);
  assert.equal(r.summary.errors, 1);
  assert.equal(r.findings[0].id, 'no-package-json');
});

test('reports invalid JSON', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', '{ bad');
  const r = checkProject(tmp.dir);
  assert.equal(r.findings[0].id, 'invalid-json');
});

test('flags metadata, lifecycle scripts and remote dependencies', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo',
    version: '1.0.0',
    scripts: { postinstall: 'node setup.js' },
    dependencies: { thing: 'git+https://github.com/x/thing.git' },
  });
  const r = checkProject(tmp.dir);
  const ids = r.findings.map((f) => f.id);
  assert.ok(ids.includes('no-description'));
  assert.ok(ids.includes('no-license'));
  assert.ok(ids.includes('no-engines'));
  assert.ok(ids.includes('lifecycle-postinstall'));
  assert.ok(ids.includes('remote-dep-thing'));
});

test('detects lockfile drift and missing bin files', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo',
    version: '1.1.0',
    license: 'MIT',
    description: 'demo',
    repository: 'https://github.com/x/demo',
    engines: { node: '>=18' },
    bin: { demo: 'bin/demo.js' },
    dependencies: { leftpad: '^1.0.0' },
  });
  tmp.write('package-lock.json', { packages: { '': { version: '1.0.0', dependencies: {} } } });
  const r = checkProject(tmp.dir);
  const ids = r.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-version-drift'));
  assert.ok(ids.includes('lock-missing-leftpad'));
  assert.ok(ids.includes('missing-bin-demo'));
});

test('legacy lockfile v1 dependencies are not reported missing', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo',
    version: '1.0.0',
    license: 'MIT',
    description: 'demo',
    repository: 'https://github.com/x/demo',
    engines: { node: '>=18' },
    dependencies: { leftpad: '^1.0.0' },
    devDependencies: { tap: '^16.0.0' },
  });
  // npm 5/6 shape: no "packages" map, only top-level dependencies.
  tmp.write('package-lock.json', {
    name: 'demo',
    version: '1.0.0',
    lockfileVersion: 1,
    dependencies: { leftpad: { version: '1.0.0' }, tap: { version: '16.0.0' } },
  });
  const r = checkProject(tmp.dir);
  const ids = r.findings.map((f) => f.id);
  assert.ok(!ids.includes('lock-missing-leftpad'), ids.join(','));
  assert.ok(!ids.includes('lock-missing-tap'), ids.join(','));
});

test('pnpm and yarn lockfiles satisfy the lockfile check', (t) => {
  for (const lockfile of ['pnpm-lock.yaml', 'yarn.lock']) {
    const tmp = tempDir();
    t.after(tmp.cleanup);
    tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
    tmp.write(lockfile, 'lockfileVersion: 1\n');
    const r = checkProject(tmp.dir);
    assert.ok(!r.findings.some((f) => f.id === 'no-lockfile'), lockfile);
  }
});

test('pnpm lockfile missing dependencies are flagged', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT',
    dependencies: { present: '^1.0.0', absent: '^2.0.0' },
  });
  tmp.write('pnpm-lock.yaml', [
    'lockfileVersion: \'9.0\'',
    'importers:',
    '  .:',
    '    dependencies:',
    '      present:',
    '        specifier: ^1.0.0',
    '        version: 1.0.0',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  const ids = r.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-missing-absent'));
  assert.ok(!ids.includes('lock-missing-present'));
  assert.ok(!ids.includes('no-lockfile'));
});

test('yarn lockfile missing dependencies are flagged', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT',
    dependencies: { present: '^1.0.0', absent: '^2.0.0', '@scope/pkg': '^3.0.0' },
  });
  tmp.write('yarn.lock', [
    '# yarn lockfile v1',
    '',
    'present@^1.0.0:',
    '  version "1.0.0"',
    '',
    '"@scope/pkg@^3.0.0":',
    '  version "3.0.0"',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  const ids = r.findings.map((f) => f.id);
  assert.ok(ids.includes('lock-missing-absent'));
  assert.ok(!ids.includes('lock-missing-present'));
  assert.ok(!ids.includes('lock-missing-@scope/pkg'));
  assert.ok(!ids.includes('no-lockfile'));
});

test('flags a token in .npmrc', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0' });
  tmp.write('.npmrc', '//registry.npmjs.org/:_authToken=npm_secret');
  const r = checkProject(tmp.dir);
  assert.ok(r.findings.some((f) => f.id === 'npmrc-token' && f.severity === 'error'));
});

test('flags CI workflows that publish with a long-lived token', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
  tmp.write('.github/workflows/publish.yml', [
    'name: Publish',
    'on:',
    '  push:',
    "    tags: ['v*']",
    'permissions:',
    '  contents: read',
    'jobs:',
    '  publish:',
    '    steps:',
    '      - run: npm ci',
    '      - run: npm publish',
    '        env:',
    '          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  const finding = r.findings.find((f) => f.id === 'ci-publish-token');
  assert.ok(finding, 'expected a ci-publish-token finding');
  assert.equal(finding.severity, 'warn');
  assert.match(finding.detail, /npm v12 prefers OIDC trusted publishing/);
});

test('does not flag CI publish when OIDC trusted publishing is used', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
  tmp.write('.github/workflows/publish.yml', [
    'name: Publish',
    'on:',
    '  push:',
    "    tags: ['v*']",
    'permissions:',
    '  contents: read',
    '  id-token: write',
    'jobs:',
    '  publish:',
    '    steps:',
    '      - run: npm publish',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  assert.ok(!r.findings.some((f) => f.id === 'ci-publish-token'));
});

test('inline top-level permissions count as trusted publishing', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
  tmp.write('.github/workflows/publish.yml', [
    'name: Publish',
    'on: push',
    'permissions: { contents: read, id-token: write }',
    'jobs:',
    '  publish:',
    '    steps:',
    '      - run: npm publish',
    '        env:',
    '          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  assert.ok(!r.findings.some((f) => f.id === 'ci-publish-token'));
});

test('local file and link specs are not remote dependencies', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo',
    version: '1.0.0',
    description: 'demo',
    license: 'MIT',
    dependencies: { local: 'file:../local', linked: 'link:../linked' },
  });
  const r = checkProject(tmp.dir);
  assert.ok(!r.findings.some((f) => f.id.startsWith('remote-dep-')));
});

test('an unrelated job cannot hide a token publish job', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
  tmp.write('.github/workflows/publish.yml', [
    'name: Publish',
    'on:',
    '  push:',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  docs:',
    '    permissions:',
    '      id-token: write',
    '    steps:',
    '      - run: echo docs',
    '  publish:',
    '    steps:',
    '      - run: npm publish',
    '        env:',
    '          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  assert.ok(r.findings.some((f) => f.id === 'ci-publish-token'));
});

test('a token mention in another job is not a publish finding', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0', description: 'demo', license: 'MIT' });
  tmp.write('.github/workflows/publish.yml', [
    'name: Publish',
    'on:',
    '  push:',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  test:',
    '    steps:',
    '      - run: echo NPM_TOKEN',
    '  publish:',
    '    permissions:',
    '      id-token: write',
    '    steps:',
    '      - run: npm publish',
    '',
  ].join('\n'));
  const r = checkProject(tmp.dir);
  assert.ok(!r.findings.some((f) => f.id === 'ci-publish-token'));
});

test('a clean package has no error findings', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', {
    name: 'demo',
    version: '1.0.0',
    description: 'demo',
    license: 'MIT',
    repository: 'https://github.com/x/demo',
    engines: { node: '>=18' },
    files: ['bin'],
  });
  tmp.write('bin/demo.js', '#!/usr/bin/env node');
  tmp.write('package-lock.json', { packages: { '': { version: '1.0.0' } } });
  const r = checkProject(tmp.dir);
  assert.equal(r.summary.errors, 0);
  assert.equal(r.summary.warnings, 0);
  assert.match(formatReport(r), /No findings|Summary/);
});

test('CLI parsing and output', () => {
  assert.equal(parseArgs(['--json', '.' ]).json, true);
  assert.equal(parseArgs(['--strict']).strict, true);
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
  assert.equal(main(['--version']), 0);
  assert.equal(main(['--help']), 0);
});
