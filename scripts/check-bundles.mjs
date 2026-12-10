#!/usr/bin/env node
/**
 * Validate every plugin bundle in this repository against the conventions in
 * `README.md`: manifest fields, exports, patch, locale metadata, icon limits,
 * and the zero-runtime-dependency rule.
 *
 * Zero dependencies on purpose: CI runs it on a bare Node installation, and a
 * checker that needed its own lockfile would be a second thing to maintain.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Package name prefix every bundle in this repository must use. */
const NAME_PREFIX = '@dsh-plugins/'

/** Icon limits from the DSH bundle contract. */
const ICON_MAX_BYTES = 256 * 1024

/** Runtime import sources a zero-dependency bundle must not use. */
const FORBIDDEN_SOURCES = [
  [/(?:^|\n)\s*(?:import|export)\b[^\n]*?\bfrom\s*['"]@deepseek-ai\//, 'static import of @deepseek-ai/*'],
  [/\bimport\s*\(\s*['"]@deepseek-ai\//, 'dynamic import of @deepseek-ai/*'],
  [/\brequire\s*\(\s*['"]@deepseek-ai\//, 'require of @deepseek-ai/*'],
]

/**
 * Read a UTF-8 file, returning undefined when it does not exist.
 * @param {string} path - absolute path.
 * @returns {Promise<string | undefined>} file contents.
 */
async function readOptional(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Remove block comments so JSDoc type references do not look like runtime imports.
 * @param {string} source - module source.
 * @returns {string} source without `/* ... *\/` comments.
 */
function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * List module files under a plugin, skipping tests and dependencies.
 * @param {string} directory - plugin root.
 * @returns {Promise<string[]>} absolute module paths.
 */
async function moduleFiles(directory) {
  const files = []
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        const name = entry.name
        if (name === 'node_modules' || name === 'test' || name === 'docs') continue
        await walk(path)
      } else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) {
        files.push(path)
      }
    }
  }
  await walk(directory)
  return files
}

/**
 * Check that an exported resource exists on disk.
 * @param {unknown} value - export target (string or conditional object).
 * @returns {string | undefined} the referenced relative path.
 */
function exportPath(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const target = value.default ?? value.import ?? value.require
    if (typeof target === 'string') return target
  }
  return undefined
}

/**
 * Validate one plugin directory.
 * @param {string} directory - absolute plugin root.
 * @param {string} name - directory name, which must match the package name.
 * @returns {Promise<string[]>} violations in report order.
 */
