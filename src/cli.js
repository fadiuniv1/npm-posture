import { createRequire } from 'node:module';
import { checkProject } from './checks.js';

const require = createRequire(import.meta.url);
const VERSION = require('../package.json').version;

const HELP = `npm-posture — check if your package is ready for npm v12

Usage:
  npm-posture [path] [options]

Options:
  --json              Machine-readable output
  --strict            Exit non-zero for warnings too
  -v, --version       Print version
  -h, --help          Show help

Checks package metadata, lifecycle scripts, remote dependencies, bin paths,
lockfile drift, publish settings, CI publish configuration and accidental auth
tokens. No network calls.

Examples:
  npm-posture .
  npm-posture ./packages/core --strict
  npm-posture . --json > posture.json
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const options = { path: '.', json: false, strict: false, help: false, version: false };
  const positional = [];
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '-v' || arg === '--version') options.version = true;
    else if (arg.startsWith('-')) throw new UsageError(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length > 1) throw new UsageError(`Expected at most one path, got: ${positional.join(', ')}`);
  if (positional.length === 1) options.path = positional[0];
  return options;
}

const LABEL = { error: 'ERROR', warn: 'WARN ', info: 'INFO ' };

export function formatReport(result) {
  const lines = [`npm-posture: ${result.root}`, ''];
  if (result.findings.length === 0) {
    lines.push('No findings. Package looks ready.');
    return `${lines.join('\n')}\n`;
  }
  for (const finding of result.findings) {
    lines.push(`[${LABEL[finding.severity]}] ${finding.title}`);
    lines.push(`         ${finding.detail}`);
    lines.push(`         fix: ${finding.fix}`);
    lines.push('');
  }
  lines.push(`Summary: ${result.summary.errors} error(s), ${result.summary.warnings} warning(s), ${result.summary.info} info.`);
  return `${lines.join('\n')}\n`;
}

export function main(argv = []) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`npm-posture: ${error.message}\n\n${HELP}`);
    return 2;
  }

  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  try {
    const result = checkProject(options.path);
    process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatReport(result));
    if (result.summary.errors > 0) return 1;
    if (options.strict && result.summary.warnings > 0) return 1;
    return 0;
  } catch (error) {
    process.stderr.write(`npm-posture: ${error.message}\n`);
    return 1;
  }
}
