/**
 * DSH Host plugin that registers the `image_generate` tool.
 *
 * The plugin imports nothing from `@deepseek-ai/*`: it registers a plain tool
 * definition and reaches optional services through the public context, so it
 * does not pin a Harness version.
 */

import { needsWorkingDirectory, resolveConfig } from './lib/config.js'
import { normalizeParams } from './lib/request.js'
import { generateImageFiles } from './lib/studio.js'

/** Stable Loader identity. */
export const name = 'media-studio'

/** Services the plugin requires before activation. */
export const inject = ['tools']

/**
 * Media types a durable image attachment may carry after Host normalization.
 *
 * Mirrors `ImageMediaType` from `@deepseek-ai/dsh-attachment`. The Host stores
 * a provider-independent copy and only passes bytes through untouched when they
 * are free of metadata, so a PNG written by this plugin routinely comes back as
 * JPEG (no alpha) or WebP (alpha). The reference media type therefore describes
 * the normalized copy, not the `.png` file on disk.
 */
export const ATTACHMENT_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Model-facing parameter schema. The enforced subset has no numeric ranges. */
const PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: 'Image description. Name the subject, style, composition, lighting, and any text that must appear. Chinese and English both work.',
    },
    size: {
      type: 'string',
      description: 'Output size formatted as "width*height", for example "1024*1024". Total pixels must stay between 512x512 and 2048x2048, and the aspect ratio between 1:8 and 8:1. Omit it to let the model choose a size that fits the prompt.',
    },
    n: {
      type: 'integer',
      description: 'Number of images to generate, from 1 to 6. Every image is billed separately.',
    },
    negative_prompt: {
      type: 'string',
      description: 'Content that must not appear in the image. At most 500 characters.',
    },
    seed: {
      type: 'integer',
      description: 'Fixed seed between 0 and 2147483647 for reproducible output. Omit it for a random seed.',
    },
    prompt_extend: {
      type: 'boolean',
      description: 'Ask the service to rewrite and enrich the prompt before generation. Defaults to true.',
    },
    watermark: {
      type: 'boolean',
      description: 'Add the AI-generated watermark to each image. Defaults to false.',
    },
  },
  required: ['prompt'],
}

/** Canonical value of one successful call. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['model', 'images'],
  properties: {
    model: { type: 'string' },
    images: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'width', 'height', 'bytes'],
        properties: {
          path: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          attachment: {
            type: 'object',
            additionalProperties: false,
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string', enum: [...ATTACHMENT_MEDIA_TYPES] },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
          },
        },
      },
    },
  },
}

/**
 * Render the tool result: one text summary, then every image the calling route
 * can actually display.
 * @param {unknown} _args - validated arguments, unused.
 * @param {{ model: string, images: { path: string, width: number, height: number, bytes: number, attachment?: object }[] }} value - canonical value.
 * @returns {{ type: string, text?: string, attachment?: object }[]} model-facing content.
 */
export function render(_args, value) {
  const count = value.images.length
  const lines = [`Generated ${count} image${count === 1 ? '' : 's'} with ${value.model}:`]
  for (const image of value.images) {
    lines.push(`- ${image.path} (${image.width}x${image.height} px, ${image.bytes} bytes)`)
  }
  const blocks = [{ type: 'text', text: lines.join('\n') }]
  for (const image of value.images) {
    if (image.attachment !== undefined) blocks.push({ type: 'image', attachment: image.attachment })
  }
  return blocks
}

/**
 * Resolve the session working directory, falling back to the process directory
 * only when no Agent or no working-directory service exists.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ agent?: object, signal: AbortSignal }} exec - tool execution.
 * @returns {Promise<string>} absolute directory that owns the output folder.
 */
async function resolveCwd(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory')
  if (exec.agent === undefined || typeof workingDirectory?.ensure !== 'function') return process.cwd()
  return workingDirectory.ensure(exec.agent, exec.signal)
}

