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

test('flags a token in .npmrc', (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  tmp.write('package.json', { name: 'demo', version: '1.0.0' });
  tmp.write('.npmrc', '//registry.npmjs.org/:_authToken=npm_secret');
  const r = checkProject(tmp.dir);
  assert.ok(r.findings.some((f) => f.id === 'npmrc-token' && f.severity === 'error'));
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
