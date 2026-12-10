import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import {
  OUTPUT_FOLDER,
  PathError,
  defaultDownloadDirectory,
  downloadsDirectory,
  expandHome,
  homeDirectory,
  xdgDownloadDirectory,
} from '../lib/paths.js'

test('homeDirectory resolves an absolute home', () => {
  const home = homeDirectory()
  assert.equal(typeof home, 'string')
  assert.ok(home.length > 0)
})

test('expandHome expands only the leading tilde', () => {
  const home = join('/home', 'tester')
  assert.equal(expandHome('~', home), home)
  assert.equal(expandHome('~/Pictures', home), join(home, 'Pictures'))
  assert.equal(expandHome('~/Pictures/2026', home), join(home, 'Pictures', '2026'))
  assert.equal(expandHome('~other/shots', home), '~other/shots')
  assert.equal(expandHome('/absolute/path', home), '/absolute/path')
  assert.equal(expandHome('relative/path', home), 'relative/path')
  assert.equal(expandHome('', home), '')
})

test('xdgDownloadDirectory reads the XDG configuration', () => {
  const home = join('/home', 'tester')
  const readFile = text => () => text

  // The XDG value is a POSIX path; only `$HOME` is substituted, so the rest
  // keeps the separator the configuration file uses.
  assert.equal(
    xdgDownloadDirectory({ env: {}, home, readFile: readFile('XDG_DOWNLOAD_DIR="$HOME/Downloads"\n') }),
    `${home}/Downloads`,
  )
  assert.equal(
    xdgDownloadDirectory({ env: {}, home, readFile: readFile('XDG_DOCUMENTS_DIR="$HOME/Documents"\nXDG_DOWNLOAD_DIR="$HOME/下载"\n') }),
    `${home}/下载`,
  )
  assert.equal(
    xdgDownloadDirectory({ env: { XDG_CONFIG_HOME: '/custom/config' }, home, readFile: () => { throw new Error('ENOENT') } }),
    undefined,
  )
  // A missing file, a missing key, and the disabled "$HOME" form all decline.
  assert.equal(xdgDownloadDirectory({ home, readFile: readFile('XDG_DOWNLOAD_DIR="$HOME"\n') }), undefined)
  assert.equal(xdgDownloadDirectory({ home, readFile: readFile('XDG_DOWNLOAD_DIR="$HOME/"\n') }), undefined)
  assert.equal(xdgDownloadDirectory({ home, readFile: readFile('XDG_DOWNLOAD_DIR=""\n') }), undefined)
  assert.equal(xdgDownloadDirectory({ home, readFile: readFile('XDG_DOCUMENTS_DIR="$HOME/Documents"\n') }), undefined)
})

test('downloadsDirectory matches each platform convention', () => {
  const home = join('/home', 'tester')
  assert.equal(downloadsDirectory({ platform: 'darwin', env: {}, home }), join(home, 'Downloads'))
  assert.equal(downloadsDirectory({ platform: 'win32', env: {}, home }), join(home, 'Downloads'))
  assert.equal(downloadsDirectory({ platform: 'linux', env: {}, home }), join(home, 'Downloads'))
  assert.equal(
    downloadsDirectory({ platform: 'linux', env: {}, home, readFile: () => 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n' }),
    join(home, 'Downloads'),
  )
  assert.equal(
    downloadsDirectory({ platform: 'linux', env: {}, home, readFile: () => 'XDG_DOWNLOAD_DIR="$HOME/dl"\n' }),
    join(home, 'dl'),
  )
})

test('defaultDownloadDirectory appends the plugin folder', () => {
  const home = join('/home', 'tester')
  assert.equal(OUTPUT_FOLDER, 'media-studio')
  assert.equal(
    defaultDownloadDirectory({ platform: 'darwin', env: {}, home }),
    join(home, 'Downloads', 'media-studio'),
  )
  assert.equal(
    defaultDownloadDirectory({ platform: 'win32', env: {}, home }),
    join(home, 'Downloads', 'media-studio'),
  )
  assert.equal(
    defaultDownloadDirectory({ platform: 'linux', env: {}, home, readFile: () => 'XDG_DOWNLOAD_DIR="$HOME/dl"\n' }),
    join(home, 'dl', 'media-studio'),
  )
})

test('PathError names the failure', () => {
  assert.equal(new PathError('x').name, 'PathError')
})