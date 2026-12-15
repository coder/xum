#!/usr/bin/env bash
# The tear model tests (every *.tear.ts), 200 seeded trials each, as `make test-tear` and CI's
# Test / Tear run them. TEAR_SHARD=<i>/<n> runs the i-th of n shares, which deal the files by
# their sorted paths (the 1st, (n+1)-th, ... file to share 1), so CI can split them over jobs:
# tear 0.3.1 has no shard option. A share with no file runs nothing, because `tear test` with no
# file would run every test it finds under the directory. --host-stderr shows what a test's
# process writes, such as the line history.tear.ts prints as it exits. Arguments go on to
# `tear test`.
set -euo pipefail
tear=${TEAR:-node_modules/.bin/tear}

files=()
while IFS= read -r file; do files+=("$file"); done < <(
  git ls-files --cached --others --exclude-standard -- '*.tear.ts' | LC_ALL=C sort
)

if [[ -n ${TEAR_SHARD:-} ]]; then
  if [[ ! $TEAR_SHARD =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || ((BASH_REMATCH[1] > BASH_REMATCH[2])); then
    echo "test-tear: TEAR_SHARD is <i>/<n> with 1 <= i <= n, not '$TEAR_SHARD'" >&2
    exit 2
  fi
  share=${BASH_REMATCH[1]} shares=${BASH_REMATCH[2]} dealt=()
  for ((k = share - 1; k < ${#files[@]}; k += shares)); do dealt+=("${files[k]}"); done
  files=()
  ((${#dealt[@]} == 0)) || files=("${dealt[@]}")
fi

if ((${#files[@]} == 0)); then
  echo "test-tear: share ${TEAR_SHARD:-} holds no tear file"
  exit 0
fi
exec "$tear" test "${files[@]}" --runs 200 --host-stderr "$@"
