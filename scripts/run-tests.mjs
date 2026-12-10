#!/usr/bin/env node
/**
 * Run every plugin's `node:test` suite from the repository root.
 *
 * The workflow calls this instead of a shell loop so the same command works on
 * Linux, macOS, and Windows runners.
 */

import { spawnSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * List plugin directories that declare a bundle and ship tests.
 * @returns {Promise<string[]>} directory names, sorted.
 */
async function discover() {
  const names = []
  for (const entry of await readdir(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'scripts') continue
    const directory = join(ROOT, entry.name)
    let manifest
    try {
      manifest = await readFile(join(directory, 'package.json'))
    } catch {
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(manifest)
    } catch {
      console.error(`${entry.name}: package.json is not valid JSON`)
      process.exitCode = 1
      continue
    }
    if (parsed?.dsh?.bundle === undefined) continue
    const tests = await readdir(join(directory, 'test')).catch(() => [])
    if (!tests.some(file => file.endsWith('.test.js'))) continue
    names.push(entry.name)
  }
  return names.sort()
}

const plugins = await discover()
if (plugins.length === 0) {
  console.error('No plugin test suites found.')
  process.exit(1)
}

let failed = 0
for (const plugin of plugins) {
  console.log(`\n::group::node --test (${plugin})`)
  const result = spawnSync(process.execPath, ['--test', 'test'], {
    cwd: join(ROOT, plugin),
    stdio: 'inherit',
  })
  console.log('::endgroup::')
  if (result.error !== undefined) {
    failed += 1
    console.error(`${plugin}: cannot start the test runner: ${result.error.message}`)
  } else if (result.status !== 0) {
    failed += 1
    console.error(`${plugin}: tests failed with exit code ${result.status}`)
  }
}

console.log(`\n${plugins.length} plugin(s) tested, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1