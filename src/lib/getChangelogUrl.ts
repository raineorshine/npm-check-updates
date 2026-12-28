import fs from 'node:fs/promises'
import path from 'node:path'
import hostedGitInfo from 'hosted-git-info'
import { type PackageFile } from '../types/PackageFile.ts'
import getRepoUrl from './getRepoUrl.ts'

/** Changelog file names, most likely first. Matched case-insensitively, with or without an extension. */
const CHANGELOG_NAMES = ['changelog', 'history', 'changes', 'release-notes', 'release_notes', 'releases', 'news']
const CHANGELOG_EXTENSIONS = ['', '.md', '.markdown', '.txt', '.rst', '.adoc']

/** Returns the name of the changelog file shipped in an installed package's folder, if any. */
async function findChangelogFile(dir: string): Promise<string | null> {
  let files: string[]
  try {
    files = (await fs.readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name)
  } catch (e) {
    return null
  }
  /** Ranks a file name by CHANGELOG_NAMES, or -1 if it is not a changelog. */
  const rank = (file: string) => {
    const lower = file.toLowerCase()
    const ext = path.extname(lower)
    return CHANGELOG_NAMES.indexOf(
      CHANGELOG_EXTENSIONS.includes(ext) ? lower.slice(0, lower.length - ext.length) : lower,
    )
  }
  const candidates = files.filter(file => rank(file) !== -1).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return candidates[0] ?? null
}

/** Parses a url with hosted-git-info without throwing. */
const fromUrl = (url: string) => {
  try {
    return hostedGitInfo.fromUrl(url)
  } catch (e) {
    return undefined
  }
}

/** Gets the hosted repository of a package from its repository field, or else from a homepage that points to a repository. */
function getHostedRepo(packageJson: PackageFile) {
  const repository = packageJson.repository
  const url = typeof repository === 'string' ? repository : repository?.url
  const directory =
    typeof repository === 'object' && typeof repository?.directory === 'string' ? repository.directory : ''
  const info = typeof url === 'string' ? fromUrl(url) : undefined
  if (info) return { info, directory }
  // packages without a repository field often point their homepage at the repository
  const homepageInfo =
    typeof packageJson.homepage === 'string' ? fromUrl(packageJson.homepage.replace(/#.*$/, '')) : undefined
  return homepageInfo ? { info: homepageInfo, directory: '' } : null
}

/**
 * Infers a link to the release notes or changelog of an installed package, best effort and without network requests.
 * In order: the changelog file the package ships, on its hosted repository; the GitHub releases matching the new version; the GitLab releases page; the package's homepage; its repository url.
 *
 * @param packageName A package name as listed in package.json's dependencies list
 * @param version The version being upgraded to
 * @param installed The installed package's folder and package.json, if it is installed
 * @returns A url, or null if none could be inferred
 */
async function getChangelogUrl(
  packageName: string,
  version: string,
  installed: { dir: string; packageJson: PackageFile } | null,
): Promise<string | null> {
  if (!installed) return null
  const { dir, packageJson } = installed
  const hosted = getHostedRepo(packageJson)

  if (hosted) {
    const changelogFile = await findChangelogFile(dir)
    if (changelogFile) {
      // browseFile links to a file (e.g. /blob/ on GitHub); it is missing from @types/hosted-git-info 3
      const info = hosted.info as typeof hosted.info & { browseFile: (filePath: string) => string }
      return info.browseFile(path.posix.join(hosted.directory, changelogFile))
    }
    const repoRoot = `https://${hosted.info.domain}/${hosted.info.user}/${hosted.info.project}`
    if (hosted.info.type === 'github') {
      return `${repoRoot}/releases?q=${encodeURIComponent(version)}&expanded=true`
    }
    if (hosted.info.type === 'gitlab') {
      return `${repoRoot}/-/releases`
    }
  }

  if (typeof packageJson.homepage === 'string' && /^https?:\/\//.test(packageJson.homepage)) {
    return packageJson.homepage
  }

  return getRepoUrl(packageName, packageJson)
}

export default getChangelogUrl
