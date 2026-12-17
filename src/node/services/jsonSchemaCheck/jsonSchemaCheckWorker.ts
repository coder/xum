/**
 * The schema-check worker: runs each request the host posts, one at a time, and answers it. The
 * host owns the time limit: it terminates this thread when a check runs past it.
 */
import { parentPort } from "node:worker_threads";
import assert from "@/common/utils/assert";
import {
  runJsonSchemaCheckTask,
  type JsonSchemaCheckRequest,
  type JsonSchemaCheckWorkerMessage,
} from "./jsonSchemaCheckTasks";

const port = parentPort;
assert(port != null, "jsonSchemaCheckWorker must run in a worker thread");
port.on("message", (request: JsonSchemaCheckRequest) => {
  const reply: JsonSchemaCheckWorkerMessage = {
    id: request.id,
    outcome: runJsonSchemaCheckTask(request.task),
  };
  port.postMessage(reply);
});
const ready: JsonSchemaCheckWorkerMessage = { ready: true };
port.postMessage(ready);
