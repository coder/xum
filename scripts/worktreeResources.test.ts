import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runScript, SPAWNING_TEST_TIMEOUT_MS, writeExecutable } from "./ci/runScript";

setDefaultTimeout(SPAWNING_TEST_TIMEOUT_MS);

let dir: string;
let checkout: string;
let env: Record<string, string>;

function shell(script: string) {
  return runScript(["bash", "-ec", script], { cwd: checkout, env });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "xum-resources-"));
  checkout = path.join(dir, "linked checkout");
  const project = path.join(dir, "main");
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  env = {
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    XUM_PROJECT_PATH: project,
    XUM_SCRATCH_DIR: dir,
    XUM_VENDORED_BIN_DIR: bin,
    XUM_DISABLE_PROJECT_AUTOMATION: "0",
    XUM_DEPS_PROVISIONING: "0",
    XUM_INTERNAL_PROJECT_TOOL_POST_DONE: "",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const setup = await runScript(
    [
      "bash",
      "-ec",
      `
    git init -q main
    cd main
    echo node_modules/ > .gitignore
    git add .gitignore
    git -c user.name=fixture -c user.email=fixture@example.org commit -qm fixture
    git worktree add -q --detach '../linked checkout'
  `,
    ],
    { cwd: dir, env }
  );
  expect(setup.exitCode, setup.stderr).toBe(0);
  for (const file of [
    ".xum/init",
    ".xum/cleanup",
    ".xum/tool_env",
    ".xum/tool_post",
    ".xum/shims",
    "Makefile",
    "fmt.mk",
    "scripts/generate-version.sh",
  ]) {
    await cp(path.join(import.meta.dir, "..", file), path.join(checkout, file), {
      recursive: true,
    });
  }
  await mkdir(path.join(checkout, "src"));
  await writeFile(path.join(checkout, "package.json"), "{}");
  await writeFile(path.join(checkout, "bun.lock"), "");
  await writeExecutable(path.join(bin, "direnv"), "exit 0");
  await writeExecutable(
    path.join(bin, "bun"),
    `
    case "$*" in
      'install --frozen-lockfile')
        echo install >> "$HOME/installs"
        [[ ! -f fail-install ]] || exit 42
        mkdir -p node_modules && touch node_modules/ready ;;
      'test' | 'run prettier '*)
        [[ -f node_modules/ready ]] || exit 43
        echo "$1" >> "$HOME/uses" ;;
    esac
  `
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("opening and inspecting a checkout stay lightweight; concurrent first uses share one frozen install", async () => {
  const init = await shell(`
    source .xum/tool_env
    .xum/init
    bun --version
    bun help
    XUM_DISABLE_PROJECT_AUTOMATION=1 bun run check
    test -f src/version.ts && test ! -e node_modules
  `);
  expect(init.exitCode, init.stderr).toBe(0);
  const uses = await Promise.all([
    shell("source .xum/tool_env; bun test"),
    shell("make ensure-deps"),
    shell("source .xum/tool_env; bun test"),
  ]);
  for (const result of uses) expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(path.join(dir, "installs"), "utf8")).toBe("install\n");
  expect(await readFile(path.join(dir, "uses"), "utf8")).toBe("test\ntest\n");
});

test("first use cannot write dependencies through a checkout symlink or from a different project", async () => {
  await symlink(path.join(dir, "main"), path.join(checkout, "node_modules"), "dir");
  const result = await shell(`
    source .xum/tool_env
    (cd "$XUM_PROJECT_PATH" && bun run check)
    if bun test; then exit 1; fi
    test ! -e "$HOME/installs"
    test ! -e "$XUM_PROJECT_PATH/ready"
  `);
  expect(result.exitCode, result.stderr).toBe(0);
});

test("failed provisioning blocks the command, and an edit without tool_env can retry it", async () => {
  const failed = await shell("source .xum/tool_env; touch fail-install; bun test");
  expect(failed.exitCode).toBe(42);
  const expression = await shell(`source .xum/tool_env; bun -e 'require("zod")'`);
  expect(expression.exitCode).toBe(42);
  const edit = await shell(`
    test ! -e node_modules/.installed
    rm fail-install
    touch notes.md
    XUM_TOOL=file_edit_insert XUM_TOOL_INPUT_FILE_PATH=notes.md .xum/tool_post
  `);
  expect(edit.exitCode, edit.stderr).toBe(0);
  expect(await readFile(path.join(dir, "uses"), "utf8")).toBe("run\n");
});

test("cleanup preserves tracked files and linked paths, removes ignored outputs and fails closed on Git errors", async () => {
  await mkdir(path.join(dir, "node_modules"));
  await symlink(dir, path.join(checkout, "vscode"), "dir");
  const cleanup = await shell(`
    mkdir node_modules
    touch node_modules/keep notes.md
    git add -f node_modules/keep
    .xum/cleanup
    test -f node_modules/keep
    git rm -q --cached node_modules/keep
    .xum/cleanup
    test ! -e node_modules && test -d vscode/node_modules && test -f notes.md
  `);
  expect(cleanup.exitCode, cleanup.stderr).toBe(0);
  await writeExecutable(
    path.join(dir, "bin/git"),
    `
    if [[ "$1" == check-ignore ]]; then exit 128; fi
    PATH="\${PATH#*:}" exec git "$@"
  `
  );
  const failed = await shell("mkdir node_modules; .xum/cleanup");
  expect(failed.exitCode).not.toBe(0);
  expect((await shell("test -d node_modules")).exitCode).toBe(0);
});
