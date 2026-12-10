import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PNG_SIGNATURE } from '../lib/download.js'
import { apply, inject, name, render } from '../index.js'

/**
 * Build minimal PNG bytes with the given dimensions.
 * @param {number} width - encoded width.
 * @param {number} height - encoded height.
 * @returns {Uint8Array} PNG prefix bytes.
 */
function pngBytes(width, height) {
  const be = value => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
  return Uint8Array.from([
    ...PNG_SIGNATURE,
    0, 0, 0, 13,
    0x49, 0x48, 0x44, 0x52,
    ...be(width), ...be(height),
    8, 6, 0, 0, 0,
    0, 0, 0, 0,
  ])
}

/**
 * Build a plugin context whose optional services are supplied per test.
 * @param {Record<string, unknown>} services - services returned by `ctx.get`.
 * @returns {{ ctx: object, registered: object[] }} fake context and captured definitions.
 */
function createContext(services) {
  const registered = []
  return {
    registered,
    ctx: {
      tools: { register: definition => { registered.push(definition); return () => {} } },
      get: key => services[key],
    },
  }
}

/**
 * Execute one registered tool against an Agent-shaped execution context.
 * @param {object} definition - registered tool definition.
 * @param {object} args - tool arguments.
 * @returns {Promise<{ value: unknown, exec: object }>} canonical value.
 */
async function executeTool(definition, args) {
  const controller = new AbortController()
  const exec = {
    signal: controller.signal,
    agent: {
      options: { provider: 'provider', model: 'model' },
      session: { requestHeader: () => ({ config: { provider: 'provider', model: 'model' } }) },
    },
    callId: 'call-1',
  }
  const value = await definition.execute(args, exec)
  return { value, exec }
}

test('the plugin registers one tool with the documented contract', () => {
  assert.equal(name, 'media-studio')
  assert.deepEqual(inject, ['tools'])

  const { ctx, registered } = createContext({})
  apply(ctx, {})
  assert.equal(registered.length, 1)
  const definition = registered[0]
  assert.equal(definition.name, 'image_generate')
  assert.match(definition.description, /Qwen image model/)
  assert.equal(definition.timeoutMs, 240_000)
  assert.deepEqual(definition.parameters.required, ['prompt'])
  assert.equal(definition.parameters.properties.n.type, 'integer')
  assert.equal(definition.output.schema.type, 'object')
  assert.equal(typeof definition.output.render, 'function')
})

test('the plugin validates config before registering anything', () => {
  const { ctx, registered } = createContext({})
  assert.throws(() => apply(ctx, { outputdir: 'x' }), /unknown media-studio config key/)
  assert.equal(registered.length, 0)
  assert.throws(() => apply(ctx, { apiKeyEnv: 'not a name' }), /environment variable name/)
  assert.equal(registered.length, 0)
})

test('execute generates, saves, attaches, and renders an image', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-tool-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push(url)
    if (url.endsWith('/generation')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          output: { choices: [{ message: { content: [{ type: 'image', image: 'https://oss.test/a.png' }] } }] },
        }),
      }
    }
    const bytes = pngBytes(1024, 1024)
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    }
  }

  const savedAttachments = []
  const services = {
    credentials: { resolve: async () => ({ value: 'token', source: 'file' }) },
    workingDirectory: { ensure: async () => root },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    attachments: {
      saveImage: async input => {
        savedAttachments.push(input)
        return {
          attachmentId: 'attachment-1',
          mediaType: 'image/png',
          bytes: input.data.byteLength,
          width: 1024,
          height: 1024,
          name: input.name,
        }
      },
    },
  }

  const { ctx, registered } = createContext(services)
  apply(ctx, { outputDir: join(root, 'downloads') })
  const { value } = await executeTool(registered[0], { prompt: 'a cat', size: '1024*1024' })

  assert.equal(value.model, 'qwen-image-3.0-pro')
  assert.equal(value.images.length, 1)
  const image = value.images[0]
  assert.equal(image.width, 1024)
  assert.equal(image.height, 1024)
  assert.equal(image.bytes, 33)
  assert.equal(dirname(image.path), join(root, 'downloads'))
  assert.match(basename(image.path), /^\d{8}-\d{4}-a-cat-1\.png$/)
  assert.deepEqual((await readFile(image.path)).subarray(0, 8), Buffer.from(PNG_SIGNATURE))
  assert.equal(image.attachment.attachmentId, 'attachment-1')
  assert.equal(savedAttachments.length, 1)
  assert.equal(savedAttachments[0].mediaType, 'image/png')
  assert.equal(calls.length, 2)

  const blocks = render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /Generated 1 image with qwen-image-3.0-pro/)
  assert.match(blocks[0].text, /1024x1024 px/)
  assert.equal(blocks[1].type, 'image')
  assert.equal(blocks[1].attachment.attachmentId, 'attachment-1')
  assert.equal(blocks[1].attachment.mediaType, 'image/png')
})

test('a text-only model route keeps the file but omits the image block', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-tool-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (url) => {
    if (url.endsWith('/generation')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          output: { choices: [{ message: { content: [{ image: 'https://oss.test/a.png' }] } }] },
        }),
      }
    }
    const bytes = pngBytes(512, 512)
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(0, bytes.byteLength) }
  }

  const services = {
    credentials: { resolve: async () => ({ value: 'token', source: 'file' }) },
    workingDirectory: { ensure: async () => root },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    attachments: { saveImage: async () => { throw new Error('must not be called') } },
  }

  const { ctx, registered } = createContext(services)
  apply(ctx, { outputDir: join(root, 'downloads') })
  const { value } = await executeTool(registered[0], { prompt: 'a cat' })

  assert.equal('attachment' in value.images[0], false)
  const blocks = render({}, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
})

test('a missing credential fails with actionable text', async (t) => {
  const originalKey = process.env.QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY
  t.after(() => {
    if (originalKey === undefined) delete process.env.QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY
    else process.env.QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY = originalKey
  })
  delete process.env.QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY

  const services = {
    workingDirectory: { ensure: async () => process.cwd() },
  }
  const { ctx, registered } = createContext(services)
  apply(ctx, {})
  await assert.rejects(
    () => executeTool(registered[0], { prompt: 'a cat' }),
    /no image API credential found: store "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY"/,
  )
})