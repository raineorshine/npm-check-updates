import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import getChangelogUrl from '../src/lib/getChangelogUrl.ts'
import { type PackageFile } from '../src/types/PackageFile.ts'
import makeTempDir from './helpers/makeTempDir.ts'
import removeDir from './helpers/removeDir.ts'

describe('getChangelogUrl', () => {
  let tempDir: string

  beforeAll(async () => {
    tempDir = await makeTempDir()
  })

  afterAll(async () => {
    await removeDir(tempDir)
  })

  /** Creates an installed package folder with the given files. */
  const installed = async (name: string, packageJson: PackageFile, files: string[] = []) => {
    const dir = path.join(tempDir, name)
    await fs.mkdir(dir, { recursive: true })
    for (const file of files) await fs.writeFile(path.join(dir, file), '')
    return { dir, packageJson }
  }

  it('returns null if the package is not installed', async () => {
    expect(await getChangelogUrl('not-installed', '1.0.0', null)).toBeNull()
  })

  it('links to the GitHub releases matching the new version', async () => {
    const pkg = await installed('github', { repository: 'github:user/repo' })
    expect(await getChangelogUrl('github', '2.0.0', pkg)).toBe(
      'https://github.com/user/repo/releases?q=2.0.0&expanded=true',
    )
  })

  it('links to the changelog file the package ships, in its directory of a monorepo', async () => {
    const pkg = await installed(
      'mono',
      { repository: { url: 'git+https://github.com/user/mono.git', directory: 'packages/mono' } },
      ['CHANGELOG.md', 'README.md'],
    )
    expect(await getChangelogUrl('mono', '1.1.0', pkg)).toBe(
      'https://github.com/user/mono/blob/HEAD/packages/mono/CHANGELOG.md',
    )
  })

  it('prefers CHANGELOG over HISTORY and ignores other files', async () => {
    const pkg = await installed('both', { repository: 'user/both' }, ['History.md', 'changelog', 'changelog.old.md'])
    expect(await getChangelogUrl('both', '1.0.0', pkg)).toBe('https://github.com/user/both/blob/HEAD/changelog')
  })

  it('links to the GitLab releases page', async () => {
    const pkg = await installed('gitlab', { repository: 'gitlab:group/project' })
    expect(await getChangelogUrl('gitlab', '1.0.0', pkg)).toBe('https://gitlab.com/group/project/-/releases')
  })

  it('uses a homepage that points to a GitHub repository when there is no repository field', async () => {
    const pkg = await installed('homepage-github', { homepage: 'https://github.com/user/site#readme' })
    expect(await getChangelogUrl('homepage-github', '3.0.0', pkg)).toBe(
      'https://github.com/user/site/releases?q=3.0.0&expanded=true',
    )
  })

  it('falls back to the homepage', async () => {
    const pkg = await installed('homepage', { homepage: 'https://example.com/docs' })
    expect(await getChangelogUrl('homepage', '1.0.0', pkg)).toBe('https://example.com/docs')
  })

  it('falls back to the repository url of an unknown host', async () => {
    const pkg = await installed('unknown-host', { repository: { url: 'https://git.example.com/some/repo' } })
    expect(await getChangelogUrl('unknown-host', '1.0.0', pkg)).toBe('https://git.example.com/some/repo')
  })

  it('returns null without repository or homepage', async () => {
    const pkg = await installed('bare', {})
    expect(await getChangelogUrl('bare', '1.0.0', pkg)).toBeNull()
  })
})
