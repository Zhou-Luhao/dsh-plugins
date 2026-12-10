import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DownloadError,
  buildImageFileName,
  downloadPng,
  formatTimestamp,
  isPng,
  readPngDimensions,
  saveImageAtomic,
  slugify,
  PNG_SIGNATURE,
} from '../lib/download.js'

/**
 * Build the first 33 bytes of a PNG: signature, IHDR header, and dimensions.
 * Dimension parsing never reads the payload or the CRC.
 * @param {number} width - encoded width.
 * @param {number} height - encoded height.
 * @returns {Uint8Array} minimal PNG prefix.
 */
function pngBytes(width, height) {
  const bigEndian = value => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
  return Uint8Array.from([
    ...PNG_SIGNATURE,
    0, 0, 0, 13,
    0x49, 0x48, 0x44, 0x52,
    ...bigEndian(width), ...bigEndian(height),
    8, 6, 0, 0, 0,
    0, 0, 0, 0,
  ])
}

/**
 * Build a fetch response stub over fixed bytes.
 * @param {Uint8Array} bytes - body bytes.
 * @param {{ ok?: boolean, status?: number }} [options] - response status.
 * @returns {object} response-shaped object.
 */
function responseOf(bytes, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

test('isPng recognizes the signature only', () => {
  assert.equal(isPng(pngBytes(1, 1)), true)
  assert.equal(isPng(Uint8Array.from([0x89, 0x50])), false)
  assert.equal(isPng(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), false)
  assert.equal(isPng(new Uint8Array()), false)
})

test('readPngDimensions reads width and height from IHDR', () => {
  assert.deepEqual(readPngDimensions(pngBytes(1024, 768)), { width: 1024, height: 768 })
  assert.throws(() => readPngDimensions(Uint8Array.from([1, 2, 3])), DownloadError)
  const truncated = pngBytes(1, 1).slice(0, 20)
  assert.throws(() => readPngDimensions(truncated), /truncated/)
  const wrongChunk = pngBytes(1, 1)
  wrongChunk[12] = 0x00
  assert.throws(() => readPngDimensions(wrongChunk), /IHDR/)
  assert.throws(() => readPngDimensions(pngBytes(0, 1)), /empty/)
})

test('slugify produces a short ASCII fragment', () => {
  assert.equal(slugify('A cat sitting on a windowsill at dusk'), 'a-cat-sitting-on-a-windo')
  assert.equal(slugify('A cat sitting on a windowsill at dusk', 12), 'a-cat-sittin')
  assert.equal(slugify('一只橘猫在窗台上'), 'image')
  assert.equal(slugify('猫 Cat 01'), 'cat-01')
  assert.equal(slugify('---'), 'image')
  assert.equal(slugify('!!!'), 'image')
  assert.ok(slugify('a'.repeat(100)).length <= 24)
})

test('formatTimestamp and buildImageFileName are stable', () => {
  const date = new Date(2026, 11, 10, 23, 5, 42)
  assert.equal(formatTimestamp(date), '20261210-2305')
  assert.equal(buildImageFileName({ date, slug: 'a-cat', index: 2 }), '20261210-2305-a-cat-2.png')
})

test('saveImageAtomic writes bytes once and suffixes later collisions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'media-studio-download-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const bytes = pngBytes(8, 8)
  const first = await saveImageAtomic(directory, 'shot-1.png', bytes)
  assert.equal(first.fileName, 'shot-1.png')
  assert.deepEqual(new Uint8Array(await readFile(first.path)), bytes)

  const second = await saveImageAtomic(directory, 'shot-1.png', bytes)
  assert.equal(second.fileName, 'shot-1-2.png')
  const third = await saveImageAtomic(directory, 'shot-1.png', bytes)
  assert.equal(third.fileName, 'shot-1-3.png')

  const entries = await readdir(directory)
  assert.deepEqual(entries.sort(), ['shot-1-2.png', 'shot-1-3.png', 'shot-1.png'])
  assert.equal(entries.some(name => name.endsWith('.tmp')), false)
})

test('saveImageAtomic creates missing directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-download-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const saved = await saveImageAtomic(join(root, 'a', 'b'), 'shot.png', pngBytes(2, 2))
  assert.deepEqual(new Uint8Array(await readFile(saved.path)).slice(0, 8), Uint8Array.from(PNG_SIGNATURE))
})

test('downloadPng returns validated bytes and dimensions', async () => {
  const bytes = pngBytes(640, 480)
  const result = await downloadPng('https://oss.test/a.png', { fetchImpl: async () => responseOf(bytes) })
  assert.deepEqual(result, { bytes, width: 640, height: 480 })
})

test('downloadPng rejects HTTP failures and non-PNG bodies', async () => {
  await assert.rejects(
    () => downloadPng('https://oss.test/a.png', { fetchImpl: async () => responseOf(new Uint8Array(), { ok: false, status: 403 }) }),
    /HTTP 403/,
  )
  await assert.rejects(
    () => downloadPng('https://oss.test/a.png', { fetchImpl: async () => responseOf(Uint8Array.from([0xff, 0xd8, 0xff])) }),
    /other than a PNG/,
  )
  await assert.rejects(
    () => downloadPng('https://oss.test/a.png', {
      fetchImpl: async () => { throw new Error('offline') },
    }),
    /cannot download the generated image: offline/,
  )
})

test('downloadPng forwards cancellation', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled by caller')
  const promise = downloadPng('https://oss.test/a.png', {
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      controller.abort(reason)
      throw init.signal.reason
    },
  })
  await assert.rejects(promise, /cancelled by caller/)
})