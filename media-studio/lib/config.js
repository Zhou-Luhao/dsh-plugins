/**
 * Configuration defaults, validation, and path resolution for media-studio.
 *
 * Pure module: no DSH imports, no network, no filesystem access.
 */

import { resolve } from 'node:path'

/** Shell-style credential reference names accepted as `apiKeyEnv`. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Keys the plugin understands at the root of its config. */
export const CONFIG_KEYS = ['apiKeyEnv', 'baseURL', 'outputDir', 'requestTimeoutMs', 'toolTimeoutMs', 'image']

/** Keys the plugin understands under the `image` group. */
export const IMAGE_CONFIG_KEYS = ['model', 'endpoint']

/** Built-in defaults, matching the values shipped in `cordis.patch.yml`. */
export const DEFAULT_CONFIG = Object.freeze({
  apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com',
  outputDir: 'generated-media',
  requestTimeoutMs: 180_000,
  toolTimeoutMs: 240_000,
  image: Object.freeze({
    model: 'qwen-image-3.0-pro',
    endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
  }),
})

/** A configuration value the plugin cannot use. */
export class ConfigError extends Error {
  /**
   * @param {string} message - readable explanation naming the offending key.
   */
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
  }
}

/**
 * Read an optional non-empty string.
 * @param {unknown} value - raw config value.
 * @param {string} fallback - default used when the value is absent.
 * @param {string} key - config key named in errors.
 * @returns {string} trimmed string.
 */
function stringOr(value, fallback, key) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new ConfigError(`config "${key}" must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new ConfigError(`config "${key}" must not be empty`)
  return trimmed
}

/**
 * Read an optional positive integer.
 * @param {unknown} value - raw config value.
 * @param {number} fallback - default used when the value is absent.
 * @param {string} key - config key named in errors.
 * @returns {number} validated positive integer.
 */
function positiveIntegerOr(value, fallback, key) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`config "${key}" must be a positive integer number of milliseconds`)
  }
  return value
}

/**
 * Validate one HTTP(S) base URL and drop trailing slashes.
 * @param {unknown} value - raw config value.
 * @returns {string} normalized base URL without a trailing slash.
 */
function normalizeBaseURL(value) {
  const raw = stringOr(value, DEFAULT_CONFIG.baseURL, 'baseURL').replace(/\/+$/, '')
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new ConfigError(`config "baseURL" must be an absolute http(s) URL (got "${raw}")`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`config "baseURL" must use http or https (got "${raw}")`)
  }
  return raw
}

/**
 * Validate the gateway endpoint path and give it exactly one leading slash.
 * @param {unknown} value - raw config value.
 * @returns {string} normalized endpoint path.
 */
function normalizeEndpoint(value) {
  const raw = stringOr(value, DEFAULT_CONFIG.image.endpoint, 'image.endpoint')
  if (/\s/.test(raw)) throw new ConfigError('config "image.endpoint" must not contain whitespace')
  return `/${raw.replace(/^\/+/, '').replace(/\/+$/, '')}`
}

/**
 * Resolve the effective configuration from a profile patch row.
 * @param {unknown} raw - plugin row `config`, possibly absent or partial.
 * @returns {Readonly<typeof DEFAULT_CONFIG>} fully resolved configuration.
 */
export function resolveConfig(raw) {
  const input = raw ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError('media-studio config must be an object')
  }

  const unknown = Object.keys(input).filter(key => !CONFIG_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new ConfigError(
      `unknown media-studio config key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}; `
      + `supported keys: ${CONFIG_KEYS.join(', ')}`,
    )
  }

  const imageInput = input.image ?? {}
  if (typeof imageInput !== 'object' || imageInput === null || Array.isArray(imageInput)) {
    throw new ConfigError('config "image" must be an object')
  }
  const unknownImage = Object.keys(imageInput).filter(key => !IMAGE_CONFIG_KEYS.includes(key))
  if (unknownImage.length > 0) {
    throw new ConfigError(
      `unknown media-studio config key${unknownImage.length > 1 ? 's' : ''}: image.${unknownImage.join(', image.')}; `
      + `supported keys: ${IMAGE_CONFIG_KEYS.map(key => `image.${key}`).join(', ')}`,
    )
  }

  const apiKeyEnv = stringOr(input.apiKeyEnv, DEFAULT_CONFIG.apiKeyEnv, 'apiKeyEnv')
  if (!ENV_NAME_PATTERN.test(apiKeyEnv)) {
    throw new ConfigError(`config "apiKeyEnv" must be an environment variable name like QWEN_API_KEY (got "${apiKeyEnv}")`)
  }

  const outputDir = stringOr(input.outputDir, DEFAULT_CONFIG.outputDir, 'outputDir').replace(/\/+$/, '')
  if (outputDir.length === 0) throw new ConfigError('config "outputDir" must name a directory')

  return Object.freeze({
    apiKeyEnv,
    baseURL: normalizeBaseURL(input.baseURL),
    outputDir,
    requestTimeoutMs: positiveIntegerOr(input.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs, 'requestTimeoutMs'),
    toolTimeoutMs: positiveIntegerOr(input.toolTimeoutMs, DEFAULT_CONFIG.toolTimeoutMs, 'toolTimeoutMs'),
    image: Object.freeze({
      model: stringOr(imageInput.model, DEFAULT_CONFIG.image.model, 'image.model'),
      endpoint: normalizeEndpoint(imageInput.endpoint),
    }),
  })
}

/**
 * Build the absolute generation endpoint from the base URL and path.
 * @param {Readonly<typeof DEFAULT_CONFIG>} config - resolved configuration.
 * @returns {string} absolute endpoint URL.
 */
export function endpointUrl(config) {
  return `${config.baseURL}${config.image.endpoint}`
}

/**
 * Resolve the directory that receives generated images.
 * @param {Readonly<typeof DEFAULT_CONFIG>} config - resolved configuration.
 * @param {string} cwd - session working directory.
 * @returns {string} absolute `.../<outputDir>/images` path.
 */
export function imageDirectory(config, cwd) {
  return resolve(cwd, config.outputDir, 'images')
}