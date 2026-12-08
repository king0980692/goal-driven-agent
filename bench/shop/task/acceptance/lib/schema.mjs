// Checks a response against openapi.json: the status must be documented for the operation and the body must match its
// schema. Covers the parts of JSON Schema that openapi.json uses: $ref, type, enum, required, properties,
// additionalProperties: false, items, minItems, minimum, maximum, minLength, maxLength, nullable, format: date-time.
import { readFileSync } from 'node:fs';

const spec = JSON.parse(readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'));

function resolve(node) {
  while (node?.$ref) node = node.$ref.replace(/^#\//, '').split('/').reduce((at, key) => at[key], spec);
  return node;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

// The mismatches between a value and a schema, as "path: problem" lines.
export function mismatches(schema, value, path = 'body') {
  schema = resolve(schema);
  const problems = [];
  const type = typeOf(value);
  if (value === null && schema.nullable) return [];
  if (schema.type && !(schema.type === type || (schema.type === 'number' && type === 'integer'))) {
    return [`${path}: expected ${schema.type}, got ${type === 'undefined' ? 'nothing' : type} ${JSON.stringify(value)?.slice(0, 60) ?? ''}`];
  }
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${path}: ${value} is below ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${path}: ${value} is above ${schema.maximum}`);
  if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${path}: shorter than ${schema.minLength}`);
  if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${path}: longer than ${schema.maxLength}`);
  if (schema.format === 'date-time' && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) || Number.isNaN(Date.parse(value)))) {
    problems.push(`${path}: ${JSON.stringify(value)} is not an ISO 8601 date-time`);
  }
  if (type === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((item, index) => problems.push(...mismatches(schema.items, item, `${path}[${index}]`)));
  }
  if (type === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) problems.push(`${path}.${key}: missing`);
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) problems.push(...mismatches(child, value[key], `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in (schema.properties ?? {}))) problems.push(`${path}.${key}: not allowed`);
    }
  }
  return problems;
}

// Mismatches between a response and the documented response of `METHOD /path/template`. With contentType: false the
// Content-Type header is not checked (AC-11b checks it on its own).
export function contractMismatches(operation, response, { contentType = true } = {}) {
  const [method, template] = operation.split(' ');
  const documented = spec.paths[template]?.[method.toLowerCase()];
  if (!documented) return [`${operation} is not in openapi.json`];
  const expected = resolve(documented.responses[String(response.status)]);
  if (!expected) {
    return [`status ${response.status} is not documented for ${operation} (documented: ${Object.keys(documented.responses).join(', ')}); body: ${response.text.slice(0, 200)}`];
  }
  const schema = expected.content?.['application/json']?.schema;
  if (!schema) return response.text ? [`status ${response.status} of ${operation} must have no body`] : [];
  const problems = [];
  if (contentType && !/^application\/json\b/.test(response.headers.get('content-type') ?? '')) {
    problems.push(`Content-Type is ${JSON.stringify(response.headers.get('content-type'))}, expected application/json`);
  }
  if (response.body === undefined) return [...problems, `the body is not JSON: ${response.text.slice(0, 200)}`];
  return [...problems, ...mismatches(schema, response.body)];
}

// Every documented "METHOD /path status" in openapi.json.
export function documentedResponses() {
  return Object.entries(spec.paths).flatMap(([template, operations]) =>
    Object.entries(operations).flatMap(([method, operation]) =>
      Object.keys(operation.responses).map(status => `${method.toUpperCase()} ${template} ${status}`)));
}
