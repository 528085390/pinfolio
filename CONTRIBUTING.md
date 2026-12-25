# Contributing to pinfolio

pinfolio is a single-user application. Keep the core self-hostable in one Node process with SQLite. Avoid introducing mandatory hosted services, extra daemons, queues, plugin systems or multi-user accounts.

## Before you start

Open an issue for substantial changes. Never commit real data, credentials, private paths or screenshots of personal content.

## Development setup

Follow the [environment, build and isolated test guide](tests/README.md). Read the [code map](docs/code-map.md) and [architecture constraints](docs/architecture.md) before changing a module. Keep pure logic independent of the database and network.

## Documentation sync

Use the [ownership table and checklist](docs/README.md) to choose the authoritative guide. Include the code anchor, updated guide or reason for no documentation impact, and check results in the PR. Keep English summaries linked to their canonical guide. Record new pitfalls with a stable number, version and link to the current rule in the [case log](docs/pitfalls.md).

## Pull requests

- One topic per PR. Describe what changed, why, and the commands you ran.
- CI must be green: typecheck, unit tests, build and the `ci` e2e group.
- New behaviour needs a test; a bug fix needs a test that fails before it and passes after.
- Commit messages: **English**, conventional-commit prefix when it fits (`fix:`, `feat:`, `docs:`, `chore:`).
  Keep the first line under ~70 characters; put the reasoning in the body.
- Large formatting-only diffs make review harder — split them out.

## Reporting bugs

Use the bug report template. Include the revision, deployment mode, relevant integrations, reproduction steps and redacted logs. Report security issues through the [private channel](SECURITY.md).

## License

pinfolio is licensed under the GNU AGPL-3.0-or-later. By contributing you agree that your contribution
is licensed under the same terms.
