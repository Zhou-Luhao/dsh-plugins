import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import {
  ConfigError,
  DEFAULT_CONFIG,
  endpointUrl,
  imageDirectory,
  resolveConfig,
} from '../lib/config.js'

test('defaults fill every field when config is absent', () => {
  for (const raw of [undefined, null, {}]) {
    assert.deepEqual(resolveConfig(raw), DEFAULT_CONFIG)
  }
  assert.deepEqual(resolveConfig({}), resolveConfig(undefined))
})

test('partial overrides keep the remaining defaults', () => {
  const resolved = resolveConfig({ outputDir: 'shots', image: { model: 'qwen-image-2.0' } })
  assert.equal(resolved.outputDir, 'shots')
  assert.equal(resolved.image.model, 'qwen-image-2.0')
  assert.equal(resolved.image.endpoint, DEFAULT_CONFIG.image.endpoint)
  assert.equal(resolved.baseURL, DEFAULT_CONFIG.baseURL)
  assert.equal(resolved.apiKeyEnv, DEFAULT_CONFIG.apiKeyEnv)
  assert.equal(resolved.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs)
  assert.equal(resolved.toolTimeoutMs, DEFAULT_CONFIG.toolTimeoutMs)
})

test('resolved config is frozen', () => {
  const resolved = resolveConfig({})
  assert.ok(Object.isFrozen(resolved))
  assert.ok(Object.isFrozen(resolved.image))
})

test('a credential name must be a shell identifier', () => {
  assert.equal(resolveConfig({ apiKeyEnv: 'MY_KEY_2' }).apiKeyEnv, 'MY_KEY_2')
  for (const bad of ['', '  ', '1KEY', 'with-dash', 'with space']) {
    assert.throws(() => resolveConfig({ apiKeyEnv: bad }), ConfigError, `accepted ${JSON.stringify(bad)}`)
  }
  assert.throws(() => resolveConfig({ apiKeyEnv: 7 }), ConfigError)
})

test('baseURL must be an absolute http(s) URL without a trailing slash', () => {
  assert.equal(resolveConfig({ baseURL: 'https://example.test/api/' }).baseURL, 'https://example.test/api')
  assert.throws(() => resolveConfig({ baseURL: 'example.test' }), ConfigError)
  assert.throws(() => resolveConfig({ baseURL: 'ftp://example.test' }), ConfigError)
  assert.throws(() => resolveConfig({ baseURL: '' }), ConfigError)
})

test('outputDir must name a directory', () => {
  assert.equal(resolveConfig({ outputDir: 'out//' }).outputDir, 'out')
  assert.throws(() => resolveConfig({ outputDir: '' }), ConfigError)
  assert.throws(() => resolveConfig({ outputDir: '   ' }), ConfigError)
  assert.throws(() => resolveConfig({ outputDir: 42 }), ConfigError)
})

test('timeouts must be positive integers', () => {
  assert.equal(resolveConfig({ requestTimeoutMs: 1000 }).requestTimeoutMs, 1000)
  for (const bad of [0, -1, 1.5, '180000']) {
    assert.throws(() => resolveConfig({ requestTimeoutMs: bad }), ConfigError, `accepted ${String(bad)}`)
  }
  assert.throws(() => resolveConfig({ toolTimeoutMs: 0 }), ConfigError)
})

test('unknown keys are rejected by name', () => {
  assert.throws(() => resolveConfig({ outputdir: 'x' }), /unknown media-studio config key: outputdir/)
  assert.throws(() => resolveConfig({ image: { modle: 'x' } }), /image\.modle/)
  assert.throws(() => resolveConfig({ image: 'x' }), ConfigError)
  assert.throws(() => resolveConfig({ image: [] }), ConfigError)
})

test('the endpoint path gets exactly one leading slash', () => {
  assert.equal(resolveConfig({ image: { endpoint: 'v1/images' } }).image.endpoint, '/v1/images')
  assert.equal(resolveConfig({ image: { endpoint: '//v1/images//' } }).image.endpoint, '/v1/images')
  assert.throws(() => resolveConfig({ image: { endpoint: 'v1 images' } }), ConfigError)
  assert.throws(() => resolveConfig({ image: { endpoint: '' } }), ConfigError)
})

test('endpointUrl joins base URL and path', () => {
  const resolved = resolveConfig({})
  assert.equal(
    endpointUrl(resolved),
    'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  )
})

test('imageDirectory appends images under the configured output directory', () => {
  const resolved = resolveConfig({ outputDir: 'generated-media' })
  assert.equal(imageDirectory(resolved, '/work'), resolve('/work/generated-media/images'))
  const absolute = resolveConfig({ outputDir: '/tmp/shots' })
  assert.equal(imageDirectory(absolute, '/work'), resolve('/tmp/shots/images'))
})