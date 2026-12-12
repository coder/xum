#!/usr/bin/env bash
# CI unit-test runner (moved out of .github/workflows/pr.yml so the workflow stays
# declarative and the logic is runnable locally via `make test-unit-ci`).
#
# Sharding: CI fans the unit suite out across SHARD_TOTAL runners. A single
# `bun test --max-concurrency=1` process over every file was the CI critical path
# (~15 min on the 16-core runner while the rest of the pipeline finished in ~11),
# so each shard runs a time-balanced slice of the files in its own process.
#
# Usage: SHARD_INDEX=<1..N> SHARD_TOTAL=<N> ./scripts/test-unit-ci.sh [--list | --list-all | --list-no-coverage]
#        (defaults to 1/1, i.e. the whole suite in one shard)
#        --list      prints this shard's shared-process files
#        --list-all  prints every file this lane runs (isolated, tooling and shared)
#                    across all shards; consumed by scripts/check-test-routing.sh
#        --list-no-coverage  prints the isolated files that run without coverage;
#                    consumed by scripts/mutate/check.ts
#        --list-isolated  prints every isolated file (they each need their own process);
#                    consumed by `make test-unit`
set -euo pipefail

mode="${1:-}"
if [[ "$mode" == "--list-all" || "$mode" == "--list-no-coverage" || "$mode" == "--list-isolated" ]]; then
  SHARD_INDEX=1
  SHARD_TOTAL=1
fi

SHARD_INDEX="${SHARD_INDEX:-1}"
SHARD_TOTAL="${SHARD_TOTAL:-1}"
if ! [[ "$SHARD_INDEX" =~ ^[0-9]+$ && "$SHARD_TOTAL" =~ ^[0-9]+$ ]] \
  || ((SHARD_TOTAL < 1 || SHARD_INDEX < 1 || SHARD_INDEX > SHARD_TOTAL)); then
  echo "Invalid shard ${SHARD_INDEX}/${SHARD_TOTAL}" >&2
  exit 2
fi

