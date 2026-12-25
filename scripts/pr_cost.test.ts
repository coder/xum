import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { CREATE_EVENTS_TABLE_SQL } from "@/common/analytics/schemaSql";
import { executeRawQuery } from "@/node/services/analytics/queries";
import { TestTempDir } from "@/node/services/tools/testHelpers";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildCostSql,
  consistentCosts,
  formatWork,
  parseWork,
  readRunningTurns,
  totalCost,
} from "./pr_cost";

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
async function costOf(
  conn: DuckDBConnection,
  work: string,
  running: Parameters<typeof buildCostSql>[1] = []
): Promise<number> {
  const spans = parseWork(work, "chat", NOW_MS);
  const { rows } = await executeRawQuery(conn, buildCostSql(spans, running));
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

  test("counts running turns, also of a sub-agent that has not finished one yet", async () => {
    const conn = await longChat();
    using root = new TestTempDir("pr-cost");
    const runs = (id: string, start: string, usd: number) => {
      const dir = path.join(root.path, "sessions", id, "session-usage.in-flight");
      mkdirSync(dir, { recursive: true });
      const usage = { input: { cost_usd: usd }, output: { cost_usd: usd } };
      const messageId = `assistant-${Date.parse(at(start))}-x`;
      writeFileSync(path.join(dir, "turn.json"), JSON.stringify({ messageId, usage }));
    };
    const workspaces = [{ id: "chat" }, { id: "new-child", parentWorkspaceId: "chat" }];
    writeFileSync(
      path.join(root.path, "config.json"),
      JSON.stringify({ projects: [["/project", { workspaces }]] })
    );
    mkdirSync(path.join(root.path, "sessions"));
    const cost = (work: string) => costOf(conn, work, readRunningTurns(root.path, "chat", NOW_MS));

    // The first step of this turn has recorded nothing yet.
    expect(await cost("now")).toBe(0);
    runs("chat", "19:00", 50);
    runs("new-child", "19:10", 100);
    runs("other", "19:10", 1000);
    expect(await cost("now")).toBe(300);
    expect(await cost(`${at("14:00")}..${at("14:30")},now`)).toBe(316);
    // Work that was over before these turns started does not include them.
    expect(await cost(`${at("10:00")}..${at("10:30")}`)).toBe(7);
  });

  test("counts what a turn's tools cost with the turn, also from before the span", async () => {
    const conn = await longChat();
    await conn.run(
      "UPDATE events SET response_index = 7 WHERE workspace_id = 'chat' AND total_cost_usd = 1"
    );
    await conn.run(
      `INSERT INTO events (workspace_id, timestamp, total_cost_usd, response_index)
       VALUES ('chat', CAST(? AS BIGINT), 64, 7)`,
      [String(Date.parse(at("10:05")))]
    );
    // The branch was created at 10:12, after the charge, in the turn from 10:00 to 10:30.
    expect(await costOf(conn, `${at("10:12")}..${at("10:20")}`)).toBe(67);
  });

  test("reads again when a turn ends during the query, so it counts once", () => {
    const turn = { key: "a", workspaceId: "chat", startMs: 0, endMs: 1, cost: 5 };
    const reads = [[turn], [], [], []];
    const costs = consistentCosts(
      () => reads.shift() ?? [],
      // The turn's event is there from the first query on.
      (running) => [{ workspace_id: "chat", cost: 5 + running.length * 5 }]
    );
    expect(costs).toEqual([{ workspace_id: "chat", cost: 5 }]);

    let key = 0;
    const churn = () => [{ ...turn, key: String((key += 1)) }];
    expect(() => consistentCosts(churn, () => [])).toThrow("try again");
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
