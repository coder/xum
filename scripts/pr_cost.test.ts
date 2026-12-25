import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { CREATE_EVENTS_TABLE_SQL } from "@/common/analytics/schemaSql";
import { executeRawQuery } from "@/node/services/analytics/queries";
import { TestTempDir } from "@/node/services/tools/testHelpers";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildCostSql, formatWork, parseWork, runningTurnCost, totalCost } from "./pr_cost";

const at = (time: string) => `2026-01-01T${time}:00Z`;
const NOW_MS = Date.parse(at("20:00"));

let closeDb: (() => void) | undefined;
afterEach(() => closeDb?.());

/** A chat that opened PR A, then PR B, then came back to A. */
async function longChat(): Promise<DuckDBConnection> {
  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  closeDb = () => {
    conn.closeSync();
    instance.closeSync();
  };
  await conn.run(CREATE_EVENTS_TABLE_SQL);
  const events: [id: string, parent: string | null, start: string, min: number, usd: number][] = [
    ["chat", null, "08:00", 10, 1000], // earlier, unrelated work
    ["chat", null, "10:00", 30, 1], // PR A
    ["child", "chat", "10:05", 10, 2],
    ["grandchild", "child", "10:06", 5, 4],
    ["chat", null, "12:00", 30, 8], // PR B
    ["chat", null, "14:00", 30, 16], // PR A again
    ["other", null, "10:00", 30, 32], // another chat
  ];
  for (const [id, parent, start, minutes, usd] of events) {
    await conn.run(
      `INSERT INTO events (workspace_id, parent_workspace_id, timestamp, duration_ms, total_cost_usd)
       VALUES (?, ?, CAST(? AS BIGINT), ?, ?)`,
      [id, parent, String(Date.parse(at(start))), minutes * 60_000, usd]
    );
  }
  return conn;
}

/** Runs the query through the gate that `xum api analytics execute-raw-query` applies. */
async function costOf(conn: DuckDBConnection, work: string): Promise<number> {
  const spans = parseWork(work, "chat", NOW_MS);
  const { rows } = await executeRawQuery(conn, buildCostSql(spans));
  return totalCost(spans, rows as { workspace_id: string; cost: number }[]);
}

describe("pr_cost", () => {
  test("counts a PR's own turns and sub-agents, not the rest of the chat", async () => {
    const conn = await longChat();
    // The branch was created in the middle of the turn that started the work.
    const prA = `${at("10:10")}..${at("10:20")}`;
    expect(await costOf(conn, prA)).toBe(7);
    expect(await costOf(conn, `${at("12:03")}..${at("12:20")}`)).toBe(8);
    // An update adds the later work on A and still leaves B out.
    expect(await costOf(conn, `${prA},${at("14:00")}`)).toBe(23);
  });

  test("counts a turn once when spans overlap or a sub-agent is also listed", async () => {
    const conn = await longChat();
    const work = `${at("10:00")}..${at("10:20")},${at("10:10")}..${at("10:30")}`;
    expect(await costOf(conn, `${work},child@${at("10:00")}..${at("10:30")}`)).toBe(7);
  });

  test("adds another chat's work on the PR", async () => {
    const conn = await longChat();
    const work = `${at("10:00")}..${at("10:30")},other@${at("10:00")}..${at("10:30")}`;
    expect(await costOf(conn, work)).toBe(39);
  });

  test("fails instead of leaving out a workspace that has no usage", async () => {
    const conn = await longChat();
    const work = `${at("10:00")}..${at("10:30")},removed@${at("10:00")}`;
    const failure = await costOf(conn, work).catch((error: unknown) => error);
    expect(String(failure)).toContain("removed");
  });

  test("the running turn counts what it has recorded so far, nothing in its first step", () => {
    using session = new TestTempDir("pr-cost");
    const spans = parseWork("now", "chat", NOW_MS);
    expect(totalCost(spans, [runningTurnCost("chat", session.path)])).toBe(0);

    const dir = path.join(session.path, "session-usage.in-flight");
    mkdirSync(dir);
    const usage = { input: { cost_usd: 1 }, cached: {}, output: { cost_usd: 2 } };
    writeFileSync(path.join(dir, "turn.json"), JSON.stringify({ usage }));
    expect(totalCost(spans, [runningTurnCost("chat", session.path)])).toBe(3);
  });

  test("the printed work means the same spans in another chat", () => {
    const spans = parseWork(`${at("10:00")}..${at("10:30")},now`, "chat", NOW_MS);
    expect(parseWork(formatWork(spans), "other", NOW_MS + 60_000)).toEqual(spans);
  });

  test.each(["2026-01-01T10:00", "yesterday", "", `${at("10:00")}..${at("09:00")}`])(
    "rejects the span %p",
    (work) => {
      expect(() => parseWork(work, "chat", NOW_MS)).toThrow();
    }
  );
});