# Each isolated file writes its own LCOV report (see the isolated loop below), so the
# CRAP gate scores its sources. A `no-coverage:` prefix marks a file that is isolated
# because Bun coverage crashes or breaks it: that file runs without coverage. The
# QuickJS group is marked as a whole, except WorkflowRunner.test.ts and
# quickjsRuntime.test.ts, which pass under coverage: sandboxHostService and hookService
# joined it as QuickJS-heavy suites, and router.test.ts has sat under its coverage
# comment since the list began, with no other recorded reason.
isolated_unit_tests=(
  # QuickJS-heavy tests can crash or lose runtime callbacks under Bun coverage
  # when sharing the monolithic process; keep them in fresh isolated processes.
  # WorkflowRunner.test.ts passes under Bun 1.4.3 coverage in its own process, so it
  # keeps coverage and the CRAP gate can score WorkflowRunner.ts.
  src/node/services/workflows/WorkflowRunner.test.ts
  # The evaluate() lifecycle suites run a QuickJS workflow per case (~40 runtimes);
  # the shared process segfaulted Bun twice on the same head with them included.
  no-coverage:src/node/services/workflows/WorkflowRunner.evaluate.test.ts
  no-coverage:src/node/services/workflows/WorkflowService.evaluate.test.ts
  # Isolated like the QuickJS suites above, but with coverage: it passes under
  # Bun 1.4.3 coverage, so the CRAP gate can score quickjsRuntime.ts.
  src/node/services/ptc/quickjsRuntime.test.ts
  no-coverage:src/node/services/tools/code_execution.test.ts
  # This suite also creates QuickJS runtimes. Shared coverage can trap during startup.
  no-coverage:src/node/services/tools/code_execution.integration.test.ts
  no-coverage:src/node/services/sandbox/sandboxHostService.test.ts
  no-coverage:src/node/services/agentPlugins/hookService.test.ts
  no-coverage:src/node/orpc/router.test.ts
  # In the shared monolithic process on CI runners this file can enter an
  # infinite 'Maximum update depth exceeded' render loop (timing/coverage
  # sensitive; also seen on main and sibling branches) that spews ~1GB of
  # warnings until the 15-minute job timeout. Passes reliably in isolation
  # and could not be reproduced locally even with the exact CI file order,
  # bun version, and coverage flags.
  no-coverage:src/browser/components/CommandPalette/CommandPalette.prompt.test.tsx
  # Its tooltip test asserts Radix portal content, and Radix tooltip module
  # state binds to the first document that mounted a TooltipProvider in the
  # process — any earlier test file rendering a tooltip (raw happy-dom swap
  # or installDom alike) makes the portal land in a stale document. Verified
  # order-dependent on origin/main; only reliable in its own process.
  src/browser/features/RightSidebar/Memory/MemoryTab.test.tsx
  # Its "last prompt" popup tests fail when any earlier test file in the
  # shared process evaluated UI modules without a DOM installed (Radix's
  # use-layout-effect binds to `globalThis.document` at module eval, so a
  # DOM-less first import caches the broken no-op mode process-wide).
  # Verified order-dependent on origin/main via a two-file repro; only
  # reliable in its own process. Took the merge queue down on 2026-08-29
  # when runner file enumeration order changed.
  src/browser/components/ChatPane/WorkspaceFooterBar.test.tsx
  # Its lazy-import test counts calls of a mock.module factory for the heartbeat
  # modal. When an earlier file in the shared process (AgentListItem.test.tsx)
  # already imported that module, Bun runs the factory at registration, so the
  # count is 1 before the menu opens. The shard split decides whether such a
  # file runs first: when it was balanced by size, a PR that only added Node
  # tests moved AgentListItem.test.tsx into the same shard and failed the
  # merge queue (#7029, #7031). Verified on origin/main with a two-file run.
  src/browser/components/WorkspaceMenuBar/WorkspaceMenuBar.test.tsx
  # Post-login catalog refreshes can outlive their test and hit a later global fetch mock,
  # making catalog-call assertions order-dependent in the shared process.
  src/node/services/coderOauthService.test.ts
  # Asserts that forced full GCs collect a WeakRef target. In the shared process,
  # other suites' state or conservative stack scanning can keep it alive: it failed
  # 3 of 3 CI runs once the size-balanced split moved it into a different shard
  # (#7057), and in a merge group whose tree passed PR CI (#7061), but passes alone.
  # Coverage stays on: the failures were in coverage processes, and it passes in
  # its own one.
  src/node/services/agentSession.preparationRetention.test.ts
  # Loads the native sharp/libvips addon into the test process. In the shared
  # coverage process Bun hit an allocator panic ("pas panic: deallocation did
  # fail", exit 133) as this file started on main run 35782976621, with zero
  # failing assertions; isolation gets it the signal-exit retry below.
  no-coverage:src/node/services/mcpIconDecodeClient.test.ts
  # Guards the DOM harness itself by deliberately poisoning process globals
  # (document/window set to undefined, a replaced baseline window), which would
  # perturb later suites in a shared process.
  ./tests/ui/domIsolation.test.ts
)
# Strip the marker so every later use of isolated_unit_tests sees plain paths, and
# record it per index, so the coverage choice cannot drift from the list.
isolated_coverage=()
for i in "${!isolated_unit_tests[@]}"; do
  if [[ "${isolated_unit_tests[$i]}" == no-coverage:* ]]; then
    isolated_unit_tests[i]=${isolated_unit_tests[$i]#no-coverage:}
    isolated_coverage[i]=0
  else
    isolated_coverage[i]=1
  fi
done

# One process per file rather than one shared isolated process. Sharing it still
# segfaults Bun on the runner (exit 132, "Bun has crashed", zero failing assertions)
# while leaving the file transition as the only suspect, and these files are already
# here because they do not survive sharing a process.
# Bun can also crash at teardown after every test passed (e.g. exit 132).
# Retry only signal exits (>= 128); genuine test failures exit 1.
# Isolated files are spread round-robin across shards.
# The shared-process shards use the same retry: a shard hit "Bun has crashed" (exit 132,
# segfault) with no failing assertion on PR #4351, just as the isolated files do.
#
# Stall watchdog (#4957): a merge-queue shard printed nothing for 17 minutes in the
# middle of src/node/orpc/server.test.ts until GitHub cancelled the step. Bun's own
# per-test timeout never fired. It does fire for a pending promise, so the process
# itself was stuck (a blocked JS thread or a native hang), and `bun test --timeout`
# cannot catch that. Healthy shards never go quiet for longer than their slowest
# single test (~11 s in CI), so BUN_TEST_STALL_SECS of silence means a hang: name the
# file and last test, dump the process state for diagnosis, and SIGKILL it (with any
# children, which the stuck process cannot tear down itself) so the
# signal-exit retry below handles it like a crash.
BUN_TEST_STALL_SECS="${BUN_TEST_STALL_SECS:-180}"
# Stop each process before listing its children so none can fork or be reparented
# away mid-walk, then kill the subtree bottom-up. A process group would also work,
# but job control would detach Bun from the terminal's Ctrl-C for local runs.
kill_process_tree() {
  local child
  kill -STOP "$1" 2>/dev/null || true
  for child in $(pgrep -P "$1" || true); do
    kill_process_tree "$child"
  done
  kill -KILL "$1" 2>/dev/null || true
}
bun_test_with_stall_watchdog() {
  local out pid size last_size=-1 quiet=0 exit_code=0
  out=$(mktemp)
  bun test --max-concurrency=1 "$@" > >(tee "$out") 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    size=$(wc -c <"$out")
    if [[ "$size" -ne "$last_size" ]]; then
      last_size=$size
      quiet=0
      continue
    fi
    quiet=$((quiet + 1))
    if ((quiet >= BUN_TEST_STALL_SECS)); then
      echo "::error::bun test printed nothing for ${BUN_TEST_STALL_SECS}s; killing it (pid $pid). Last file and output:"
      grep -E '^(##\[group\])?[^ ]+\.test\.tsx?:$' "$out" | tail -n 1 || true
      tail -n 2 "$out"
      if [[ -r "/proc/$pid/status" ]]; then
        # Distinguishes a busy JS thread (State R, CPU ticks rising) from a deadlock
        # (State S, threads parked in futex_wait) or memory pressure.
        grep -E '^(State|VmRSS|Threads):' "/proc/$pid/status" || true
        echo "utime+stime ticks: $(awk '{print $14 + $15}' "/proc/$pid/stat")"
        sleep 2
        echo "utime+stime ticks after 2s: $(awk '{print $14 + $15}' "/proc/$pid/stat")"
        echo "thread wait channels:"
        for task in /proc/"$pid"/task/*; do
          cat "$task/wchan" 2>/dev/null || true
          echo
        done | sort | uniq -c
        free -m || true
      fi
      kill_process_tree "$pid"
      break
    fi
  done
  wait "$pid" || exit_code=$?
  rm -f "$out"
  return "$exit_code"
}

# Root of every LCOV report this lane writes. scripts/test-unit-ci.test.ts runs this
# script from inside the tooling run, so it points the nested run elsewhere: a
# nested run on the default root would delete the outer run's reports.
UNIT_COVERAGE_DIR="${UNIT_COVERAGE_DIR:-coverage}"

# Usage: bun_test_retrying_crashes <label> <coverage dir, or "" for none> <bun test args>...
# With a coverage dir, each attempt writes <dir>/lcov.info. The last attempt runs
# without coverage: a Bun crash under coverage must not fail a required job, and the
# cost is only that run's missing report. Each attempt first removes the report of a
# crashed earlier attempt, so a shard never uploads a partial one.
bun_test_retrying_crashes() {
  local label=$1 coverage_dir=$2 attempt exit_code
  local coverage_args=()
  shift 2
  for attempt in 1 2 3; do
    exit_code=0
    coverage_args=()
    if [[ -n "$coverage_dir" ]]; then
      rm -f "$coverage_dir/lcov.info" "$coverage_dir/ran-without-coverage.txt"
      if ((attempt < 3)); then
        coverage_args=(--coverage --coverage-reporter=lcov "--coverage-dir=$coverage_dir")
      else
        echo "::warning::bun crashed twice under coverage on $label; the last attempt runs without coverage"
        # Quality / CRAP reads this marker (scripts/crap/ci.ts, RAN_WITHOUT_COVERAGE):
        # the shard's coverage is incomplete, so coverage-based findings only warn.
        mkdir -p "$coverage_dir"
        printf '%s\n' "$label" >"$coverage_dir/ran-without-coverage.txt"
      fi
    fi
    # The ${a[@]+...} form expands an empty array under `set -u` on Bash 3.2 (macOS).
    bun_test_with_stall_watchdog ${coverage_args[@]+"${coverage_args[@]}"} "$@" || exit_code=$?
    if [[ "$exit_code" -eq 0 ]]; then
      return 0
    fi
    if [[ "$exit_code" -lt 128 || "$attempt" -eq 3 ]]; then
      exit "$exit_code"
    fi
    echo "bun crashed (exit $exit_code) on $label, retrying (attempt $attempt of 3)..."
  done
}

for i in "${!isolated_unit_tests[@]}"; do
  [[ -z "$mode" ]] || break
  ((i % SHARD_TOTAL == SHARD_INDEX - 1)) || continue
  coverage_dir=""
  ((isolated_coverage[i] == 0)) || coverage_dir="$UNIT_COVERAGE_DIR/isolated/$i"
  bun_test_retrying_crashes "${isolated_unit_tests[$i]}" "$coverage_dir" "${isolated_unit_tests[$i]}"
done

# Derive the exclusions from isolated_unit_tests so the two lists cannot
# drift. A hand-maintained duplicate list previously desynced: the QuickJS-heavy
# sandboxHostService.test.ts ran a second time inside this shared coverage
# process and segfaulted Bun mid-suite (merge-queue runs 32666269009 and
# 32667158072), kicking a fully green PR out of the queue.
find_excludes=()
for isolated_unit_test in "${isolated_unit_tests[@]}"; do
  find_excludes+=(! -path "$isolated_unit_test")
done

# Bun-run test trees outside src/ (Jest ignores them, see jest.config.js): Storybook
# policy tests, the VS Code extension's pure helpers (incl. the webview oRPC allowlist
# guard) and tooling tests under scripts/. check-startup-imports.test.ts and
# check-test-seam-comments.test.ts are excluded because their static-check make
# targets run them right before the guard itself; crap/check.test.ts and
# crap/agentGate.test.ts need uv (make test-crap-scripts runs them), as do
# dry/check.test.ts and mutate/check.test.ts (make test-dry-scripts and
# test-mutate-scripts); orpcConnection.integration.test.ts
# needs a live xum server (see scripts/check-test-routing.sh for every file run
# outside this lane).
#
# Paths outside bunfig's `root = "src"` need a ./ prefix (here and in
# isolated_unit_tests): without it `bun test` treats them as name filters over src/
# and runs nothing. They run in one extra process on shard 1, never inside the shared
# src shards: a single ./ path switches `bun test` from filter mode (files run in
# bun's own traversal order) to path mode (argument order), which reorders the whole
# shard and exposed order-dependent module mocks that the usual order hides.
tooling_roots=(./tests/ui/storybook ./tests/bugbash ./tests/stories ./vscode/src ./scripts)
tooling_files=()
while IFS= read -r tooling_file; do
  tooling_files+=("$tooling_file")
done < <(
  find "${tooling_roots[@]}" -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) \
    ! -path ./scripts/check-startup-imports.test.ts \
    ! -path ./scripts/check-test-seam-comments.test.ts \
    ! -path ./scripts/crap/check.test.ts \
    ! -path ./scripts/crap/agentGate.test.ts \
    ! -path ./scripts/dry/check.test.ts \
    ! -path ./scripts/mutate/check.test.ts \
    ! -path ./vscode/src/api/orpcConnection.integration.test.ts \
    "${find_excludes[@]}" | LC_ALL=C sort
)
if [[ -z "$mode" ]] && ((SHARD_INDEX == 1 && ${#tooling_files[@]} > 0)); then
  bun_test_retrying_crashes "tooling tests" "$UNIT_COVERAGE_DIR/tooling" "${tooling_files[@]}"
fi

# Deterministic split, balanced on the slow files. scripts/test-unit-timings.tsv lists
# the seconds each slow file took in CI. Those that run outside the shared process count
# first, as load on the shard that runs them (the isolated files and shard 1's tooling
# tests); then the shared ones, slowest first, each go to the currently lightest shard.
# Every other file goes to the shard its path hashes to, so a file that is added or
# removed moves no other file. With one balanced order over all files, each new test
# file moved hundreds of others to a different shard, and suites that only pass apart
# met in one process (see the #7029 and #7057 entries above).
# Every shard computes the same assignment, so the union of shards is exactly the full
# suite. Kept portable to macOS (Bash 3.2 has no mapfile; BSD find has no -printf) so
# shards reproduce locally; LC_ALL=C keeps the order and the hash identical across
# machines.
# A command substitution, not a process substitution: a step that fails here (an
# unreadable timings file) must fail the shard, not leave it with no files to run.
shard_files=$(
  {
    for i in "${!isolated_unit_tests[@]}"; do
      printf '%s\t%s\n' "$((i % SHARD_TOTAL + 1))" "${isolated_unit_tests[$i]}"
    done
    ((${#tooling_files[@]} == 0)) || printf '1\t%s\n' "${tooling_files[@]}"
    find src -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) "${find_excludes[@]}" \
      | sed $'s/^/0\t/'
  } \
    | awk -F '\t' -v OFS='\t' '
      FILENAME != "-" { if ($0 !~ /^#/) seconds[$2] = $1; next }
      {
        file = $2
        sub(/^\.\//, "", file)
        print $1, seconds[file], $2
      }' scripts/test-unit-timings.tsv - \
    | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2nr -k3,3 \
    | LC_ALL=C awk -F '\t' -v total="$SHARD_TOTAL" -v shard="$SHARD_INDEX" '
      BEGIN { for (i = 32; i < 127; i++) code[sprintf("%c", i)] = i }
      $1 > 0 { load[$1] += $2; next }
      $2 == "" {
        hash = 0
        for (i = 1; i <= length($3); i++) hash = (hash * 31 + code[substr($3, i, 1)]) % 1000003
        best = hash % total + 1
      }
      $2 != "" {
        best = 1
        for (s = 2; s <= total; s++) if (load[s] < load[best]) best = s
        load[best] += $2
      }
      best == shard { print $3 }'
)
unit_files=()
while IFS= read -r unit_file; do
  [[ -z "$unit_file" ]] || unit_files+=("$unit_file")
done <<<"$shard_files"

# --list prints this shard's shared-process files, e.g. to reproduce a shard locally.
if [[ "$mode" == "--list" ]]; then
  if ((${#unit_files[@]} > 0)); then
    printf '%s\n' "${unit_files[@]}"
  fi
  exit 0
fi
if [[ "$mode" == "--list-all" ]]; then
  printf '%s\n' "${isolated_unit_tests[@]}" "${tooling_files[@]}" "${unit_files[@]}"
  exit 0
fi
if [[ "$mode" == "--list-isolated" ]]; then
  printf '%s\n' "${isolated_unit_tests[@]}"
  exit 0
fi
if [[ "$mode" == "--list-no-coverage" ]]; then
  for i in "${!isolated_unit_tests[@]}"; do
    if ((isolated_coverage[i] == 0)); then
      printf '%s\n' "${isolated_unit_tests[$i]}"
    fi
  done
  exit 0
fi

echo "Unit shard ${SHARD_INDEX}/${SHARD_TOTAL}: ${#unit_files[@]} shared-process files"
if ((${#unit_files[@]} == 0)); then
  exit 0
fi
bun_test_retrying_crashes "unit shard ${SHARD_INDEX}/${SHARD_TOTAL}" "$UNIT_COVERAGE_DIR" "${unit_files[@]}"
