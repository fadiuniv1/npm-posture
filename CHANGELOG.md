# Changelog

## [Unreleased]

### Fixed

- e2e tests resolve the CLI path with `fileURLToPath`, so they pass on Windows
  checkouts whose path contains spaces.
- Legacy `package-lock.json` v1 root dependencies are no longer reported as
  missing.

## [0.2.0] - 2026-12-03

### Added

- CI workflow check: flags publish jobs that use a long-lived npm token
  (`NODE_AUTH_TOKEN`, `NPM_TOKEN`, `_authToken`) instead of npm OIDC trusted
  publishing. Clean workflows using `permissions: id-token: write` are not
  flagged.

### Changed

- Version bumped to 0.2.0.

## [0.1.0] - 2026-11-26

### Added

- First release.
- Metadata checks (name, version, description, license, repository, engines).
- npm v12 install-default checks for lifecycle scripts and remote dependencies.
- Lockfile drift and missing-bin checks.
- Detection of auth tokens in a local `.npmrc`.
- Text and JSON output, `--strict` mode, and a Node test suite.
