/**
 * A deliberately small JSON Schema validator for the subset the tool contract
 * uses: `type`, `required`, `properties`, `additionalProperties`, `items`, and
 * `enum`.
 *
 * Tests assert against the very schema the Host validates, so a declaration the
 * Host would reject fails here instead of after a paid generation. Zero
 * dependencies, matching the bundle rule that the repository ships none.
 */

/** Keywords the validator understands; anything else is ignored on purpose. */
export const SUPPORTED_KEYWORDS = Object.freeze(['type', 'required', 'properties', 'additionalProperties', 'items', 'enum'])

/**
 * Describe a value's JSON type for violation messages.
 * @param {unknown} value - candidate value.
 * @returns {string} `null`, `array`, or `typeof`'s answer.
 */
function jsonType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Validate one value against one schema node, appending violations in visit order.
 * @param {object} schema - schema node.
 * @param {unknown} value - candidate value.
 * @param {string} path - dotted path of the value, empty for the root.
 * @param {string[]} violations - sink for human-readable violations.
 * @returns {void}
 */
function checkNode(schema, value, path, violations) {
  const at = path.length === 0 ? 'value' : path

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    violations.push(`${at} must be one of ${JSON.stringify(schema.enum)} (got ${JSON.stringify(value)})`)
    return
  }

  const { type } = schema
  if (type === undefined) return

  if (type === 'object') {
    if (jsonType(value) !== 'object') {
      violations.push(`${at} must be an object (got ${jsonType(value)})`)
      return
    }
    const record = /** @type {Record<string, unknown>} */ (value)
    for (const key of schema.required ?? []) {
      if (!(key in record)) violations.push(`${at}.${key} is required`)
    }
    const properties = schema.properties ?? {}
    for (const [key, child] of Object.entries(properties)) {
      if (key in record) checkNode(child, record[key], `${at}.${key}`, violations)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) violations.push(`${at}.${key} is not allowed`)
      }
    }
    return
  }

  if (type === 'array') {
    if (!Array.isArray(value)) {
      violations.push(`${at} must be an array (got ${jsonType(value)})`)
      return
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => checkNode(schema.items, item, `${at}[${index}]`, violations))
    }
    return
  }

  if (type === 'integer') {
    if (!Number.isInteger(value)) violations.push(`${at} must be an integer (got ${jsonType(value)})`)
    return
  }
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) violations.push(`${at} must be a number (got ${jsonType(value)})`)
    return
  }
  if (type === 'boolean' || type === 'string') {
    if (typeof value !== type) violations.push(`${at} must be a ${type} (got ${jsonType(value)})`)
    return
  }
  violations.push(`${at} uses unsupported schema type "${type}"`)
}

/**
 * Validate a value against a schema node.
 * @param {object} schema - schema node, usually a tool's `output.schema`.
 * @param {unknown} value - candidate value.
 * @returns {string[]} violations; empty when the value satisfies the schema.
 */
export function validateAgainstSchema(schema, value) {
  const violations = []
  checkNode(schema, value, '', violations)
  return violations
}