/**
 * Downloading, validating, naming, and durably saving generated PNG files.
 *
 * Pure module: no DSH imports. Files are written to a temporary sibling first
 * and published with `link`, so a published name never collides and a reader
 * never observes a partial file.
 */

import { randomBytes } from 'node:crypto'
import { link, mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** First eight bytes of every PNG file. */
export const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** A downloaded or written image the plugin cannot accept. */
export class DownloadError extends Error {
  /**
   * @param {string} message - readable explanation.
   */
  constructor(message) {
    super(message)
    this.name = 'DownloadError'
  }
}

/**
 * Test the PNG file signature.
 * @param {Uint8Array} bytes - candidate file bytes.
 * @returns {boolean} whether the bytes start with the PNG signature.
 */
export function isPng(bytes) {
  if (bytes.byteLength < PNG_SIGNATURE.length) return false
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

/**
 * Read the intrinsic dimensions from a PNG IHDR chunk.
 * @param {Uint8Array} bytes - complete PNG bytes.
 * @returns {{ width: number, height: number }} encoded pixel dimensions.
 */
export function readPngDimensions(bytes) {
  if (!isPng(bytes)) throw new DownloadError('cannot read PNG dimensions: the file has no PNG signature')
  if (bytes.byteLength < 24) throw new DownloadError('cannot read PNG dimensions: the file is truncated')
  // Bytes 12-15 hold the first chunk length. A conforming PNG starts with IHDR,
  // which carries width and height as big-endian 32-bit integers at 16 and 20.
  const isIhdr = bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  if (!isIhdr) throw new DownloadError('cannot read PNG dimensions: the first chunk is not IHDR')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (width === 0 || height === 0) throw new DownloadError('cannot read PNG dimensions: the image is empty')
  return { width, height }
}

/**
 * Download one generated image and prove it is a complete PNG.
 * @param {string} url - service-provided image URL.
 * @param {{ signal?: AbortSignal, fetchImpl?: typeof fetch }} [options] - cancellation and transport.
 * @returns {Promise<{ bytes: Uint8Array, width: number, height: number }>} validated image bytes.
 */
export async function downloadPng(url, { signal, fetchImpl = globalThis.fetch } = {}) {
  let response
  try {
    response = await fetchImpl(url, { signal })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    throw new DownloadError(`cannot download the generated image: ${error?.message ?? String(error)}`)
  }
  if (!response.ok) {
    throw new DownloadError(`cannot download the generated image: HTTP ${response.status}`)
  }
  let bytes
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    throw new DownloadError(`cannot read the generated image body: ${error?.message ?? String(error)}`)
  }
  if (!isPng(bytes)) {
    throw new DownloadError(
      `the gateway returned something other than a PNG (${bytes.byteLength} bytes); `
      + 'media-studio v1 only stores PNG output',
    )
  }
  return { bytes, ...readPngDimensions(bytes) }
}

/**
 * Format a local timestamp as `YYYYMMDD-HHmm`.
 * @param {Date} date - clock value.
 * @returns {string} sortable local timestamp.
 */
export function formatTimestamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/**
 * Reduce a prompt to a short ASCII file-name fragment.
 * @param {string} prompt - user prompt, possibly non-Latin.
 * @param {number} [maxLength] - maximum fragment length.
 * @returns {string} lower-case hyphenated slug, or `image` when nothing ASCII survives.
 */
export function slugify(prompt, maxLength = 24) {
  const ascii = String(prompt)
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const trimmed = ascii.slice(0, maxLength).replace(/-+$/g, '')
  return trimmed.length === 0 ? 'image' : trimmed
}

/**
 * Compose the file name for one generated image.
 * @param {{ date: Date, slug: string, index: number }} options - name parts.
 * @returns {string} `YYYYMMDD-HHmm-<slug>-<index>.png`.
 */
export function buildImageFileName({ date, slug, index }) {
  return `${formatTimestamp(date)}-${slug}-${index}.png`
}

/**
 * Insert a numeric suffix before the extension.
 * @param {string} fileName - candidate file name.
 * @param {number} suffix - collision counter.
 * @returns {string} `name-2.png` for `name.png` and `2`.
 */
function withSuffix(fileName, suffix) {
  return fileName.replace(/\.png$/, `-${suffix}.png`)
}

/**
 * Publish image bytes without overwriting an existing file.
 * @param {string} directory - destination directory, created when missing.
 * @param {string} fileName - preferred file name.
 * @param {Uint8Array} bytes - complete PNG bytes.
 * @returns {Promise<{ path: string, fileName: string }>} the published absolute path.
 */
export async function saveImageAtomic(directory, fileName, bytes) {
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${randomBytes(6).toString('hex')}.tmp`)
  await writeFile(temporary, bytes, { flag: 'wx' })
  try {
    for (let attempt = 1; attempt <= 100; attempt += 1) {
      const candidate = attempt === 1 ? fileName : withSuffix(fileName, attempt)
      const target = join(directory, candidate)
      try {
        // link() publishes atomically and fails with EEXIST instead of
        // overwriting, which rename() would do.
        await link(temporary, target)
        return { path: target, fileName: candidate }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    throw new DownloadError(`cannot find a free file name for ${fileName} in ${directory}`)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}