import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PNG_SIGNATURE } from '../lib/download.js'
import { ATTACHMENT_MEDIA_TYPES, apply, inject, name, render } from '../index.js'
import { validateAgainstSchema } from './schema.js'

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

/**
 * Assert a canonical value satisfies the tool's declared output schema, which is
 * exactly what the Host validates before handing the value to the model.
 * @param {object} definition - registered tool definition.
 * @param {unknown} value - canonical value returned by `execute`.
 * @returns {void}
 */
function assertSatisfiesOutput(definition, value) {
  assert.deepEqual(validateAgainstSchema(definition.output.schema, value), [])
}

/**
 * Replace `fetch` with a stub that answers the generation call and the image
 * download, restoring the real implementation after the test.
 * @param {import('node:test').TestContext} t - active test context.
 * @param {{ width: number, height: number }} dimensions - downloaded image size.
 * @returns {string[]} every URL the plugin requested, in order.
 */
function stubGateway(t, { width, height }) {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  globalThis.fetch = async (url) => {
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
    const bytes = pngBytes(width, height)
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    }
  }
  return calls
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
  // The attachment reference describes the Host's normalized copy, whose media
  // type is not necessarily the PNG this plugin saved.
  const attachment = definition.output.schema.properties.images.items.properties.attachment
  assert.deepEqual(attachment.properties.mediaType.enum, [...ATTACHMENT_MEDIA_TYPES])
  assert.deepEqual(attachment.properties.mediaType.enum, ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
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

  const calls = stubGateway(t, { width: 1024, height: 1024 })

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

  assertSatisfiesOutput(registered[0], value)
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

  stubGateway(t, { width: 512, height: 512 })

  const services = {
    credentials: { resolve: async () => ({ value: 'token', source: 'file' }) },
    workingDirectory: { ensure: async () => root },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    attachments: { saveImage: async () => { throw new Error('must not be called') } },
  }

  const { ctx, registered } = createContext(services)
  apply(ctx, { outputDir: join(root, 'downloads') })
  const { value } = await executeTool(registered[0], { prompt: 'a cat' })

  assertSatisfiesOutput(registered[0], value)
  assert.equal('attachment' in value.images[0], false)
  const blocks = render({}, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
})

test('a normalized attachment reference may come back as JPEG', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-tool-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  stubGateway(t, { width: 1880, height: 800 })

  const services = {
    credentials: { resolve: async () => ({ value: 'token', source: 'file' }) },
    workingDirectory: { ensure: async () => root },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    // The Host re-encodes an image that cannot pass through untouched, so the
    // reference describes the normalized copy rather than the saved PNG.
    attachments: {
      saveImage: async input => ({
        attachmentId: 'attachment-jpeg',
        mediaType: 'image/jpeg',
        bytes: input.data.byteLength,
        width: 1880,
        height: 800,
        name: input.name,
      }),
    },
  }

  const { ctx, registered } = createContext(services)
  apply(ctx, { outputDir: join(root, 'downloads') })
  const { value } = await executeTool(registered[0], { prompt: 'heavy snow', size: '1880*800' })

  assertSatisfiesOutput(registered[0], value)
  assert.equal(value.images[0].attachment.mediaType, 'image/jpeg')
  assert.match(basename(value.images[0].path), /\.png$/)

  const blocks = render({}, value)
  assert.equal(blocks[1].type, 'image')
  assert.equal(blocks[1].attachment.mediaType, 'image/jpeg')
})

test('an unsupported reference media type drops the attachment instead of failing the call', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'media-studio-tool-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  stubGateway(t, { width: 512, height: 512 })

  const services = {
    credentials: { resolve: async () => ({ value: 'token', source: 'file' }) },
    workingDirectory: { ensure: async () => root },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    attachments: {
      saveImage: async () => ({
        attachmentId: 'attachment-avif',
        mediaType: 'image/avif',
        bytes: 32,
        width: 512,
        height: 512,
      }),
    },
  }

  const { ctx, registered } = createContext(services)
  apply(ctx, { outputDir: join(root, 'downloads') })
  const { value } = await executeTool(registered[0], { prompt: 'a cat' })

  // The generated file is kept and the value stays valid; only the reference
  // the output schema cannot describe is dropped.
  assertSatisfiesOutput(registered[0], value)
  assert.equal('attachment' in value.images[0], false)
  assert.equal(render({}, value).length, 1)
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