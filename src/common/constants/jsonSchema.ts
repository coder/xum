/**
 * How many distinct task output schemas (the task tool's output_schema, which a model writes, or
 * `xum run --output-schema`) the subset checker compiles on one Ajv instance before it starts a
 * new one. Ajv keeps every validator it compiled for its instance's life, so a model that sends
 * distinct schemas would otherwise grow memory without bound. Workflow schemas keep one instance.
 */
export const MAX_TASK_SCHEMAS_PER_AJV_INSTANCE = 64;
