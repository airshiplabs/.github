#!/bin/sh
# Exercise the index without changing this checkout or creating test commits.
set -eu
check="$(git rev-parse --show-toplevel)/scripts/check-zizmor.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q --shared --no-checkout . "$tmp/repo"
cd "$tmp/repo"
git restore --source=HEAD --staged --worktree -- .github/workflows
echo ok > note.txt
git add note.txt
PATH=/usr/bin:/bin "$check" --staged

git rm -qr .github/workflows
PATH=/usr/bin:/bin "$check" --staged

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
  "$check" --staged || result=$?
  [ "$result" -eq 127 ] || exit 1
  echo "Scanner fixtures require zizmor in the unit job" >&2
  exit 77
fi
"$check" --staged

workflow pull_request_target
git add "$file"
workflow push
if "$check" --staged > "$tmp/report" 2>&1; then
  echo "The unstaged fix masked a staged finding" >&2
  exit 1
fi
grep -q 'dangerous-triggers' "$tmp/report" || { cat "$tmp/report" >&2; exit 1; }
