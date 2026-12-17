import semver from 'semver'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ncu from '../src/index.ts'
import getIgnoredUpgradesDueToPeerDeps from '../src/lib/getIgnoredUpgradesDueToPeerDeps.ts'
import getPeerDependenciesFromRegistry from '../src/lib/getPeerDependenciesFromRegistry.ts'
import { type Index } from '../src/types/IndexType.ts'
import { type PackageFile } from '../src/types/PackageFile.ts'
import { type DependencyMetadata } from '../src/types/PackageManager.ts'
import { type Packument } from '../src/types/Packument.ts'
import createMockVersion from './helpers/createMockVersion.ts'
import { silenceProgressBar } from './helpers/silenceProgressBar.ts'
import stubVersions from './helpers/stubVersions.ts'

/** Creates a mock packument whose versions carry package name and peerDependencies. */
const mockPackument = (name: string, versions: Index<DependencyMetadata>): Partial<Packument> => {
  const versionList = Object.keys(versions)
  const packument = createMockVersion({
    name,
    versions: Object.fromEntries(versionList.map(version => [version, '2020-01-01T00:00:00.000Z'])),
    distTags: { latest: versionList.at(-1)! },
  })
  return {
    ...packument,
    versions: Object.fromEntries(
      versionList.map(version => [
        version,
        {
          name,
          version,
          dependencies: versions[version].dependencies,
          peerDependencies: versions[version].peerDependencies,
          peerDependenciesMeta: versions[version].peerDependenciesMeta,
        } as Packument,
      ]),
    ),
  }
}

let registry: Index<Index<DependencyMetadata>> = {}

/** Resolves a version or range to the highest published version in the mock registry. */
const resolve = (packageName: string, version: string) =>
  semver.maxSatisfying(Object.keys(registry[packageName] ?? {}), version || '*')

vi.mock('../src/package-managers/npm.ts', async importOriginal => ({
  ...(await importOriginal<object>()),
  getDependencyMetadata: async (packageName: string, version: string): Promise<DependencyMetadata> => {
    const resolved = resolve(packageName, version)
    const entry = resolved ? registry[packageName]?.[resolved] : undefined
    return {
      version: resolved ?? undefined,
      dependencies: entry?.dependencies || {},
      peerDependencies: entry?.peerDependencies || {},
      peerDependenciesMeta: entry?.peerDependenciesMeta || {},
    }
  },
  getPeerDependencies: async (packageName: string, version: string) => {
    const resolved = resolve(packageName, version)
    return (resolved && registry[packageName]?.[resolved]?.peerDependencies) || {}
  },
}))

/** Runs ncu with --peer against the mock registry table. */
const upgrade = async (packageData: PackageFile, options: { reject?: string[] } = {}) => {
  const stubbed = stubVersions(
    Object.fromEntries(Object.entries(registry).map(([name, versions]) => [name, mockPackument(name, versions)])),
  )
  try {
    return (await ncu({ packageData, peer: true, silent: true, ...options })) as Index<string>
  } finally {
    stubbed.restore()
  }
}

