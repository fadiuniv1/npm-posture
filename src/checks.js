import fs from 'node:fs';
import path from 'node:path';

const LIFECYCLE = ['preinstall', 'install', 'postinstall'];
const REMOTE_SPEC = /^(?:git(?:\+https?|\+ssh)?|https?:\/\/|git@|github:|gitlab:|bitbucket:)/i;
const PUBLISH_STEP = /\b(?:npm|pnpm|yarn)\s+publish\b/i;
const TRUSTED_PUBLISH = /id-?token[\s:]*write|idtoken/i;
const TOKEN_SECRET = /(?:NODE_AUTH_TOKEN|NPM_TOKEN|AUTH_TOKEN|_authToken)/i;

function withoutComments(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

function workflowPermissions(workflow) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^permissions:/.test(line));
  if (start < 0) return '';
  const first = lines[start].slice(lines[start].indexOf(':') + 1).trim();
  if (first) {
    // Inline form: `permissions: { contents: read, id-token: write }`
    // (flow mappings may span lines until the braces balance).
    const inline = [first];
    let depth = (first.match(/\{/g) || []).length - (first.match(/\}/g) || []).length;
    for (let i = start + 1; depth > 0 && i < lines.length; i += 1) {
      inline.push(lines[i]);
      depth += (lines[i].match(/\{/g) || []).length - (lines[i].match(/\}/g) || []).length;
    }
    return inline.join('\n');
  }
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block.join('\n');
}

