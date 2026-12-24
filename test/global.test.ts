import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import spawn from 'spawn-please'
import { describe, expect, it } from 'vitest'
import makeTempDir from './helpers/makeTempDir.ts'
import removeDir from './helpers/removeDir.ts'
import stubVersions from './helpers/stubVersions.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const bin = path.join(__dirname, '../build/cli.js')

describe('global', () => {
  it('global should run', async () => {
    const { stdout } = await spawn('node', [bin, '--jsonUpgraded', '--global', 'npm'])
    expect(() => JSON.parse(stdout)).not.toThrow()
  })

  it('print the errors if the version lookups fail', async () => {
    // a package without a stubbed version makes the lookup fail
    const stub = stubVersions({}, { spawn: true })
    const prefix = await makeTempDir()
    try {
      // the global node_modules is in lib except on Windows
      const dir = path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules', 'foo')
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }))
      const { stdout } = await spawn('node', [bin, '--global', '--prefix', prefix, '--packageManager', 'npm'], {
        rejectOnError: false,
      })
      expect(stdout).toContain('no mock version was supplied for foo')
      expect(stdout).not.toContain('up-to-date')
    } finally {
      await removeDir(prefix)
      stub.restore()
    }
  })
})
