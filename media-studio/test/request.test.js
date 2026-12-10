import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LIMITS,
  RequestError,
  buildRequestBody,
  extractImages,
  formatGatewayError,
  normalizeParams,
  parseSize,
} from '../lib/request.js'

test('parseSize accepts a well-formed size inside the envelope', () => {
  assert.deepEqual(parseSize('1024*1024'), { width: 1024, height: 1024 })
  assert.deepEqual(parseSize(' 1328*1328 '), { width: 1328, height: 1328 })
  assert.deepEqual(parseSize('512*512'), { width: 512, height: 512 })
  assert.deepEqual(parseSize('2048*2048'), { width: 2048, height: 2048 })
})

test('parseSize rejects malformed and out-of-range values', () => {
  for (const bad of ['1024x1024', '1024', '', '0*0', '-1*100', '10.5*10', 'a*b']) {
    assert.throws(() => parseSize(bad), RequestError, `accepted ${JSON.stringify(bad)}`)
  }
  assert.throws(() => parseSize(undefined), RequestError)
  // Total pixel budget.
  assert.throws(() => parseSize('512*511'), /pixel range/)
  assert.throws(() => parseSize('2049*2048'), /pixel range/)
  // Aspect-ratio envelope: 512x4096 is 1:8, 500x4096 is narrower than 1:8.
  assert.throws(() => parseSize('500*4096'), /aspect ratio/)
  assert.throws(() => parseSize('4096*500'), /aspect ratio/)
  assert.ok(LIMITS.minImagePixels < LIMITS.maxImagePixels)
})

test('normalizeParams applies defaults and trims the prompt', () => {
  const params = normalizeParams({ prompt: '  a cat  ' })
  assert.equal(params.prompt, 'a cat')
  assert.equal(params.n, 1)
  assert.equal(params.prompt_extend, true)
  assert.equal(params.watermark, false)
  assert.equal('size' in params, false)
  assert.equal('seed' in params, false)
  assert.equal('negative_prompt' in params, false)
})

test('normalizeParams keeps explicit values', () => {
  const params = normalizeParams({
    prompt: 'a cat',
    size: '1024*1024',
    n: 3,
    negative_prompt: ' blur ',
    seed: 0,
    prompt_extend: false,
    watermark: true,
  })
  assert.deepEqual(params, {
    prompt: 'a cat',
    size: '1024*1024',
    n: 3,
    negative_prompt: 'blur',
    seed: 0,
    prompt_extend: false,
    watermark: true,
  })
})

test('normalizeParams rejects a missing prompt, unknown keys, and bad types', () => {
  assert.throws(() => normalizeParams({}), RequestError)
  assert.throws(() => normalizeParams({ prompt: '   ' }), RequestError)
  assert.throws(() => normalizeParams({ prompt: 'x', negativePrompt: 'y' }), /unknown parameter: negativePrompt/)
  assert.throws(() => normalizeParams({ prompt: 'x', n: '2' }), RequestError)
  assert.throws(() => normalizeParams({ prompt: 'x', prompt_extend: 'yes' }), RequestError)
  assert.throws(() => normalizeParams({ prompt: 'x', watermark: 1 }), RequestError)
  assert.throws(() => normalizeParams(null), RequestError)
  assert.throws(() => normalizeParams([]), RequestError)
})

test('normalizeParams enforces documented bounds', () => {
  assert.throws(() => normalizeParams({ prompt: 'x', n: 0 }), /between 1 and 6/)
  assert.throws(() => normalizeParams({ prompt: 'x', n: 7 }), /between 1 and 6/)
  assert.throws(() => normalizeParams({ prompt: 'x', n: 1.5 }), /between 1 and 6/)
  assert.throws(() => normalizeParams({ prompt: 'x', seed: -1 }), /between 0 and 2147483647/)
  assert.throws(() => normalizeParams({ prompt: 'x', seed: 2_147_483_648 }), /between 0 and 2147483647/)
  assert.throws(() => normalizeParams({ prompt: 'x', seed: 1.5 }), /between 0 and 2147483647/)
  assert.throws(
    () => normalizeParams({ prompt: 'x', negative_prompt: 'a'.repeat(LIMITS.maxNegativePromptLength + 1) }),
    /at most 500 characters/,
  )
  assert.doesNotThrow(() => normalizeParams({ prompt: 'x', negative_prompt: 'a'.repeat(500) }))
})

test('buildRequestBody follows the multimodal-generation shape', () => {
  const params = normalizeParams({ prompt: 'a cat', size: '1024*1024', n: 2, seed: 7 })
  assert.deepEqual(buildRequestBody(params, 'qwen-image-3.0-pro'), {
    model: 'qwen-image-3.0-pro',
    input: { messages: [{ role: 'user', content: [{ text: 'a cat' }] }] },
    parameters: { size: '1024*1024', n: 2, seed: 7, prompt_extend: true, watermark: false },
  })
})

test('extractImages reads every choice and de-duplicates URLs', () => {
  const payload = {
    output: {
      choices: [
        { message: { content: [{ type: 'image', image: 'https://oss.test/a.png' }] } },
        { message: { content: [{ type: 'text', text: 'done' }, { type: 'image', image: { url: 'https://oss.test/b.png' } }] } },
      ],
    },
    usage: { output_width: 1024, output_height: 1024 },
  }
  const { images, usage } = extractImages(payload)
  assert.deepEqual(images, [{ url: 'https://oss.test/a.png' }, { url: 'https://oss.test/b.png' }])
  assert.deepEqual(usage, { output_width: 1024, output_height: 1024 })

  const duplicate = extractImages({
    output: { choices: [{ message: { content: [{ image: 'https://oss.test/a.png' }, { image: 'https://oss.test/a.png' }] } }] },
  })
  assert.equal(duplicate.images.length, 1)
})

test('extractImages explains an empty or failed payload', () => {
  assert.throws(() => extractImages({ output: { choices: [] } }), /contained no image URL/)
  assert.throws(() => extractImages({ code: 'InvalidParameter', message: 'size is invalid' }), /InvalidParameter/)
  assert.throws(() => extractImages('nope'), RequestError)
  assert.throws(() => extractImages(null), RequestError)
})

test('formatGatewayError prefers the service detail and truncates long bodies', () => {
  assert.equal(
    formatGatewayError(400, JSON.stringify({ code: 'InvalidParameter', message: 'size is invalid' })),
    'image gateway request failed with HTTP 400: InvalidParameter: size is invalid',
  )
  assert.equal(formatGatewayError(500, 'boom'), 'image gateway request failed with HTTP 500: boom')
  assert.equal(formatGatewayError(502, '   '), 'image gateway request failed with HTTP 502')
  assert.ok(formatGatewayError(400, 'x'.repeat(2000)).length < 600)
})