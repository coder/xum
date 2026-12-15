import { describe, expect, spyOn, test } from "bun:test";

import {
  BoundedJsonSchemaChecker,
  checkUnavailableError,
} from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import { log } from "@/node/services/log";
import { checkReportStructuredOutput } from "./taskStructuredOutput";

// TaskService tells a child why its report was refused. A report no worker could check is
// refused, and the child is told the worker could not start, not that its report is invalid.
describe("checkReportStructuredOutput when the schema-check worker cannot start", () => {
  test("refuses the report, naming the worker", async () => {
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    const unstartable = new BoundedJsonSchemaChecker({
      startWorker: () => {
        throw new Error("no thread is free");
      },
    });
    try {
      const { validationMessage } = await checkReportStructuredOutput(
        {
          workflowTask: {
            stepId: "collect",
            outputSchema: { type: "object", properties: { a: { type: "string" } } },
          },
        },
        { reportMarkdown: "done", structuredOutput: { a: "yes" } },
        false,
        unstartable
      );
      expect(validationMessage).toContain(
        checkUnavailableError("report", "no thread is free").message
      );
      expect(validationMessage).not.toContain("failed schema validation");
    } finally {
      logged.mockRestore();
      await unstartable.dispose();
    }
  });
});
