# .github

*Community health files for the [@AirshipLabs](https://github.com/airshiplabs) organization*

For more information, please see the article on [creating a default community health file for your organization](https://help.github.com/en/articles/creating-a-default-community-health-file-for-your-organization).

## Reusable checks

Call [these workflows](.github/workflows/) by full commit SHA. Use
`pull_request` for proposed changes and `push` on main. Schedule a weekly
Gitleaks run for full history. Grant each caller job `contents: read`.
The three SARIF-capable scanners also declare `actions: read` and
`security-events: write`. GitHub checks caller permissions before evaluating
upload conditions. Disable `upload_sarif` where code scanning is unavailable.
Fork PRs and Dependabot skip uploads.

| Workflow | Caller contract |
| --- | --- |
| [Zizmor](.github/workflows/reusable-zizmor.yml) | Checks workflows and local actions offline. Only the checksum-pinned version is supported. |
| [Gitleaks](.github/workflows/reusable-gitleaks.yml) | Scans PR or push commits, otherwise all refs. Redacts findings. |
| [Semgrep](.github/workflows/reusable-semgrep.yml) | Supply space-separated configs and paths. PR scans use a baseline. Findings and nonzero exits always fail. Strict mode also rejects reported warnings. |
| [File size](.github/workflows/reusable-file-token-limit.yml) | PRs use the first parent of a verified PR merge, otherwise the merge base. Pushes use the previous commit when available. Other cases check the whole tree. |
| [TLA+](.github/workflows/reusable-tla.yml) | Set `spec_paths` to whitespace-separated directories (default `specs`). Java defaults to `java_version: "21"`. Only `tla_version: "1.7.4"` is pinned and supported. |
| [TypeScript](.github/workflows/reusable-check-ts.yml) | Commit a lockfile and declare Bun or pnpm in package.json. Provide lint, format:check, typecheck, test and optionally build, tlc and e2e scripts. Enforce lint warnings in the lint script. TLC receives TLA2TOOLS_JAR. PostgreSQL 16–18 sets DATABASE_URL. |
| [Rust](.github/workflows/reusable-check-rust.yml) | Commit Cargo.lock. Provide deny.toml for the optional policy check. |
| [Swift](.github/workflows/reusable-check-swift.yml) | Provide a Swift package. Set verify_command only to trusted, fixed shell code. |
| [Agent preflight](.github/workflows/reusable-agent-loop-preflight.yml) | Call with no secrets on PRs. Pass the three named secrets only on scheduled or manual main runs. The GitHub token needs issue read and contents write for a temporary, run-specific branch. |

Run `node scripts/file-token-limit.mjs` from the repository root with Node 24
and Git 2.43+ to check the index. The default limit is 20,000 bytes. Existing
oversized text must shrink when edited. Renames count as new paths. Binary
files, links, submodules and files marked linguist-generated are excluded.
Put one glob per line in .file-token-limit.ignore or scripts/file-token-limit.ignore.
The root file takes precedence. Names match at any depth, paths start at the
repository root and a trailing slash selects a directory. Lines starting with
`#` are comments.

### TLA+ model checks

Run `node scripts/tlc-check.mjs [directory ...]` from the repository root with
Node 24 and Java. Arguments override `SPEC_PATHS` (default `specs`). Each
directory must contain at least one `.cfg` recursively and no symlinks.
Each run copies the config's directory to temporary storage. Keep modules
and their dependencies there. Both `Name.cfg` and `Name.case.cfg` use `Name.tla`.

A normal config needs exit zero and TLC's success message. A
`Name.case.violates.cfg` must produce a safety or liveness violation (exit
12 or 13). A config with a `\* expect: Invariant Safe is violated` comment
must fail with that literal message substring. Both rules apply when combined.

The runner verifies the pinned SHA-256 on download and cache hits. To use
a trusted local jar instead, set `TLA2TOOLS_JAR`. Set `TLA2TOOLS_SHA256` to
verify that file too. Without it the local override is unchecked.
