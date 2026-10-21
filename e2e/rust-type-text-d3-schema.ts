// JSON Schema represents an optional Boolean as a nullable type or composition.
type SchemaNode = {
  type?: unknown;
  anyOf?: unknown;
  oneOf?: unknown;
};

export function schemaAcceptsBoolean(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const schema = value as SchemaNode;
  if (
    schema.type === "boolean" ||
    (Array.isArray(schema.type) && schema.type.includes("boolean"))
  )
    return true;
  return [schema.anyOf, schema.oneOf].some(
    (choices) => Array.isArray(choices) && choices.some(schemaAcceptsBoolean),
  );
}
