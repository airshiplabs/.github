# Airship Labs community files

This repository is public. Keep private account details and credentials out of
examples, logs and commits. See [SECURITY.md](SECURITY.md) for reporting.

- Edit the organization profile in `profile/README.md` and the default pull
  request template in `.github/pull_request_template.md`.
- Preserve existing inputs and secrets when changing reusable workflows.
  Pin actions to full commit SHAs and disable checkout credential persistence.
- Keep project updates out of tests. Use fixtures for the scripts in `scripts/`.
  Running the sync scripts directly can change issues and project fields.

Run `python3 scripts/check.py` with Node 24 and actionlint 1.7.12 installed.
It lints workflows, checks JavaScript syntax and runs `node --test scripts/*.test.mjs`.
