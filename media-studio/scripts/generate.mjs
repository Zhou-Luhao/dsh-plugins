#!/usr/bin/env node
/**
 * Standalone CLI over the same generation core the DSH tool uses.
 *
 * It reads the API key from the environment because a CLI process has no DSH
 * credential service; inside DSH the tool resolves the same name through the
 * credentials service first.
 */

import process from 'node:process'
import { resolveConfig } from '../lib/config.js'
import { normalizeParams } from '../lib/request.js'
import { generateImageFiles } from '../lib/studio.js'

const USAGE = `Usage: node scripts/generate.mjs "prompt" [options]

Options:
  --size <width*height>     Output size, for example "1024*1024". Omit to let the model choose.
  --n <1-6>                 Number of images to generate. Defaults to 1.
  --negative-prompt <text>  Content that must not appear, up to 500 characters.
  --seed <0-2147483647>     Fixed seed for reproducible output.
  --no-prompt-extend        Disable the service-side prompt rewrite.
  --watermark               Add the AI-generated watermark.
  --model <id>              Override the image model id.
  --output-dir <dir>        Override the output directory. Defaults to <Downloads>/media-studio.
  --api-key-env <name>      Credential / environment variable name.
  --json                    Print a JSON document instead of file paths.
  -h, --help                Show this message.

Environment:
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY (or the --api-key-env value) must hold the
  bearer token. In DSH, store the same name in Settings > Models instead.
`

/** A command-line usage problem, reported without a stack trace. */
class UsageError extends Error {}

/**
 * Read one option value and reject a missing one.
 * @param {string[]} argv - arguments.
 * @param {number} index - position of the option.
 * @param {string} flag - option name for the error message.
 * @returns {string} the following argument.
 */
function valueAfter(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`)
  return value
}

/**
 * Parse command-line arguments.
 * @param {string[]} argv - arguments after the executable and script.
 * @returns {{ prompt?: string, help: boolean, json: boolean, config: object }} parsed request.
 */
function parseArgs(argv) {
  const options = { help: false, json: false, config: {} }
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    switch (token) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--json':
        options.json = true
        break
      case '--size':
        args.size = valueAfter(argv, index, token)
        index += 1
        break
      case '--n':
        args.n = Number(valueAfter(argv, index, token))
        index += 1
        break
      case '--negative-prompt':
        args.negative_prompt = valueAfter(argv, index, token)
        index += 1
        break
      case '--seed':
        args.seed = Number(valueAfter(argv, index, token))
        index += 1
        break
      case '--no-prompt-extend':
        args.prompt_extend = false
        break
      case '--watermark':
        args.watermark = true
        break
      case '--model':
        options.config.image = { ...options.config.image, model: valueAfter(argv, index, token) }
        index += 1
        break
      case '--output-dir':
        options.config.outputDir = valueAfter(argv, index, token)
        index += 1
        break
      case '--api-key-env':
        options.config.apiKeyEnv = valueAfter(argv, index, token)
        index += 1
        break
      default:
        if (token.startsWith('-')) throw new UsageError(`unknown option: ${token}`)
        if (options.prompt !== undefined) throw new UsageError('pass exactly one prompt')
        options.prompt = token
    }
  }
  if (options.prompt === undefined && !options.help) throw new UsageError('a prompt is required')
  return { ...options, args }
}

/**
 * Run the CLI.
 * @returns {Promise<number>} process exit code.
 */
async function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    process.stderr.write(`${error.message}\n\n${USAGE}`)
    return 2
  }

  if (parsed.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const settings = resolveConfig(parsed.config)
  const params = normalizeParams({ ...parsed.args, prompt: parsed.prompt })
  const apiKey = process.env[settings.apiKeyEnv]
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    process.stderr.write(
      `missing credential: export ${settings.apiKeyEnv} before running this CLI `
      + '(in DSH the same name can live in Settings > Models)\n',
    )
    return 2
  }

  const result = await generateImageFiles({
    config: settings,
    params,
    apiKey,
    cwd: process.cwd(),
    onProgress: (done, total) => {
      process.stderr.write(`generating ${done}/${total}...\n`)
    },
  })

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({
      model: result.model,
      images: result.images.map(image => ({
        path: image.path,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
      })),
    }, null, 2)}\n`)
    return 0
  }

  for (const image of result.images) process.stdout.write(`${image.path}\n`)
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`)
  process.exitCode = 1
}