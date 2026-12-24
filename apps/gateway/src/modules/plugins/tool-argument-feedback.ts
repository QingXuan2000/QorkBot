/** Give the model actionable feedback without echoing potentially sensitive arguments. */
export function toolArgumentFeedback(args: Record<string, unknown>, schema: Record<string, unknown>): string[] {
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, unknown> : {};
  const issues: string[] = [];
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof key === 'string' && !Object.hasOwn(args, key)) issues.push('Missing required parameter: ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) {
      if (schema.additionalProperties === false) issues.push('Unexpected parameter: ' + key);
      continue;
    }
    const raw = properties[key];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rule = raw as Record<string, unknown>;
    const type = rule.type;
    const matches = type === undefined || (type === 'string' && typeof value === 'string')
      || (type === 'integer' && Number.isSafeInteger(value)) || (type === 'number' && typeof value === 'number')
      || (type === 'boolean' && typeof value === 'boolean') || (type === 'null' && value === null)
      || (type === 'array' && Array.isArray(value))
      || (type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value));
    if (typeof type === 'string' && !matches) issues.push(key + ' must be ' + type);
    else if (Array.isArray(rule.enum) && !rule.enum.some((entry) => entry === value)) issues.push(key + ' must be one of ' + JSON.stringify(rule.enum));
    else if (typeof value === 'string' && typeof rule.minLength === 'number' && value.length < rule.minLength) issues.push(key + ' is too short');
    else if (typeof value === 'string' && typeof rule.maxLength === 'number' && value.length > rule.maxLength) issues.push(key + ' is too long');
    else if (typeof value === 'number' && typeof rule.minimum === 'number' && value < rule.minimum) issues.push(key + ' is below the minimum');
    else if (typeof value === 'number' && typeof rule.maximum === 'number' && value > rule.maximum) issues.push(key + ' exceeds the maximum');
  }
  return issues.slice(0, 12);
}
