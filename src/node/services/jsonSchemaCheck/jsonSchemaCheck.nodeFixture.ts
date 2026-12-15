// Runs the schema checker under Node, as the desktop and server backends do, and then returns.
// Two things only Node shows: a nested-quantifier pattern backtracks without bound there, and a
// worker's referenced message port keeps the process running. Prints each check's verdict.
import { Worker } from "node:worker_threads";
import { BoundedJsonSchemaChecker } from "./boundedJsonSchemaCheck";
import { regexShape } from "./jsonSchemaCheck.fixtures";

async function run(): Promise<void> {
  const [workerPath, limit] = process.argv.slice(2);
  if (workerPath == null || limit == null) {
    throw new Error("The fixture needs the worker script's path and the check's limit in ms");
  }
  const checker = new BoundedJsonSchemaChecker({
    timeoutMs: Number(limit),
    startWorker: () => new Worker(workerPath),
  });
  const costly = regexShape(36);
  const verdicts = [
    await checker.checkValue(costly.schema, costly.value),
    await checker.checkValue({ type: "string" }, "yes"),
  ];
  process.stdout.write(`${JSON.stringify(verdicts)}\n`);
  // Neither dispose() nor exit: the process must end once nothing waits on it.
}

run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
