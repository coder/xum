/**
 * The schema-check worker (src/node/services/jsonSchemaCheck): a model can write the schemas and
 * values these checks run on (a workflow_run script's step schemas, a child's agent_report), so
 * each check runs off the host's event loop with a time limit, and fails closed past it
 * (Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14, Option A).
 */

/**
 * How long one check may run in the worker. The largest schema the gate accepts checks in a few
 * hundred milliseconds, so the limit leaves room for a loaded machine.
 */
export const JSON_SCHEMA_CHECK_TIMEOUT_MS = 3_000;

/** How long the worker may take to start before every check waiting for it fails. */
export const JSON_SCHEMA_CHECK_WORKER_START_TIMEOUT_MS = 30_000;

/**
 * Distinct schema texts one worker checks before the host starts a fresh one. Ajv keeps every
 * validator it compiled until its instance is dropped, so this bounds what a model can make the
 * compile cache hold.
 */
export const JSON_SCHEMA_CHECK_MAX_SCHEMAS_PER_WORKER = 64;

/**
 * Most errors a refused check returns: a prefix of the check's ordered list. Callers show at most
 * a few, and a value can fail a schema a quadratic number of times.
 */
export const JSON_SCHEMA_CHECK_MAX_ERRORS = 50;

/** The worker's V8 heap limit, in MiB: a check past it fails closed like one past the time limit. */
export const JSON_SCHEMA_CHECK_WORKER_HEAP_MB = 512;
