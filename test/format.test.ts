import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import spawn from 'spawn-please'
import { describe, expect, it } from 'vitest'
import ncu from '../src/index.ts'
import formatTimeAgo from '../src/lib/formatTimeAgo.ts'
import makeTempDir from './helpers/makeTempDir.ts'
import removeDir from './helpers/removeDir.ts'
import stubVersions from './helpers/stubVersions.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const bin = path.join(__dirname, '../build/cli.js')

describe('format', () => {
  it('--format dep', async () => {
    const stub = stubVersions(
      {
        'ncu-test-v2': '2.0.0',
        'ncu-test-tag': '2.0.0',
        'ncu-test-peer-update': '2.0.0',
        'ncu-test-return-version': '2.0.0',
      },
      { spawn: true },
    )
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'ncu-test-v2': '^1.0.0',
        },
        devDependencies: {
          'ncu-test-tag': '^1.0.0',
        },
        peerDependencies: {
          'ncu-test-peer-update': '^1.0.0',
        },
        optionalDependencies: {
          'ncu-test-return-version': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      const { stdout } = await spawn(
        'node',
        // -u was added to avoid accidentally matching dev, peer, optional from "Run ncu --dep prod,dev,peer,optional --format dep -u to upgrade package.json"
        [bin, '--dep', 'prod,dev,peer,optional', '--format', 'dep', '-u'],
        {},
        { cwd: tempDir },
      )

      expect(stdout).toContain('dev')
      expect(stdout).toContain('peer')
      expect(stdout).toContain('optional')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  describe('diff', () => {
    it('basic', async () => {
      const tempDir = await makeTempDir()
      const pkgFile = path.join(tempDir, 'package.json')
      await fs.writeFile(
        pkgFile,
        JSON.stringify({
          dependencies: {
            'ncu-test-v2': '^1.0.0',
          },
        }),
        'utf-8',
      )
      try {
        const { stdout } = await spawn('node', [bin, '--format', 'diff'], {}, { cwd: tempDir })
        expect(stdout).toContain('https://npmdiff.dev/ncu-test-v2/1.0.0/2.0.0')
      } finally {
        await removeDir(tempDir)
      }
    })

    // https://github.com/raineorshine/npm-check-updates/pull/1603/changes/BASE..4ab36b01b5f90e8d2563361a3b18ed2b3f9d2280#r2865386584
    it('encodeURIComponent', async () => {
      const tempDir = await makeTempDir()
      const pkgFile = path.join(tempDir, 'package.json')
      await fs.writeFile(
        pkgFile,
        JSON.stringify({
          dependencies: {
            '@types/jsonlines': '0.1.0',
          },
        }),
        'utf-8',
      )
      try {
        const { stdout } = await spawn('node', [bin, '--format', 'diff'], {}, { cwd: tempDir })
        // purposefully omit 'to' version since this is a live package
        expect(stdout).toContain('https://npmdiff.dev/%40types%2Fjsonlines/0.1.0/')
      } finally {
        await removeDir(tempDir)
      }
    })
  })

  // do not stubVersions here, because we need to test if time is parsed correctly from npm-registry-fetch
  it('--format time', async () => {
    const timestamp = '2020-04-27T21:48:11.660Z'
    const packageData = {
      dependencies: {
        'ncu-test-v2': '^1.0.0',
      },
    }
    const { stdout } = await spawn('node', [bin, '--format', 'time', '--stdin'], { stdin: JSON.stringify(packageData) })
    const expectedString = formatTimeAgo(timestamp)
    expect(stdout).toContain(expectedString)
  })

  it('--format repo', async () => {
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'modern-diacritics': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      await spawn('npm', ['install'], {}, { cwd: tempDir })
      const { stdout } = await spawn('node', [bin, '--format', 'repo'], {}, { cwd: tempDir })
      expect(stdout).toContain('https://github.com/Mitsunee/modern-diacritics')
    } finally {
      await removeDir(tempDir)
    }
  })

  it('--format changelog', async () => {
    const stub = stubVersions({ 'ncu-test-v2': '2.0.0', 'ncu-test-tag': '1.1.0' }, { spawn: true })
    const tempDir = await makeTempDir()
    await fs.writeFile(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ dependencies: { 'ncu-test-v2': '^1.0.0', 'ncu-test-tag': '^1.0.0' } }),
      'utf-8',
    )
    /** Creates a fake installed package, so that no network request is needed. */
    const installPackage = async (name: string, packageJson: object, files: string[] = []) => {
      const dir = path.join(tempDir, 'node_modules', name)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...packageJson }))
      for (const file of files) await fs.writeFile(path.join(dir, file), '')
    }
    await installPackage('ncu-test-v2', { repository: 'github:user/ncu-test-v2' }, ['CHANGELOG.md'])
    await installPackage('ncu-test-tag', { repository: 'github:user/ncu-test-tag' })
    try {
      const { stdout } = await spawn('node', [bin, '--format', 'changelog'], {}, { cwd: tempDir })
      expect(stdout).toContain('https://github.com/user/ncu-test-v2/blob/HEAD/CHANGELOG.md')
      expect(stdout).toContain('https://github.com/user/ncu-test-tag/releases?q=1.1.0&expanded=true')

      // off by default
      const { stdout: stdoutDefault } = await spawn('node', [bin], {}, { cwd: tempDir })
      expect(stdoutDefault).not.toContain('https://github.com/user/')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  it('--format homepage', async () => {
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'hosted-git-info': '^5.0.0',
        },
      }),
      'utf-8',
    )
    try {
      await spawn('npm', ['install'], {}, { cwd: tempDir })
      const { stdout } = await spawn('node', [bin, '--format', 'homepage'], {}, { cwd: tempDir })
      expect(stdout).toContain('https://github.com/npm/hosted-git-info')
    } finally {
      await removeDir(tempDir)
    }
  })

  it('--format lines', async () => {
    const stub = stubVersions(
      {
        'ncu-test-v2': '2.0.0',
        'ncu-test-tag': '1.1.0',
      },
      { spawn: true },
    )
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'ncu-test-v2': '^1.0.0',
          'ncu-test-tag': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      const { stdout } = await spawn('node', [bin, '--format', 'lines'], {}, { cwd: tempDir })
      expect(stdout).toBe('ncu-test-v2@^2.0.0\nncu-test-tag@^1.1.0\n')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  it('disallow --format lines with --jsonUpgraded', async () => {
    const stub = stubVersions(
      {
        'ncu-test-v2': '2.0.0',
        'ncu-test-tag': '1.1.0',
      },
      { spawn: true },
    )
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'ncu-test-v2': '^1.0.0',
          'ncu-test-tag': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      await expect(
        spawn(
          'node',
          [bin, '--format', 'lines', '--jsonUpgraded'],
          {},
          {
            cwd: tempDir,
          },
        ),
      ).rejects.toThrow('Cannot specify both --format lines and --jsonUpgraded.')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  it('disallow --format lines with --jsonAll', async () => {
    const stub = stubVersions(
      {
        'ncu-test-v2': '2.0.0',
        'ncu-test-tag': '1.1.0',
      },
      { spawn: true },
    )
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'ncu-test-v2': '^1.0.0',
          'ncu-test-tag': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      await expect(
        spawn(
          'node',
          [bin, '--format', 'lines', '--jsonAll'],
          {},
          {
            cwd: tempDir,
          },
        ),
      ).rejects.toThrow('Cannot specify both --format lines and --jsonAll.')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  it('disallow --format lines with other format options', async () => {
    const stub = stubVersions(
      {
        'ncu-test-v2': '2.0.0',
        'ncu-test-tag': '1.1.0',
      },
      { spawn: true },
    )
    const tempDir = await makeTempDir()
    const pkgFile = path.join(tempDir, 'package.json')
    await fs.writeFile(
      pkgFile,
      JSON.stringify({
        dependencies: {
          'ncu-test-v2': '^1.0.0',
          'ncu-test-tag': '^1.0.0',
        },
      }),
      'utf-8',
    )
    try {
      await expect(
        spawn(
          'node',
          [bin, '--format', 'lines,group'],
          {},
          {
            cwd: tempDir,
          },
        ),
      ).rejects.toThrow('Cannot use --format lines with other formatting options.')
    } finally {
      await removeDir(tempDir)
      stub.restore()
    }
  })

  it('disallow an invalid value mixed with valid values', async () => {
    await expect(ncu({ format: ['group', 'bogus'] })).rejects.toThrow(
      'Invalid option value: --format bogus. Valid values are:',
    )
  })
})
