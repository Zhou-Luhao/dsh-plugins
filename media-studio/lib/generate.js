/**
 * Gateway calls for image generation.
 *
 * Pure module: no DSH imports. Timeouts use `AbortSignal.timeout`, and the
 * caller's signal is fused in so cancellation and the deadline both surface as
 * abort reasons.
 */

import { endpointUrl } from './config.js'
import { buildRequestBody, extractImages, formatGatewayError, RequestError } from './request.js'

/** Accepted response media type. */
const JSON_CONTENT_TYPE = 'application/json'

/**
 * Map a fetch failure onto an actionable plugin error.
 * @param {unknown} error - rejection thrown by fetch or body reading.
 * @param {{ signal?: AbortSignal, timeout: AbortSignal, timeoutMs: number }} state - cancellation state.
 * @returns {unknown} error to rethrow.
 */
function mapFetchFailure(error, { signal, timeout, timeoutMs }) {
  if (signal?.aborted) return signal.reason ?? error
  if (timeout.aborted) return new RequestError(`image generation timed out after ${timeoutMs} ms`)
  if (error?.name === 'TimeoutError') return new RequestError(`image generation timed out after ${timeoutMs} ms`)
  if (error?.name === 'AbortError') return error
  return new RequestError(`cannot reach the image gateway: ${error?.message ?? String(error)}`)
}

/**
 * Submit one multimodal-generation request and return the image URLs it names.
 * @param {object} options - request inputs.
 * @param {Readonly<import('./config.js').DEFAULT_CONFIG>} options.config - resolved configuration.
 * @param {ReturnType<import('./request.js').normalizeParams>} options.params - normalized arguments.
 * @param {string} options.apiKey - bearer token.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {typeof fetch} [options.fetchImpl] - injectable fetch for tests.
 * @returns {Promise<{ model: string, endpoint: string, images: { url: string }[], usage?: Record<string, unknown> }>}
 *   the model id, endpoint, and every returned image URL.
 */
export async function requestImages({ config, params, apiKey, signal, fetchImpl = globalThis.fetch }) {
  const endpoint = endpointUrl(config)
  const body = buildRequestBody(params, config.image.model)
  const timeout = AbortSignal.timeout(config.requestTimeoutMs)
  const fused = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': JSON_CONTENT_TYPE,
        accept: JSON_CONTENT_TYPE,
      },
      body: JSON.stringify(body),
      signal: fused,
    })
  } catch (error) {
    throw mapFetchFailure(error, { signal, timeout, timeoutMs: config.requestTimeoutMs })
  }

  let text
  try {
    text = await response.text()
  } catch (error) {
    throw mapFetchFailure(error, { signal, timeout, timeoutMs: config.requestTimeoutMs })
  }

  if (!response.ok) throw new RequestError(formatGatewayError(response.status, text))

  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new RequestError(`image gateway returned non-JSON content (HTTP ${response.status})`)
  }

  const { images, usage } = extractImages(payload)
  return {
    model: config.image.model,
    endpoint,
    images,
    ...(usage === undefined ? {} : { usage }),
  }
}