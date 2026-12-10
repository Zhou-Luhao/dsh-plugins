import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import {
  ConfigError,
  DEFAULT_CONFIG,
  endpointUrl,
  imageDirectory,
  needsWorkingDirectory,
  resolveConfig,
} from '../lib/config.js'

/** Deterministic resolution inputs for path assertions. */
const DARWIN_HOME = join('/Users', 'tester')
const DARWIN = { platform: 'darwin', env: {}, home: DARWIN_HOME }

test('an empty config resolves every default', () => {
  const resolved = resolveConfig({}, DARWIN)
  assert.equal(resolved.apiKeyEnv, DEFAULT_CONFIG.apiKeyEnv)
  assert.equal(resolved.baseURL, DEFAULT_CONFIG.baseURL)
  assert.equal(resolved.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs)
  assert.equal(resolved.toolTimeoutMs, DEFAULT_CONFIG.toolTimeoutMs)
  assert.deepEqual(resolved.image, DEFAULT_CONFIG.image)
  // The portable spec expands to the platform folder.
  assert.equal(resolved.outputDir, join(DARWIN_HOME, 'Downloads', 'media-studio'))
  assert.notEqual(resolved.outputDir, DEFAULT_CONFIG.outputDir)
})

test('absent, null, and empty configs agree', () => {
  assert.deepEqual(resolveConfig(undefined, DARWIN), resolveConfig(null, DARWIN))
  assert.deepEqual(resolveConfig({}, DARWIN), resolveConfig(undefined, DARWIN))
})

test('partial overrides keep the remaining defaults', () => {
  const resolved = resolveConfig({ outputDir: 'shots', image: { model: 'qwen-image-2.0' } }, DARWIN)
  assert.equal(resolved.outputDir, 'shots')
  assert.equal(resolved.image.model, 'qwen-image-2.0')
  assert.equal(resolved.image.endpoint, DEFAULT_CONFIG.image.endpoint)
  assert.equal(resolved.baseURL, DEFAULT_CONFIG.baseURL)
  assert.equal(resolved.apiKeyEnv, DEFAULT_CONFIG.apiKeyEnv)
  assert.equal(resolved.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs)
  assert.equal(resolved.toolTimeoutMs, DEFAULT_CONFIG.toolTimeoutMs)
})

test('resolved config is frozen', () => {
  const resolved = resolveConfig({}, DARWIN)
  assert.ok(Object.isFrozen(resolved))
  assert.ok(Object.isFrozen(resolved.image))
})

test('the default directory follows the platform', () => {
  assert.equal(resolveConfig({}, { platform: 'darwin', env: {}, home: '/h' }).outputDir, join('/h', 'Downloads', 'media-studio'))
  assert.equal(resolveConfig({}, { platform: 'win32', env: {}, home: 'C:\\Users\\t' }).outputDir, join('C:\\Users\\t', 'Downloads', 'media-studio'))
  assert.equal(resolveConfig({}, { platform: 'linux', env: {}, home: '/h' }).outputDir, join('/h', 'Downloads', 'media-studio'))
  // Linux honours a localized XDG download directory.
  const linux = resolveConfig({}, {
    platform: 'linux',
    env: {},
    home: '/h',
    readFile: () => 'XDG_DOWNLOAD_DIR="$HOME/下载"\n',
  })
  assert.equal(linux.outputDir, join('/h', '下载', 'media-studio'))
})

test('an explicit directory expands a leading tilde and keeps relative paths', () => {
  assert.equal(resolveConfig({ outputDir: '~/Pictures' }, DARWIN).outputDir, join(DARWIN_HOME, 'Pictures'))
  assert.equal(resolveConfig({ outputDir: '~/Pictures/' }, DARWIN).outputDir, join(DARWIN_HOME, 'Pictures'))
  assert.equal(resolveConfig({ outputDir: 'shots' }, DARWIN).outputDir, 'shots')
  assert.equal(resolveConfig({ outputDir: '/var/shots/' }, DARWIN).outputDir, '/var/shots')
  assert.equal(resolveConfig({ outputDir: '~' }, DARWIN).outputDir, DARWIN_HOME)
})

test('a credential name must be a shell identifier', () => {
  assert.equal(resolveConfig({ apiKeyEnv: 'MY_KEY_2' }, DARWIN).apiKeyEnv, 'MY_KEY_2')
  for (const bad of ['', '  ', '1KEY', 'with-dash', 'with space']) {
    assert.throws(() => resolveConfig({ apiKeyEnv: bad }, DARWIN), ConfigError, `accepted ${JSON.stringify(bad)}`)
  }
  assert.throws(() => resolveConfig({ apiKeyEnv: 7 }, DARWIN), ConfigError)
})

test('baseURL must be an absolute http(s) URL without a trailing slash', () => {
  assert.equal(resolveConfig({ baseURL: 'https://example.test/api/' }, DARWIN).baseURL, 'https://example.test/api')
  assert.throws(() => resolveConfig({ baseURL: 'example.test' }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ baseURL: 'ftp://example.test' }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ baseURL: '' }, DARWIN), ConfigError)
})

test('outputDir must name a directory', () => {
  assert.throws(() => resolveConfig({ outputDir: '' }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ outputDir: '   ' }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ outputDir: 42 }, DARWIN), ConfigError)
  // A bare tilde names the home directory itself, which is allowed.
  assert.equal(resolveConfig({ outputDir: '~/' }, DARWIN).outputDir, '/Users/tester')
})

test('timeouts must be positive integers', () => {
  assert.equal(resolveConfig({ requestTimeoutMs: 1000 }, DARWIN).requestTimeoutMs, 1000)
  for (const bad of [0, -1, 1.5, '180000']) {
    assert.throws(() => resolveConfig({ requestTimeoutMs: bad }, DARWIN), ConfigError, `accepted ${String(bad)}`)
  }
  assert.throws(() => resolveConfig({ toolTimeoutMs: 0 }, DARWIN), ConfigError)
})

test('unknown keys are rejected by name', () => {
  assert.throws(() => resolveConfig({ outputdir: 'x' }, DARWIN), /unknown media-studio config key: outputdir/)
  assert.throws(() => resolveConfig({ image: { modle: 'x' } }, DARWIN), /image\.modle/)
  assert.throws(() => resolveConfig({ image: 'x' }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ image: [] }, DARWIN), ConfigError)
})

test('the endpoint path gets exactly one leading slash', () => {
  assert.equal(resolveConfig({ image: { endpoint: 'v1/images' } }, DARWIN).image.endpoint, '/v1/images')
  assert.equal(resolveConfig({ image: { endpoint: '//v1/images//' } }, DARWIN).image.endpoint, '/v1/images')
  assert.throws(() => resolveConfig({ image: { endpoint: 'v1 images' } }, DARWIN), ConfigError)
  assert.throws(() => resolveConfig({ image: { endpoint: '' } }, DARWIN), ConfigError)
})

test('endpointUrl joins base URL and path', () => {
  const resolved = resolveConfig({}, DARWIN)
  assert.equal(
    endpointUrl(resolved),
    'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  )
})

test('imageDirectory uses an absolute directory as-is and resolves a relative one', () => {
  const absolute = resolveConfig({ outputDir: '/tmp/shots' }, DARWIN)
  assert.equal(imageDirectory(absolute, '/work'), '/tmp/shots')
  const relative = resolveConfig({ outputDir: 'generated-media' }, DARWIN)
  assert.equal(imageDirectory(relative, '/work'), resolve('/work/generated-media'))
  assert.equal(needsWorkingDirectory(absolute), false)
  assert.equal(needsWorkingDirectory(relative), true)
})