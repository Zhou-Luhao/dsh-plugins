/**
 * Parameter validation and gateway payload shaping for the image tool.
 *
 * Pure module: no DSH imports, no network, no filesystem access.
 */

/** Documented service limits for `qwen-image-3.0-pro`. */
export const LIMITS = Object.freeze({
  minImagePixels: 512 * 512,
  maxImagePixels: 2048 * 2048,
  minAspectRatio: 1 / 8,
  maxAspectRatio: 8,
  maxBatch: 6,
  maxNegativePromptLength: 500,
  maxSeed: 2_147_483_647,
})

/** Keys accepted by the image tool's argument object. */
export const PARAMETER_KEYS = ['prompt', 'size', 'n', 'negative_prompt', 'seed', 'prompt_extend', 'watermark']

/** A caller-supplied argument or gateway response the plugin cannot use. */
export class RequestError extends Error {
  /**
   * @param {string} message - readable explanation.
   * @param {{ violations?: string[] }} [options] - per-field violations.
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'RequestError'
    this.violations = options.violations ?? []
  }
}

/**
 * Parse a `width*height` size string and enforce the documented pixel and
 * aspect-ratio envelope.
 * @param {unknown} value - candidate size string.
 * @returns {{ width: number, height: number }} validated dimensions.
 */
export function parseSize(value) {
  if (typeof value !== 'string') {
    throw new RequestError('size must be a string formatted as "width*height", for example "1024*1024"')
  }
  const match = /^(\d{1,5})\*(\d{1,5})$/.exec(value.trim())
  if (match === null) {
    throw new RequestError(`size must be formatted as "width*height" with integer pixels (got "${value}")`)
  }
  const width = Number(match[1])
  const height = Number(match[2])
  if (width <= 0 || height <= 0) {
    throw new RequestError(`size must use positive pixel dimensions (got "${value}")`)
  }
  const pixels = width * height
  if (pixels < LIMITS.minImagePixels || pixels > LIMITS.maxImagePixels) {
    throw new RequestError(
      `size ${width}x${height} is outside the supported pixel range: total pixels must be between `
      + `${LIMITS.minImagePixels} (512x512) and ${LIMITS.maxImagePixels} (2048x2048)`,
    )
  }
  const aspect = width / height
  if (aspect < LIMITS.minAspectRatio || aspect > LIMITS.maxAspectRatio) {
    throw new RequestError(
      `size ${width}x${height} has an unsupported aspect ratio: it must stay between 1:8 and 8:1`,
    )
  }
  return { width, height }
}

/**
 * Validate and default the tool arguments.
 * @param {unknown} args - model-supplied or CLI-supplied arguments.
 * @returns {{
 *   prompt: string, size?: string, n: number, negative_prompt?: string,
 *   seed?: number, prompt_extend: boolean, watermark: boolean,
 * }} normalized arguments, with unknown keys rejected.
 */
export function normalizeParams(args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new RequestError('image_generate expects an object of arguments')
  }

  const unknown = Object.keys(args).filter(key => !PARAMETER_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new RequestError(
      `unknown parameter${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}; `
      + `supported parameters: ${PARAMETER_KEYS.join(', ')}`,
    )
  }

  if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
    throw new RequestError('prompt is required and must be a non-empty string')
  }
  const prompt = args.prompt.trim()

  let size
  if (args.size !== undefined) {
    parseSize(args.size)
    size = args.size.trim()
  }

  const n = args.n ?? 1
  if (!Number.isInteger(n) || n < 1 || n > LIMITS.maxBatch) {
    throw new RequestError(`n must be an integer between 1 and ${LIMITS.maxBatch}`)
  }

  let negative
  if (args.negative_prompt !== undefined) {
    if (typeof args.negative_prompt !== 'string') {
      throw new RequestError('negative_prompt must be a string')
    }
    if (args.negative_prompt.length > LIMITS.maxNegativePromptLength) {
      throw new RequestError(
        `negative_prompt must be at most ${LIMITS.maxNegativePromptLength} characters `
        + `(got ${args.negative_prompt.length})`,
      )
    }
    if (args.negative_prompt.trim().length > 0) negative = args.negative_prompt.trim()
  }

  let seed
  if (args.seed !== undefined) {
    if (!Number.isInteger(args.seed) || args.seed < 0 || args.seed > LIMITS.maxSeed) {
      throw new RequestError(`seed must be an integer between 0 and ${LIMITS.maxSeed}`)
    }
    seed = args.seed
  }

  for (const key of ['prompt_extend', 'watermark']) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') {
      throw new RequestError(`${key} must be a boolean`)
    }
  }

  return {
    prompt,
    ...(size === undefined ? {} : { size }),
    n,
    ...(negative === undefined ? {} : { negative_prompt: negative }),
    ...(seed === undefined ? {} : { seed }),
    prompt_extend: args.prompt_extend ?? true,
    watermark: args.watermark ?? false,
  }
}

