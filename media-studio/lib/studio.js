/**
 * End-to-end image generation shared by the DSH tool and the CLI.
 *
 * Pure module apart from filesystem writes: the gateway request, download,
 * validation, naming, and durable save all live behind one call.
 */

import { imageDirectory } from './config.js'
import { buildImageFileName, downloadPng, saveImageAtomic, slugify } from './download.js'
import { requestImages } from './generate.js'

/**
 * Generate images and save every result as a PNG in the workspace.
 * @param {object} options - generation inputs.
 * @param {Readonly<import('./config.js').DEFAULT_CONFIG>} options.config - resolved configuration.
 * @param {ReturnType<import('./request.js').normalizeParams>} options.params - normalized arguments.
 * @param {string} options.apiKey - bearer token for the gateway.
 * @param {string} options.cwd - directory that owns the output folder.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {typeof fetch} [options.fetchImpl] - injectable transport for tests.
 * @param {() => Date} [options.now] - injectable clock for tests.
 * @param {(done: number, total: number) => void} [options.onProgress] - per-image progress callback.
 * @returns {Promise<{
 *   model: string,
 *   endpoint: string,
 *   usage?: Record<string, unknown>,
 *   images: { path: string, fileName: string, width: number, height: number, bytes: number, data: Uint8Array }[],
 * }>} saved images in service order.
 */
export async function generateImageFiles({
  config,
  params,
  apiKey,
  cwd,
  signal,
  fetchImpl,
  now = () => new Date(),
  onProgress,
}) {
  const result = await requestImages({ config, params, apiKey, signal, fetchImpl })
  const directory = imageDirectory(config, cwd)
  const slug = slugify(params.prompt)
  const date = now()

  const images = []
  for (const [index, remote] of result.images.entries()) {
    onProgress?.(index + 1, result.images.length)
    const downloaded = await downloadPng(remote.url, { signal, fetchImpl })
    const fileName = buildImageFileName({ date, slug, index: index + 1 })
    const saved = await saveImageAtomic(directory, fileName, downloaded.bytes)
    images.push({
      path: saved.path,
      fileName: saved.fileName,
      width: downloaded.width,
      height: downloaded.height,
      bytes: downloaded.bytes.byteLength,
      data: downloaded.bytes,
    })
  }

  return {
    model: result.model,
    endpoint: result.endpoint,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    images,
  }
}