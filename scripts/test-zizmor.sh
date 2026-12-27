#!/bin/sh
# Exercise Git's installed hook in a linked worktree.
set -eu
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null
git clone -q --shared --no-checkout "$root" "$tmp/repo"
git -C "$tmp/repo" worktree add -q --detach --no-checkout "$tmp/linked" HEAD
cd "$tmp/linked"
mkdir -p .githooks scripts
cp "$root/.githooks/pre-commit" .githooks/
cp "$root/scripts/check-zizmor.sh" "$root/scripts/install-git-hooks.sh" scripts/

# Installation must not replace a custom path or hide an existing hook.
git config core.hooksPath custom
if scripts/install-git-hooks.sh 2>"$tmp/error"; then exit 1; fi
[ "$(git config core.hooksPath)" = custom ]
git config --unset core.hooksPath
prior="$tmp/repo/.git/hooks/pre-push"
mkdir -p "$tmp/repo/.git/hooks"
touch "$prior"
chmod +x "$prior"
if scripts/install-git-hooks.sh 2>"$tmp/error"; then exit 1; fi
chmod -x "$prior"
(cd "$tmp" && linked/scripts/install-git-hooks.sh)
scripts/install-git-hooks.sh
[ "$(git -C "$tmp/repo" config --local core.hooksPath)" = .githooks ]

# Give this disposable clone its own signing key and verify the clean commit.
export GIT_AUTHOR_NAME=Test GIT_COMMITTER_NAME=Test
export GIT_AUTHOR_EMAIL=test.invalid GIT_COMMITTER_EMAIL=test.invalid
ssh-keygen -q -t ed25519 -N '' -f "$tmp/key"
printf 'test.invalid %s\n' "$(cat "$tmp/key.pub")" > "$tmp/signers"
git config user.signingkey "$tmp/key"
git config gpg.format ssh
git config gpg.ssh.allowedSignersFile "$tmp/signers"
git config commit.gpgsign true

git restore --source=HEAD --staged --worktree -- .github/workflows
echo ok > note.txt
git add note.txt
expect_skip() {
  PATH=/usr/bin:/bin git hook run pre-commit >"$tmp/output" 2>&1
  [ ! -s "$tmp/output" ] || { cat "$tmp/output" >&2; exit 1; }
}
expect_skip
[ "$(git config --get commit.gpgsign)" = true ]
git commit -qS -m 'test: stage an ordinary file'
git log -1 --show-signature
git verify-commit HEAD
git rm -qr .github/workflows
expect_skip

mkdir -p .github/workflows
file=.github/workflows/example.yml
workflow() {
  cat > "$file" <<YAML
name: Example
on: $1
permissions: {}
jobs:
  example:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
YAML
}
workflow push
git add "$file"
if [ "${CI:-}" = true ] && ! command -v zizmor >/dev/null 2>&1 &&
   [ ! -x /opt/homebrew/bin/zizmor ] && [ ! -x /usr/local/bin/zizmor ]; then
  # The unit runner lacks zizmor. The hook must still reject workflow edits.
  result=0
  git hook run pre-commit || result=$?
  [ "$result" -eq 127 ] || exit 1
  echo "Scanner fixtures require zizmor in the unit job" >&2
  exit 77
fi
git hook run pre-commit

workflow pull_request_target
git add "$file"
workflow push
if git commit -qS -m 'test: reject a dangerous trigger' >"$tmp/report" 2>&1; then
  echo "Git accepted the unsafe staged workflow" >&2
  exit 1
fi
grep -q 'dangerous-triggers' "$tmp/report" || { cat "$tmp/report" >&2; exit 1; }