function jobBlock(lines, index) {
  let start = -1;
  for (let i = index; i >= 0; i -= 1) {
    if (/^ {2}[A-Za-z0-9_.-]+:\s*$/.test(lines[i])) {
      start = i;
      break;
    }
    if (/^\S/.test(lines[i])) break;
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_.-]+:\s*$/.test(lines[i]) || /^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function publishJobs(workflow) {
  const lines = workflow.split(/\r?\n/);
  const jobs = [];
  lines.forEach((line, index) => {
    if (!PUBLISH_STEP.test(line)) return;
    const block = jobBlock(lines, index);
    jobs.push(block === null ? workflow : block);
  });
  return jobs;
}

function pnpmRootDeps(text) {
  const deps = new Set();
  const lines = text.split(/\r?\n/);
  let inImporters = false;
  let inRoot = false;
  let section = null;
  for (const line of lines) {
    if (/^importers:\s*$/.test(line)) { inImporters = true; continue; }
    if (inImporters) {
      if (/^\S/.test(line)) break;
      if (/^ {2}\.\s*:\s*$/.test(line)) { inRoot = true; section = null; continue; }
      if (inRoot && /^ {2}\S/.test(line)) { inRoot = false; section = null; continue; }
      if (inRoot) {
        const sectionMatch = line.match(/^ {4}(dependencies|devDependencies|optionalDependencies):\s*$/);
        if (sectionMatch) { section = sectionMatch[1]; continue; }
        if (/^ {4}\S/.test(line)) { section = null; continue; }
        if (section) {
          const depMatch = line.match(/^ {6}([^:\s][^:]*):\s*$/);
          if (depMatch) deps.add(depMatch[1].replace(/^['"]|['"]$/g, ''));
        }
      }
      continue;
    }
  }
  if (deps.size === 0) {
    // lockfileVersion < 6: top-level dependency sections instead of importers.
    let topSection = null;
    for (const line of lines) {
      const sectionMatch = line.match(/^(dependencies|devDependencies|optionalDependencies):\s*$/);
      if (sectionMatch) { topSection = sectionMatch[1]; continue; }
      if (/^\S/.test(line)) { topSection = null; continue; }
      if (topSection) {
        const depMatch = line.match(/^ {2}([^:\s][^:]*):\s*$/);
        if (depMatch) deps.add(depMatch[1].replace(/^['"]|['"]$/g, ''));
      }
    }
  }
  return deps;
}

function yarnLockDeps(text) {
  const deps = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || /^\s/.test(line) || !line.endsWith(':')) continue;
    const header = line.slice(0, -1);
    for (let spec of header.split(',').map((s) => s.trim()).filter(Boolean)) {
      spec = spec.replace(/^['"]|['"]$/g, '');
      let name;
      if (spec.startsWith('@')) {
        const rangeAt = spec.indexOf('@', 1);
        name = rangeAt > 0 ? spec.slice(0, rangeAt) : spec;
      } else {
        const rangeAt = spec.indexOf('@');
        name = rangeAt > 0 ? spec.slice(0, rangeAt) : spec;
      }
      if (name) deps.add(name);
    }
  }
  return deps;
}

function tally(findings) {
  return {
    errors: findings.filter((f) => f.severity === 'error').length,
    warnings: findings.filter((f) => f.severity === 'warn').length,
    info: findings.filter((f) => f.severity === 'info').length,
  };
}

/**
 * Inspect a package directory and return structured findings.
 * No network calls, no dependencies, no execution of package code.
 */
export function checkProject(root = '.') {
  const absoluteRoot = path.resolve(root);
  const findings = [];
  const add = (id, severity, title, detail, fix) => {
    findings.push({ id, severity, title, detail, fix });
  };

  const pkgPath = path.join(absoluteRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    add('no-package-json', 'error', 'No package.json found', `Nothing to check in ${absoluteRoot}.`, 'Run this inside a Node package.');
    return { root: absoluteRoot, package: null, findings, summary: tally(findings) };
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    add('invalid-json', 'error', 'package.json is not valid JSON', error.message, 'Fix the JSON syntax and run again.');
    return { root: absoluteRoot, package: null, findings, summary: tally(findings) };
  }

  if (!pkg.name) add('no-name', 'error', 'Missing "name"', 'npm requires a package name.', 'Add a "name" field to package.json.');
  if (!pkg.version) add('no-version', 'error', 'Missing "version"', 'npm requires a version.', 'Add a "version" field, e.g. "0.1.0".');
  if (!pkg.description) add('no-description', 'warn', 'Missing "description"', 'The package page will be blank in npm search.', 'Add a one-line "description".');
  if (!pkg.license) add('no-license', 'warn', 'Missing "license"', 'Consumers cannot tell what they may do with the package.', 'Add "license": "MIT" (or your chosen license).');
  if (!pkg.repository) add('no-repository', 'warn', 'Missing "repository"', 'npm cannot link the package to its source.', 'Add a "repository" object with the GitHub URL.');
  if (!pkg.engines?.node) add('no-engines', 'warn', 'Missing "engines.node"', 'Users cannot tell which Node versions are supported.', 'Add "engines": { "node": ">=18" }.');
  if (!pkg.files && !fs.existsSync(path.join(absoluteRoot, '.npmignore'))) {
    add('no-files-field', 'info', 'No "files" or .npmignore', 'Everything not ignored by git may be published.', 'Add a "files" array to keep the tarball small.');
  }

  for (const script of LIFECYCLE) {
    if (pkg.scripts?.[script]) {
      add(`lifecycle-${script}`, 'warn', `Lifecycle script "${script}"`,
        `npm v12 defaults allowScripts to off, so this script will not run unless the user opts in.`,
        'Avoid install scripts, or document: npm approve-scripts --allow-scripts-pending');
    }
  }

  const depFields = ['dependencies', 'devDependencies', 'optionalDependencies'];
  for (const field of depFields) {
    for (const [name, spec] of Object.entries(pkg[field] || {})) {
      if (typeof spec === 'string' && REMOTE_SPEC.test(spec)) {
        add(`remote-dep-${name}`, 'warn', `Remote dependency: ${name}`,
          `${field} uses "${spec}". npm v12 defaults --allow-git and --allow-remote to none.`,
          'Publish a registry package, or document the required npm flags.');
      }
    }
  }

  const binPaths = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin || {});
  for (const [name, target] of Object.entries(binPaths)) {
    if (typeof target === 'string' && !fs.existsSync(path.join(absoluteRoot, target))) {
      add(`missing-bin-${name}`, 'error', `Missing bin file for "${name}"`, `${target} does not exist in the package.`, 'Create the file or fix the "bin" path.');
    }
  }

  if (pkg.name?.startsWith('@') && !pkg.publishConfig?.access) {
    add('scoped-access', 'warn', 'Scoped package without publishConfig.access',
      'Scoped packages default to restricted, which breaks npx for public users.',
      'Add "publishConfig": { "access": "public" }.');
  }

  const lockPath = path.join(absoluteRoot, 'package-lock.json');
  const hasAnyLockfile = [
    lockPath,
    path.join(absoluteRoot, 'pnpm-lock.yaml'),
    path.join(absoluteRoot, 'yarn.lock'),
  ].some((candidate) => fs.existsSync(candidate));
  if (!hasAnyLockfile) {
    add('no-lockfile', 'info', 'No lockfile found', 'Reproducible installs need a committed lockfile (package-lock.json, pnpm-lock.yaml, or yarn.lock).', 'Run your package manager install and commit the lockfile.');
  } else if (fs.existsSync(lockPath)) {
    let lock;
    try {
      lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      // lockfileVersion 1 (npm 5/6) has no packages[""]; the root deps live
      // under top-level "dependencies" and cover dev/optional too.
      const legacyDeps = lock.dependencies;
      const rootEntry = lock.packages?.[''] || (legacyDeps
        ? {
          version: lock.version,
          dependencies: legacyDeps,
          devDependencies: legacyDeps,
          optionalDependencies: legacyDeps,
        }
        : {});
      if (pkg.version && rootEntry.version && pkg.version !== rootEntry.version) {
        add('lock-version-drift', 'warn', 'Lockfile version drift',
          `package.json is ${pkg.version}, lockfile is ${rootEntry.version}.`,
          'Run npm install to update the lockfile.');
      }
      for (const field of depFields) {
        for (const name of Object.keys(pkg[field] || {})) {
          if (!(name in (rootEntry[field] || {}))) {
            add(`lock-missing-${name}`, 'warn', `Lockfile missing ${name}`,
              `${name} is in ${field} but not in the lockfile root entry.`,
              'Run npm install to sync the lockfile.');
          }
        }
      }
    } catch (error) {
      add('invalid-lockfile', 'warn', 'package-lock.json is not valid JSON', error.message, 'Regenerate the lockfile with npm install.');
    }
  } else if (fs.existsSync(path.join(absoluteRoot, 'pnpm-lock.yaml'))) {
    try {
      const pnpmDeps = pnpmRootDeps(fs.readFileSync(path.join(absoluteRoot, 'pnpm-lock.yaml'), 'utf8'));
      for (const field of depFields) {
        for (const name of Object.keys(pkg[field] || {})) {
          if (!pnpmDeps.has(name)) {
            add(`lock-missing-${name}`, 'warn', `Lockfile missing ${name}`,
              `${name} is in ${field} but not in the pnpm-lock.yaml root importer.`,
              'Run pnpm install to sync the lockfile.');
          }
        }
      }
    } catch (error) {
      add('invalid-lockfile', 'warn', 'pnpm-lock.yaml could not be read', error.message, 'Regenerate the lockfile with pnpm install.');
    }
  } else if (fs.existsSync(path.join(absoluteRoot, 'yarn.lock'))) {
    try {
      const yarnDeps = yarnLockDeps(fs.readFileSync(path.join(absoluteRoot, 'yarn.lock'), 'utf8'));
      for (const field of depFields) {
        for (const name of Object.keys(pkg[field] || {})) {
          if (!yarnDeps.has(name)) {
            add(`lock-missing-${name}`, 'warn', `Lockfile missing ${name}`,
              `${name} is in ${field} but not in yarn.lock.`,
              'Run yarn install to sync the lockfile.');
          }
        }
      }
    } catch (error) {
      add('invalid-lockfile', 'warn', 'yarn.lock could not be read', error.message, 'Regenerate the lockfile with yarn install.');
    }
  }

  const npmrcPath = path.join(absoluteRoot, '.npmrc');
  if (fs.existsSync(npmrcPath)) {
    const contents = fs.readFileSync(npmrcPath, 'utf8');
    if (/_authToken\s*=/.test(contents)) {
      add('npmrc-token', 'error', 'Auth token in local .npmrc',
        'A registry token in the repo directory can be committed by accident.',
        'Remove the token from .npmrc and use a user-level ~/.npmrc instead.');
    }
  }

  const workflowsDir = path.join(absoluteRoot, '.github', 'workflows');
  let workflowFiles = [];
  try {
    if (fs.existsSync(workflowsDir) && fs.statSync(workflowsDir).isDirectory()) {
      workflowFiles = fs.readdirSync(workflowsDir)
        .filter((name) => /\.(ya?ml)$/i.test(name))
        .map((name) => path.join(workflowsDir, name))
        .sort();
    }
  } catch {
    workflowFiles = [];
  }
  for (const workflowPath of workflowFiles) {
    const workflowRel = path.relative(absoluteRoot, workflowPath).split(path.sep).join('/');
    let workflow;
    try {
      workflow = fs.readFileSync(workflowPath, 'utf8');
    } catch {
      continue;
    }
    const publishBlocks = publishJobs(withoutComments(workflow));
    if (publishBlocks.length === 0) continue;
    const workflowTrusted = TRUSTED_PUBLISH.test(workflowPermissions(withoutComments(workflow)));
    const flagged = publishBlocks.some(
      (block) => !workflowTrusted && !TRUSTED_PUBLISH.test(block) && TOKEN_SECRET.test(block)
    );
    if (!flagged) continue;
    add('ci-publish-token', 'warn', `CI publish in ${workflowRel}`,
      `${workflowRel} publishes with a long-lived npm token. npm v12 prefers OIDC trusted publishing over static tokens.`,
      'Switch the publish job to npm trusted publishing (permissions: id-token: write) and remove the token secret.');
  }

  const order = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.id.localeCompare(b.id));
  return { root: absoluteRoot, package: pkg, findings, summary: tally(findings) };
}
