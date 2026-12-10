/**
 * Cross-platform download-directory resolution.
 *
 * The default output is the user's Downloads folder: `~/Downloads` on macOS and
 * Windows, and the XDG download directory on Linux when `user-dirs.dirs` names
 * one. Pure module apart from one optional config-file read.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Folder the plugin owns inside the user's Downloads directory. */
export const OUTPUT_FOLDER = 'media-studio'

/** A home or download directory the plugin cannot resolve. */
export class PathError extends Error {
  /**
   * @param {string} message - readable explanation.
   */
  constructor(message) {
    super(message)
    this.name = 'PathError'
  }
}

/**
 * Resolve the current user's home directory.
 * @returns {string} absolute home directory.
 */
export function homeDirectory() {
  const home = homedir()
  if (typeof home !== 'string' || home.length === 0) {
    throw new PathError('cannot resolve the home directory; set outputDir to an absolute path')
  }
  return home
}

/**
 * Expand a leading `~` to the home directory. `~other-user` paths are left
 * untouched because this plugin never guesses another account's home.
 * @param {string} value - configured path.
 * @param {string} [home] - home directory, resolved when omitted.
 * @returns {string} the expanded path.
 */
export function expandHome(value, home = homeDirectory()) {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

/**
 * Read `XDG_DOWNLOAD_DIR` from the XDG user-dirs configuration.
 * @param {object} [options] - resolution inputs.
 * @param {NodeJS.ProcessEnv} [options.env] - environment variables.
 * @param {string} [options.home] - home directory.
 * @param {(path: string) => string} [options.readFile] - file reader for tests.
 * @returns {string | undefined} the configured absolute directory, or undefined.
 */
export function xdgDownloadDirectory({ env = process.env, home = homeDirectory(), readFile = path => readFileSync(path, 'utf8') } = {}) {
  const configHome = env.XDG_CONFIG_HOME ?? join(home, '.config')
  let text
  try {
    text = readFile(join(configHome, 'user-dirs.dirs'))
  } catch {
    return undefined
  }
  const match = /^[ \t]*XDG_DOWNLOAD_DIR[ \t]*=[ \t]*"(.*)"[ \t]*$/m.exec(text)
  if (match === null) return undefined
  const expanded = match[1].replace(/\$\{?HOME\}?/g, home)
  // A bare "$HOME" (or "$HOME/") is how the XDG spec disables a directory.
  const trimmed = expanded.endsWith('/') ? expanded.slice(0, -1) : expanded
  if (trimmed.length === 0 || trimmed === home) return undefined
  return trimmed
}

/**
 * Resolve the platform's Downloads directory, before the plugin subfolder.
 * @param {object} [options] - resolution inputs.
 * @param {NodeJS.Platform} [options.platform] - target platform.
 * @param {NodeJS.ProcessEnv} [options.env] - environment variables.
 * @param {string} [options.home] - home directory.
 * @param {(path: string) => string} [options.readFile] - file reader for tests.
 * @returns {string} absolute Downloads directory.
 */
export function downloadsDirectory({
  platform = process.platform,
  env = process.env,
  home = homeDirectory(),
  readFile,
} = {}) {
  if (platform === 'linux') {
    const xdg = xdgDownloadDirectory(readFile === undefined ? { env, home } : { env, home, readFile })
    if (xdg !== undefined) return xdg
  }
  // macOS and Windows use a fixed Downloads directory under the home folder.
  return join(home, 'Downloads')
}

/**
 * Resolve the directory generated media lands in: the platform Downloads
 * directory plus a `media-studio` subfolder, so the user's own downloads stay
 * separate from generated files.
 * @param {object} [options] - resolution inputs accepted by {@link downloadsDirectory}.
 * @returns {string} absolute output directory.
 */
export function defaultDownloadDirectory(options) {
  return join(downloadsDirectory(options), OUTPUT_FOLDER)
}