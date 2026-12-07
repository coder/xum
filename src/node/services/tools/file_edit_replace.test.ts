import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { createFileEditReplaceStringTool } from "./file_edit_replace_string";
import type {
  FileEditReplaceStringToolArgs,
  FileEditReplaceStringToolResult,
} from "@/common/types/tools";
import type { ToolExecutionOptions } from "ai";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { getTestDeps, zodInputSchemaOf } from "./testHelpers";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";

// Mock ToolCallOptions for testing
const mockToolCallOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "test-call-id",
  messages: [],
  context: undefined,
};

// Test helpers
const setupFile = async (filePath: string, content: string): Promise<void> => {
  await fs.writeFile(filePath, content);
};

const readFile = async (filePath: string): Promise<string> => {
  return await fs.readFile(filePath, "utf-8");
};

const executeStringReplace = async (
  tool: ReturnType<typeof createFileEditReplaceStringTool>,
  args: FileEditReplaceStringToolArgs
): Promise<FileEditReplaceStringToolResult> => {
  return (await tool.execute!(args, mockToolCallOptions)) as FileEditReplaceStringToolResult;
};

const createTestTool = (cwd: string) =>
  createFileEditReplaceStringTool({
    sessionLocks: nodeSessionLocks,
    ...getTestDeps(),
    cwd,
    runtime: createRuntime({ type: "local", srcBaseDir: "/tmp" }),
    runtimeTempDir: "/tmp",
  });

describe("file_edit_replace_string tool", () => {
  let testDir: string;
  let testFilePath: string;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), "fileEditReplace-test-"));
    testFilePath = path.join(testDir, "test.txt");
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it("should apply a single edit successfully", async () => {
    await setupFile(testFilePath, "Hello world\nThis is a test\nGoodbye world");
    const tool = createTestTool(testDir);

    const payload: FileEditReplaceStringToolArgs = {
      path: "test.txt", // Use relative path
      old_string: "Hello world",
      new_string: "Hello universe",
    };

    const result = await executeStringReplace(tool, payload);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.edits_applied).toBe(1);
    }

    expect(await readFile(testFilePath)).toBe("Hello universe\nThis is a test\nGoodbye world");
  });

  it("matches LF args against a CRLF file and preserves CRLF", async () => {
    await setupFile(testFilePath, "Hello world\r\nThis is a test\r\nGoodbye world\r\n");
    const tool = createTestTool(testDir);

    const payload: FileEditReplaceStringToolArgs = {
      path: "test.txt",
      old_string: "Hello world\nThis is a test\n",
      new_string: "Hello universe\nThis is a CRLF test\n",
    };

    const result = await executeStringReplace(tool, payload);

    expect(result.success).toBe(true);
    expect(await readFile(testFilePath)).toBe(
      "Hello universe\r\nThis is a CRLF test\r\nGoodbye world\r\n"
    );
  });

  it("does not modify the file when old_string is missing", async () => {
    const original = "Hello world\n";
    await setupFile(testFilePath, original);
    const tool = createTestTool(testDir);

    const payload: FileEditReplaceStringToolArgs = {
      path: "test.txt",
      old_string: "Goodbye world\n",
      new_string: "replaced\n",
    };

    const result = await executeStringReplace(tool, payload);

    expect(result.success).toBe(false);
    expect(await readFile(testFilePath)).toBe(original);
  });

  it("does not modify the file when old_string is ambiguous", async () => {
    const original = "repeat\nrepeat\n";
    await setupFile(testFilePath, original);
    const tool = createTestTool(testDir);

    const payload: FileEditReplaceStringToolArgs = {
      path: "test.txt",
      old_string: "repeat",
      new_string: "REPLACED",
    };

    const result = await executeStringReplace(tool, payload);

    expect(result.success).toBe(false);
    expect(await readFile(testFilePath)).toBe(original);
  });
  // #1580: a line break in old_string is a whole break of the file, so deleting a line with
  // the "\nline" idiom takes its CRLF and leaves no bare \r behind.
  it("deletes a CRLF line with the LF line-delete idiom", async () => {
    await setupFile(testFilePath, "a\r\nfoo\r\nb\r\n");
    const result = await executeStringReplace(createTestTool(testDir), {
      path: "test.txt",
      old_string: "\nfoo",
      new_string: "",
    });

    expect(result.success).toBe(true);
    expect(await readFile(testFilePath)).toBe("a\r\nb\r\n");
  });

  it("keeps a leading byte-order mark", async () => {
    await fs.writeFile(testFilePath, Buffer.from("\uFEFFHello world\n", "utf-8"));
    const result = await executeStringReplace(createTestTool(testDir), {
      path: "test.txt",
      old_string: "world",
      new_string: "universe",
    });

    expect(result.success).toBe(true);
    expect(await fs.readFile(testFilePath)).toEqual(Buffer.from("\uFEFFHello universe\n", "utf-8"));
  });

  it("refuses a file that is not UTF-8 and leaves its bytes", async () => {
    // "café" in Latin-1 on one line, the edit on another.
    const original = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x3d, 0x31, 0x0a]);
    await fs.writeFile(testFilePath, original);
    const result = await executeStringReplace(createTestTool(testDir), {
      path: "test.txt",
      old_string: "x=1",
      new_string: "x=2",
    });

    expect(result.success).toBe(false);
    expect(await fs.readFile(testFilePath)).toEqual(original);
  });

  it.each([
    ["an empty old_string", { old_string: "" }],
    ["replace_count 0", { replace_count: 0 }],
    ["replace_count -2", { replace_count: -2 }],
  ])("refuses %s in its input schema", (_name, override) => {
    const parsed = zodInputSchemaOf(createTestTool(testDir)).safeParse({
      path: "test.txt",
      old_string: "a",
      new_string: "b",
      ...override,
    });
    expect(parsed.success).toBe(false);
  });
});