/**
 * Build the multimodal-generation request body.
 * @param {ReturnType<typeof normalizeParams>} params - normalized arguments.
 * @param {string} model - image model id.
 * @returns {Record<string, unknown>} request body ready for JSON serialization.
 */
export function buildRequestBody(params, model) {
  return {
    model,
    input: {
      messages: [{ role: 'user', content: [{ text: params.prompt }] }],
    },
    parameters: {
      ...(params.size === undefined ? {} : { size: params.size }),
      n: params.n,
      ...(params.negative_prompt === undefined ? {} : { negative_prompt: params.negative_prompt }),
      ...(params.seed === undefined ? {} : { seed: params.seed }),
      prompt_extend: params.prompt_extend,
      watermark: params.watermark,
    },
  }
}

/**
 * Extract image URLs and output usage from a gateway response.
 * @param {unknown} payload - parsed JSON response.
 * @returns {{
 *   images: { url: string, width?: number, height?: number }[],
 *   usage: Record<string, unknown> | undefined,
 * }} discovered images in service order.
 */
export function extractImages(payload) {
  if (typeof payload !== 'object' || payload === null) {
    throw new RequestError('gateway response is not a JSON object')
  }

  const output = payload.output
  const choices = output !== null && typeof output === 'object' && Array.isArray(output.choices)
    ? output.choices
    : []

  const images = []
  const seen = new Set()
  const push = (url, width, height) => {
    if (typeof url !== 'string' || url.length === 0 || seen.has(url)) return
    seen.add(url)
    const entry = { url }
    if (Number.isInteger(width)) entry.width = width
    if (Number.isInteger(height)) entry.height = height
    images.push(entry)
  }

  for (const choice of choices) {
    const content = choice?.message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const image = part.image ?? part.image_url?.url
      if (typeof image === 'string') push(image)
      else if (image !== null && typeof image === 'object' && typeof image.url === 'string') push(image.url)
    }
  }

  const usage = typeof payload.usage === 'object' && payload.usage !== null ? payload.usage : undefined

  if (images.length === 0) {
    const code = typeof payload.code === 'string' ? payload.code : undefined
    const message = typeof payload.message === 'string' ? payload.message : undefined
    const detail = code ?? message
    throw new RequestError(
      detail === undefined
        ? 'gateway response contained no image URL'
        : `gateway returned no image URL: ${detail}`,
    )
  }

  return { images, usage }
}

/**
 * Describe a non-2xx gateway response with the service's own message when it
 * supplies one.
 * @param {number} status - HTTP status code.
 * @param {string} bodyText - raw response body.
 * @returns {string} readable error message including the service detail.
 */
export function formatGatewayError(status, bodyText) {
  let detail = bodyText.trim()
  try {
    const parsed = JSON.parse(bodyText)
    const code = typeof parsed.code === 'string' ? parsed.code : undefined
    const message = typeof parsed.message === 'string' ? parsed.message : undefined
    if (code !== undefined || message !== undefined) detail = [code, message].filter(Boolean).join(': ')
  } catch {
    // Keep the raw body when it is not JSON.
  }
  const trimmed = detail.length > 500 ? `${detail.slice(0, 500)}...` : detail
  return `image gateway request failed with HTTP ${status}${trimmed.length === 0 ? '' : `: ${trimmed}`}`
}