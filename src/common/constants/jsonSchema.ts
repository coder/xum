/**
 * How many distinct schemas the JSON Schema subset checker compiles on one Ajv instance before
 * it starts a new one. Ajv keeps every validator it compiled for its instance's life (removeSchema
 * frees no generated code), and a model can supply schemas (the task tool's output_schema).
 */
export const MAX_SCHEMAS_PER_AJV_INSTANCE = 64;
