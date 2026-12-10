import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PNG_SIGNATURE } from '../lib/download.js'
import { requestImages } from '../lib/generate.js'
import { normalizeParams } from '../lib/request.js'
import { resolveConfig } from '../lib/config.js'
import { generateImageFiles } from '../lib/studio.js'

/**
 * Build the first 33 bytes of a PNG with the given dimensions.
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
 * Build a generation response naming the given image URLs.
 * @param {string[]} urls - image URLs.
 * @returns {string} JSON body.
 */
function generationBody(urls) {
  return JSON.stringify({
    output: {
      choices: [{ message: { content: urls.map(url => ({ type: 'image', image: url })) } }],
    },
    usage: { output_width: 1024, output_height: 1024 },
  })
}

/**
 * Build a fetch stub that serves a generation response and PNG downloads.
 * @param {object} options - stub inputs.
 * @param {string} options.body - generation response body.
 * @param {Uint8Array} options.png - image bytes for every download URL.
 * @param {Array<{ url: string, init: object }>} [options.calls] - recorded requests.
 * @returns {typeof fetch} fetch stub.
 */
function stubFetch({ body, png, calls = [] }) {
  return async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/generation')) {
      return { ok: true, status: 200, text: async () => body }
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
    }
  }
}

test('requestImages posts the documented body and returns URLs', async () => {
  const calls = []
  const body = generationBody(['https://oss.test/a.png'])
  const config = resolveConfig({})
  const params = normalizeParams({ prompt: 'a cat', size: '1024*1024' })

  const result = await requestImages({
    config,
    params,
    apiKey: 'secret',
    fetchImpl: stubFetch({ body, png: pngBytes(4, 4), calls }),
  })

  assert.equal(result.model, 'qwen-image-3.0-pro')
  assert.deepEqual(result.images, [{ url: 'https://oss.test/a.png' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'qwen-image-3.0-pro',
    input: { messages: [{ role: 'user', content: [{ text: 'a cat' }] }] },
    parameters: { size: '1024*1024', n: 1, prompt_extend: true, watermark: false },
  })
})

test('requestImages surfaces gateway errors and malformed bodies', async () => {
  const config = resolveConfig({})
  const params = normalizeParams({ prompt: 'x' })

  await assert.rejects(
    () => requestImages({
      config,
      params,
      apiKey: 'secret',
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: 'InvalidParameter', message: 'bad size' }),
      }),
    }),
    /HTTP 400: InvalidParameter: bad size/,
  )

  await assert.rejects(
    () => requestImages({
      config,
      params,
      apiKey: 'secret',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' }),
    }),
    /non-JSON content/,
  )

  await assert.rejects(
    () => requestImages({
      config,
      params,
      apiKey: 'secret',
      fetchImpl: async () => { throw new Error('dns failure') },
    }),
    /cannot reach the image gateway: dns failure/,
  )
})

test('requestImages enforces the HTTP deadline', async () => {
  const config = resolveConfig({ requestTimeoutMs: 10 })
  const params = normalizeParams({ prompt: 'x' })
  // AbortSignal.timeout() uses an unref'd timer, so keep the event loop alive
  // explicitly; otherwise Node 20/22 can exit before the deadline fires.
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('deadline signal never fired')), 5000)
    init.signal.addEventListener('abort', () => {
      clearTimeout(guard)
      reject(init.signal.reason)
    }, { once: true })
  })
  await assert.rejects(
    () => requestImages({ config, params, apiKey: 'secret', fetchImpl: hanging }),
    /timed out after 10 ms/,
  )
})

test('requestImages forwards caller cancellation', async () => {
  const config = resolveConfig({})
  const params = normalizeParams({ prompt: 'x' })
  const controller = new AbortController()
  const reason = new Error('user cancelled')
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('cancellation never fired')), 5000)
    init.signal.addEventListener('abort', () => {
      clearTimeout(guard)
      reject(init.signal.reason)
    }, { once: true })
    controller.abort(reason)
  })
  await assert.rejects(
    () => requestImages({ config, params, apiKey: 'secret', signal: controller.signal, fetchImpl }),
    /user cancelled/,
  )
})

test('generateImageFiles saves every image with deterministic names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-studio-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const calls = []
  const progress = []
  const config = resolveConfig({ outputDir: 'generated-media' })
  const params = normalizeParams({ prompt: 'a cat at dusk', n: 2 })
  const result = await generateImageFiles({
    config,
    params,
    apiKey: 'secret',
    cwd: root,
    fetchImpl: stubFetch({
      body: generationBody(['https://oss.test/a.png', 'https://oss.test/b.png']),
      png: pngBytes(1024, 768),
      calls,
    }),
    now: () => new Date(2026, 11, 10, 23, 5),
    onProgress: (done, total) => progress.push([done, total]),
  })

  assert.equal(result.model, 'qwen-image-3.0-pro')
  assert.deepEqual(progress, [[1, 2], [2, 2]])
  assert.equal(result.images.length, 2)
  assert.equal(result.images[0].fileName, '20261210-2305-a-cat-at-dusk-1.png')
  assert.equal(result.images[1].fileName, '20261210-2305-a-cat-at-dusk-2.png')
  assert.equal(result.images[0].width, 1024)
  assert.equal(result.images[0].height, 768)
  assert.equal(result.images[0].bytes, 33)
  assert.equal(result.images[0].path, resolve(root, 'generated-media/20261210-2305-a-cat-at-dusk-1.png'))
  assert.ok(result.images[0].data instanceof Uint8Array)

  const files = await readdir(join(root, 'generated-media'))
  assert.deepEqual(files.sort(), [
    '20261210-2305-a-cat-at-dusk-1.png',
    '20261210-2305-a-cat-at-dusk-2.png',
  ])
  assert.deepEqual((await readFile(result.images[1].path)).subarray(0, 8), Buffer.from(PNG_SIGNATURE))
})

test('generateImageFiles never overwrites an existing file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-studio-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const options = {
    config: resolveConfig({ outputDir: 'generated-media' }),
    params: normalizeParams({ prompt: 'a cat' }),
    apiKey: 'secret',
    cwd: root,
    fetchImpl: stubFetch({ body: generationBody(['https://oss.test/a.png']), png: pngBytes(512, 512) }),
    now: () => new Date(2026, 11, 10, 23, 5),
  }

  const first = await generateImageFiles(options)
  const second = await generateImageFiles(options)
  assert.equal(first.images[0].fileName, '20261210-2305-a-cat-1.png')
  assert.equal(second.images[0].fileName, '20261210-2305-a-cat-1-2.png')
})