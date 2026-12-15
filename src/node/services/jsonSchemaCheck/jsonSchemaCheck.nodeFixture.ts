// Runs one check through the schema checker under Node, as the desktop and server backends do,
// and then returns: Node keeps a process running while a worker's message port is referenced,
// which Bun does not, so only a Node process shows whether an idle worker holds it open.
import { Worker } from "node:worker_threads";
import { BoundedJsonSchemaChecker } from "./boundedJsonSchemaCheck";

async function run(): Promise<void> {
  const workerPath = process.argv[2];
  if (workerPath == null) throw new Error("The fixture needs the worker script's path");
  const checker = new BoundedJsonSchemaChecker({ startWorker: () => new Worker(workerPath) });
  const verdict = await checker.checkValue({ type: "string" }, "yes");
  process.stdout.write(`${JSON.stringify(verdict)}\n`);
  // Neither dispose() nor exit: the process must end once nothing waits on it.
}

run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