describe('transitive peer dependencies', () => {
  beforeEach(() => {
    silenceProgressBar()
    registry = {}
  })

  it('respects peer constraints declared by transitive runtime dependencies', async () => {
    registry = {
      eslint: { '9.39.5': {}, '10.16.0': {} },
      typescript: { '5.9.3': {}, '6.0.3': {}, '7.0.2': {} },
      'eslint-config-next': {
        '16.1.6': {
          peerDependencies: { eslint: '>=9.0.0', typescript: '>=3.3.1' },
          dependencies: {
            'eslint-plugin-react': '^7.37.0',
            'typescript-eslint': '^8.56.0',
          },
        },
      },
      'eslint-plugin-react': {
        '7.37.5': {
          peerDependencies: { eslint: '^9.7' },
        },
      },
      'typescript-eslint': {
        '8.56.0': {
          peerDependencies: { eslint: '>=8.57.0', typescript: '>=4.8.4 <6.0.0' },
        },
      },
    }

    expect(
      await upgrade({
        devDependencies: {
          eslint: '9.39.5',
          typescript: '5.9.3',
          'eslint-config-next': '16.1.6',
        },
      }),
    ).toStrictEqual({})
  })

  it('names the transitive runtime dependency chain in ignored peer updates', async () => {
    registry = {
      eslint: { '9.39.5': {}, '10.16.0': {} },
      'eslint-config-next': {
        '16.1.6': {
          peerDependencies: { eslint: '>=9.0.0' },
          dependencies: { 'eslint-plugin-react': '^7.37.0' },
        },
      },
      'eslint-plugin-react': {
        '7.37.5': { peerDependencies: { eslint: '^9.7' } },
      },
    }

    const current = { eslint: '9.39.5', 'eslint-config-next': '16.1.6' }
    const stubbed = stubVersions(
      Object.fromEntries(Object.entries(registry).map(([name, versions]) => [name, mockPackument(name, versions)])),
    )
    try {
      const peerDependencies = await getPeerDependenciesFromRegistry(current, {}, Object.keys(current))
      const ignored = await getIgnoredUpgradesDueToPeerDeps(current, {}, peerDependencies, { peer: true })
      expect(ignored).toStrictEqual({
        eslint: {
          from: '9.39.5',
          to: '10.16.0',
          reason: { 'eslint-config-next > eslint-plugin-react': '^9.7' },
        },
      })
    } finally {
      stubbed.restore()
    }
  })

  it('follows multi-hop runtime dependencies and npm: aliases', async () => {
    registry = {
      host: { '1.0.0': {}, '2.0.0': {} },
      wrapper: {
        '1.0.0': { dependencies: { aliased: 'npm:mid@^1.0.0' } },
      },
      mid: {
        '1.0.0': { dependencies: { leaf: '^1.0.0' } },
      },
      leaf: {
        '1.0.0': { peerDependencies: { host: '^1.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { host: '1.0.0', wrapper: '1.0.0' } })).toStrictEqual({})
  })

  it('drops transitive peer constraints once the upgraded package updates its transitive dependency', async () => {
    registry = {
      host: { '1.0.0': {}, '2.0.0': {} },
      wrapper: {
        '1.0.0': { dependencies: { child: '^1.0.0' } },
        '2.0.0': { dependencies: { child: '^2.0.0' } },
      },
      child: {
        '1.0.0': { peerDependencies: { host: '^1.0.0' } },
        '2.0.0': { peerDependencies: { host: '^2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { host: '1.0.0', wrapper: '1.0.0' } })).toStrictEqual({
      host: '2.0.0',
      wrapper: '2.0.0',
    })
  })

  // https://github.com/raineorshine/npm-check-updates/issues/2070
  it('ignores an upgrade that violates the peer range of an unlisted required peer', async () => {
    registry = {
      host: { '1.0.0': {}, '2.0.0': {} },
      plugin: { '1.0.0': { peerDependencies: { helper: '^1.0.0' } } },
      helper: { '1.0.0': { peerDependencies: { host: '^1.0.0' } } },
    }

    expect(await upgrade({ dependencies: { host: '1.0.0', plugin: '1.0.0' } })).toStrictEqual({})
  })

  it('does not follow an unlisted peer marked optional unless another package requires it', async () => {
    registry = {
      host: { '1.0.0': {}, '2.0.0': {} },
      plugin: {
        '1.0.0': {
          peerDependencies: { helper: '^1.0.0' },
          peerDependenciesMeta: { helper: { optional: true } },
        },
      },
      'other-plugin': {
        '1.0.0': { peerDependencies: { helper: '^1.0.0' } },
      },
      helper: { '1.0.0': { peerDependencies: { host: '^1.0.0' } } },
    }

    expect(await upgrade({ dependencies: { host: '1.0.0', plugin: '1.0.0' } })).toStrictEqual({ host: '2.0.0' })
    expect(await upgrade({ dependencies: { host: '1.0.0', plugin: '1.0.0', 'other-plugin': '1.0.0' } })).toStrictEqual(
      {},
    )
  })

  it('does not follow a package the project lists, even when excluded by --reject', async () => {
    registry = {
      host: { '1.0.0': {}, '2.0.0': {} },
      plugin: { '1.0.0': { dependencies: { helper: '^1.0.0' } } },
      helper: { '1.0.0': {}, '1.5.0': { peerDependencies: { host: '^1.0.0' } } },
    }

    expect(
      await upgrade({ dependencies: { host: '1.0.0', plugin: '1.0.0', helper: '1.0.0' } }, { reject: ['helper'] }),
    ).toStrictEqual({ host: '2.0.0' })
  })

  it('ignores transitive peer constraints pointing back to an ancestor on the same chain', async () => {
    registry = {
      plugin: {
        '1.0.0': { dependencies: { helper: '^1.0.0' } },
        '2.0.0': { dependencies: { helper: '^2.0.0' } },
      },
      helper: {
        '1.0.0': { peerDependencies: { plugin: '^1.0.0' } },
        '2.0.0': { peerDependencies: { plugin: '^2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { plugin: '1.0.0' } })).toStrictEqual({ plugin: '2.0.0' })
  })

  it('breaks circular peer constraints introduced through transitive dependencies', async () => {
    registry = {
      'pkg-a': {
        '1.0.0': { dependencies: { 'a-sub': '1.0.0' } },
        '2.0.0': { dependencies: { 'a-sub': '2.0.0' } },
      },
      'a-sub': {
        '1.0.0': { peerDependencies: { 'pkg-b': '1.0.0' } },
        '2.0.0': { peerDependencies: { 'pkg-b': '2.0.0' } },
      },
      'pkg-b': {
        '1.0.0': { peerDependencies: { 'pkg-a': '1.0.0' } },
        '2.0.0': { peerDependencies: { 'pkg-a': '2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { 'pkg-a': '1.0.0', 'pkg-b': '1.0.0' } })).toStrictEqual({
      'pkg-a': '2.0.0',
      'pkg-b': '2.0.0',
    })
  })

  it('suppresses duplicate identical peer specs inherited along the same chain', async () => {
    registry = {
      typescript: { '5.9.3': {}, '7.0.2': {} },
      wrapper: {
        '1.0.0': {
          peerDependencies: { typescript: '<6.1.0' },
          dependencies: { child: '1.0.0' },
        },
      },
      child: {
        '1.0.0': { peerDependencies: { typescript: '<6.1.0' } },
      },
    }

    const peerDeps = await getPeerDependenciesFromRegistry({ typescript: '5.9.3', wrapper: '1.0.0' }, {}, [
      'typescript',
      'wrapper',
    ])
    expect(peerDeps).toStrictEqual({
      typescript: {},
      wrapper: { typescript: '<6.1.0' },
    })
  })
})
