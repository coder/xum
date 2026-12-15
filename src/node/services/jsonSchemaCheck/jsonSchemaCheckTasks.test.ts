import { describe, expect, test } from "bun:test";

import { JSON_SCHEMA_CHECK_MAX_ERRORS } from "@/common/constants/jsonSchema";
import { validateJsonSchemaSubset } from "@/common/utils/jsonSchemaSubset";
import { errorAmplificationShape } from "./jsonSchemaCheck.fixtures";
import { inThreadJsonSchemaChecker, runJsonSchemaCheckTask } from "./jsonSchemaCheckTasks";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
};

describe("runJsonSchemaCheckTask", () => {
  // The worker answers every request: a check that throws is a refusal, not a lost reply.
  test("refuses a value whose check throws", () => {
    const value = {
      get answer(): string {
        throw new Error("unreadable");
      },
    };
    expect(runJsonSchemaCheckTask({ kind: "value", schema: SCHEMA, value })).toEqual({
      validation: {
        success: false,
        errors: [{ path: "$", message: "The check failed: unreadable" }],
      },
    });
  });

  test("keeps the first errors of a refusal, in the check's order", () => {
    const amplified = errorAmplificationShape(1);
    const inThread = validateJsonSchemaSubset(amplified.schema, amplified.value);
    if (inThread.success) throw new Error("the shape must fail its schema");
    expect(inThread.errors.length).toBeGreaterThan(JSON_SCHEMA_CHECK_MAX_ERRORS);
    expect(
      runJsonSchemaCheckTask({ kind: "value", schema: amplified.schema, value: amplified.value })
    ).toEqual({
      validation: {
        success: false,
        errors: inThread.errors.slice(0, JSON_SCHEMA_CHECK_MAX_ERRORS),
      },
    });
  });
});

describe("inThreadJsonSchemaChecker", () => {
  test("gives the verdicts of the host's checks", async () => {
    expect(await inThreadJsonSchemaChecker.checkValue(SCHEMA, { answer: "yes" })).toEqual({
      success: true,
    });
    expect(await inThreadJsonSchemaChecker.checkValue(SCHEMA, {})).toEqual(
      validateJsonSchemaSubset(SCHEMA, {})
    );
    expect(
      await inThreadJsonSchemaChecker.checkSchema({ type: "string" }, { requireObjectSchema: true })
    ).toMatchObject({ success: false });
  });

  test("returns a report as given when its normalization throws", async () => {
    const value = {
      get answer(): string {
        throw new Error("unreadable");
      },
    };
    const checked = await inThreadJsonSchemaChecker.checkReport(SCHEMA, value);
    expect(checked.normalized).toBe(value);
    expect(checked.validation).toMatchObject({ success: false });
  });
});