async function checkPlugin(directory, name) {
  const errors = []
  const fail = message => errors.push(message)
  const packagePath = join(directory, 'package.json')
  const text = await readOptional(packagePath)
  if (text === undefined) return ['package.json is missing']

  let pkg
  try {
    pkg = JSON.parse(text)
  } catch (error) {
    return [`package.json is not valid JSON: ${error.message}`]
  }

  if (pkg.name !== `${NAME_PREFIX}${name}`) {
    fail(`package name must be "${NAME_PREFIX}${name}" (got ${JSON.stringify(pkg.name)})`)
  }
  if (pkg.private !== true) fail('package must declare "private": true')
  if (pkg.type !== 'module') fail('package must declare "type": "module"')
  if (typeof pkg.description !== 'string' || pkg.description.trim().length === 0) {
    fail('package must declare a description')
  }

  const patch = pkg?.dsh?.bundle?.patch
  if (typeof patch !== 'string') {
    fail('package must declare dsh.bundle.patch')
  } else if (await readOptional(join(directory, patch)) === undefined) {
    fail(`dsh.bundle.patch points at a missing file: ${patch}`)
  }

  for (const key of ['dependencies', 'peerDependencies']) {
    if (Object.keys(pkg[key] ?? {}).length > 0) fail(`${key} must stay empty: bundles ship no runtime dependencies`)
  }

  const exports = pkg.exports ?? {}
  for (const key of ['.', './locale/*.json', './icon']) {
    if (exports[key] === undefined) fail(`package must export "${key}"`)
  }
  const entry = exportPath(exports['.'])
  if (entry === undefined) fail('package export "." must point at the plugin entry module')
  else if (await readOptional(join(directory, entry)) === undefined) fail(`package export "." points at a missing file: ${entry}`)

  const iconExport = exportPath(exports['./icon'])
  if (iconExport !== undefined && await readOptional(join(directory, iconExport)) === undefined) {
    fail(`package export "./icon" points at a missing file: ${iconExport}`)
  }

  const files = Array.isArray(pkg.files) ? pkg.files : []
  if (files.length === 0) fail('package must declare the files it ships')
  for (const required of ['locale/*.json', 'cordis.patch.yml', 'index.js', 'README.md']) {
    if (!files.includes(required)) fail(`package "files" must include ${required}`)
  }
  const iconFile = iconExport?.replace(/^\.\//, '')
  if (iconFile !== undefined && !files.includes(iconFile)) fail(`package "files" must include ${iconFile}`)

  await checkLocales(directory, fail)
  await checkPatch(directory, name, patch, fail)
  await checkIcon(directory, iconFile ?? 'icon.svg', fail)
  await checkModules(directory, fail)

  const testFiles = await readdir(join(directory, 'test')).catch(() => [])
  if (!testFiles.some(file => file.endsWith('.test.js'))) {
    fail('plugin must ship at least one test/*.test.js')
  }

  if (await readOptional(join(directory, 'README.md')) === undefined) {
    fail('plugin must ship a README.md')
  }

  return errors
}

/**
 * Validate localized display metadata.
 * @param {string} directory - plugin root.
 * @param {(message: string) => void} fail - violation sink.
 * @returns {Promise<void>} resolves after checking.
 */
async function checkLocales(directory, fail) {
  for (const locale of ['en', 'zh']) {
    const path = join(directory, 'locale', `${locale}.json`)
    const text = await readOptional(path)
    if (text === undefined) {
      fail(`locale/${locale}.json is missing`)
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      fail(`locale/${locale}.json is not valid JSON: ${error.message}`)
      continue
    }
    for (const field of ['title', 'description']) {
      const value = parsed?.meta?.[field]
      if (typeof value !== 'string' || value.trim().length === 0) {
        fail(`locale/${locale}.json must provide meta.${field}`)
      }
    }
  }
}

/**
 * Validate the loader patch shape without pulling in a YAML parser.
 * @param {string} directory - plugin root.
 * @param {string} name - plugin directory name.
 * @param {string | undefined} patch - declared patch path.
 * @param {(message: string) => void} fail - violation sink.
 * @returns {Promise<void>} resolves after checking.
 */
async function checkPatch(directory, name, patch, fail) {
  if (typeof patch !== 'string') return
  const text = await readOptional(join(directory, patch))
  if (text === undefined) return
  if (/\t/.test(text)) fail(`${patch} must use spaces, not tabs`)
  const firstContent = text.split('\n').find(line => line.trim().length > 0 && !line.trim().startsWith('#'))
  if (firstContent === undefined || !firstContent.trimStart().startsWith('-')) {
    fail(`${patch} must be a top-level YAML array of patch entries`)
  }
  if (!new RegExp(`^\\s*(?:-\\s*)?id:\\s*${name}\\s*$`, 'm').test(text)) {
    fail(`${patch} must insert a row whose id is "${name}"`)
  }
  if (!text.includes(`name: '${NAME_PREFIX}${name}'`) && !text.includes(`name: "${NAME_PREFIX}${name}"`)) {
    fail(`${patch} must insert a row whose name is "${NAME_PREFIX}${name}"`)
  }
}

/**
 * Validate the icon's existence, size, and self-contained geometry contract.
 * @param {string} directory - plugin root.
 * @param {string} iconPath - icon path relative to the plugin root.
 * @param {(message: string) => void} fail - violation sink.
 * @returns {Promise<void>} resolves after checking.
 */
async function checkIcon(directory, iconPath, fail) {
  const absolute = join(directory, iconPath)
  const info = await stat(absolute).catch(() => undefined)
  if (info === undefined) {
    fail(`icon is missing: ${iconPath}`)
    return
  }
  if (info.size > ICON_MAX_BYTES) fail(`icon must stay under 256 KiB (got ${info.size} bytes)`)
  if (!iconPath.endsWith('.svg')) return
  const text = await readFile(absolute, 'utf8')
  const svg = /<svg\b[^>]*>/.exec(text)?.[0] ?? ''
  if (!/\bwidth="36"/.test(svg) || !/\bheight="36"/.test(svg)) fail('icon must declare width="36" height="36"')
  if (!/\bviewBox="0 0 36 36"/.test(svg)) fail('icon must declare viewBox="0 0 36 36"')
  for (const forbidden of ['<script', '<style', 'foreignObject', '<image', '<text']) {
    if (text.includes(forbidden)) fail(`icon must not contain ${forbidden}`)
  }
}

/**
 * Enforce the zero-runtime-dependency rule by scanning shipped modules.
 * @param {string} directory - plugin root.
 * @param {(message: string) => void} fail - violation sink.
 * @returns {Promise<void>} resolves after checking.
 */
async function checkModules(directory, fail) {
  for (const file of await moduleFiles(directory)) {
    const source = stripBlockComments(await readFile(file, 'utf8'))
    for (const [pattern, description] of FORBIDDEN_SOURCES) {
      if (pattern.test(source)) fail(`${relative(directory, file)}: ${description} breaks the zero-dependency rule`)
    }
  }
}

/**
 * Discover plugin directories and report every violation.
 * @returns {Promise<number>} process exit code.
 */
async function main() {
  const entries = await readdir(ROOT, { withFileTypes: true })
  const plugins = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (entry.name === 'node_modules' || entry.name === 'scripts') continue
    const manifest = await readOptional(join(ROOT, entry.name, 'package.json'))
    if (manifest === undefined) continue
    let parsed
    try {
      parsed = JSON.parse(manifest)
    } catch {
      plugins.push({ name: entry.name, errors: ['package.json is not valid JSON'] })
      continue
    }
    if (parsed?.dsh?.bundle === undefined) continue
    plugins.push({ name: entry.name, errors: await checkPlugin(join(ROOT, entry.name), entry.name) })
  }

  if (plugins.length === 0) {
    console.error('No plugin bundles found at the repository root.')
    return 1
  }

  let failed = 0
  for (const plugin of plugins) {
    if (plugin.errors.length === 0) {
      console.log(`ok   ${plugin.name}`)
      continue
    }
    failed += 1
    console.error(`fail ${plugin.name}`)
    for (const error of plugin.errors) console.error(`     - ${error}`)
  }

  console.log(`\n${plugins.length} bundle(s) checked, ${failed} failed`)
  return failed === 0 ? 0 : 1
}

process.exitCode = await main()