/**
 * Read the bearer token from the credentials service, then the environment.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} envName - credential reference / environment variable name.
 * @returns {Promise<string>} non-empty token.
 */
async function resolveApiKey(ctx, envName) {
  const credentials = ctx.get('credentials')
  if (typeof credentials?.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(envName)
      if (typeof resolved?.value === 'string' && resolved.value.length > 0) return resolved.value
    } catch {
      // Fall through: the environment layer is still a valid source.
    }
  }
  const fromEnv = process.env[envName]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  throw new Error(
    `no image API credential found: store "${envName}" in DSH credentials or export it in the environment that launches DSH`,
  )
}

/**
 * Decide whether the calling model route declares image input. Attaching an
 * image block to a text-only route would fail the whole request, so an
 * unresolved route means text-only output.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ agent?: object, signal: AbortSignal }} exec - tool execution.
 * @returns {Promise<boolean>} whether image blocks are safe to attach.
 */
async function routeAcceptsImages(ctx, exec) {
  const agent = exec.agent
  if (agent === undefined) return false
  try {
    const routed = agent.session?.requestHeader?.()?.config
    const provider = routed?.provider ?? agent.options?.provider
    const model = routed?.model ?? agent.options?.model
    if (provider === undefined || model === undefined) return false
    const llm = ctx.get('llm')
    if (typeof llm?.resolveModelInfo !== 'function') return false
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

/**
 * Store one generated PNG as a durable attachment.
 *
 * The returned reference describes the Host's normalized copy, whose media type
 * can differ from the saved `.png` file, so it is accepted as returned rather
 * than assumed. A reference outside {@link ATTACHMENT_MEDIA_TYPES} is dropped
 * instead of being propagated: the declared output schema would reject it only
 * after the image had been generated and billed.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ data: Uint8Array, fileName: string }} image - saved image.
 * @returns {Promise<object | undefined>} the attachment reference, or undefined when unavailable.
 */
async function attachImage(ctx, image) {
  const attachments = ctx.get('attachments')
  if (typeof attachments?.saveImage !== 'function') return undefined
  try {
    const ref = await attachments.saveImage({ data: image.data, mediaType: 'image/png', name: image.fileName })
    if (!ATTACHMENT_MEDIA_TYPES.includes(ref.mediaType)) return undefined
    return {
      attachmentId: String(ref.attachmentId),
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...(ref.name === undefined ? {} : { name: ref.name }),
    }
  } catch {
    // A rejected attachment must not discard a file the user already paid for.
    return undefined
  }
}

/**
 * Register the image tool for the lifetime of the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} config - the row's `config` object.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)

  ctx.tools.register({
    name: 'image_generate',
    description: 'Generate images from a text prompt with the configured Qwen image model. '
      + 'Saves each result as a PNG file in the configured download folder, the user Downloads directory by default, '
      + 'and returns its absolute path and pixel size. Every generated image is billed to the configured API credential.',
    parameters: PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render },
    timeoutMs: settings.toolTimeoutMs,
    async execute(args, exec) {
      const params = normalizeParams(args)
      // The default output directory is absolute, so a missing session
      // directory must not fail a call that writes to the Downloads folder.
      const cwd = needsWorkingDirectory(settings) ? await resolveCwd(ctx, exec) : undefined
      const apiKey = await resolveApiKey(ctx, settings.apiKeyEnv)
      const result = await generateImageFiles({
        config: settings,
        params,
        apiKey,
        cwd,
        signal: exec.signal,
      })

      const withImages = await routeAcceptsImages(ctx, exec)
      const images = []
      for (const image of result.images) {
        const entry = {
          path: image.path,
          width: image.width,
          height: image.height,
          bytes: image.bytes,
        }
        if (withImages) {
          const attachment = await attachImage(ctx, image)
          if (attachment !== undefined) entry.attachment = attachment
        }
        images.push(entry)
      }

      return { model: result.model, images }
    },
  })
}