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

/** Creates a mock packument with optional peerDependencies attached to each version entry. */
const mockPackument = (
  name: string,
  versions: Index<DependencyMetadata>,
  includePeersOnPackument = true,
): Partial<Packument> => {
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
          ...(includePeersOnPackument ? { peerDependencies: versions[version].peerDependencies } : null),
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
const upgrade = async (
  packageData: PackageFile,
  { includePeersOnPackument = true, minimal = false }: { includePeersOnPackument?: boolean; minimal?: boolean } = {},
) => {
  const stubbed = stubVersions(
    Object.fromEntries(
      Object.entries(registry).map(([name, versions]) => [
        name,
        mockPackument(name, versions, includePeersOnPackument),
      ]),
    ),
  )
  try {
    return (await ncu({ packageData, peer: true, minimal, silent: true })) as Index<string>
  } finally {
    stubbed.restore()
  }
}

describe('peer upgrade fallback to highest compatible release', () => {
  beforeEach(() => {
    silenceProgressBar()
    registry = {}
  })

  it('falls back to the highest compatible version when newer versions add a conflicting peer', async () => {
    registry = {
      typescript: { '7.0.2': {} },
      'eslint-config-next': {
        '16.1.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.4.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.5.0': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
        '16.5.1': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
      },
    }

    expect(
      await upgrade({
        devDependencies: {
          'eslint-config-next': '16.1.6',
          typescript: '7.0.2',
        },
      }),
    ).toStrictEqual({
      'eslint-config-next': '16.4.6',
    })
  })

  it('preserves version range prefixes on fallback upgrades', async () => {
    registry = {
      typescript: { '7.0.2': {} },
      'eslint-config-next': {
        '16.1.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.4.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.5.0': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
      },
    }

    expect(
      await upgrade({
        devDependencies: {
          'eslint-config-next': '^16.1.6',
          typescript: '7.0.2',
        },
      }),
    ).toStrictEqual({
      'eslint-config-next': '^16.4.6',
    })
  })

  it('falls back iteratively when packument versions omit peerDependencies', async () => {
    registry = {
      typescript: { '7.0.2': {} },
      'eslint-config-next': {
        '16.1.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.4.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.5.0': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
        '16.5.1': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
      },
    }

    expect(
      await upgrade(
        {
          devDependencies: {
            'eslint-config-next': '16.1.6',
            typescript: '7.0.2',
          },
        },
        { includePeersOnPackument: false },
      ),
    ).toStrictEqual({
      'eslint-config-next': '16.4.6',
    })
  })

  it('falls back when a transitive dependency of the newest release introduces a conflicting peer', async () => {
    registry = {
      host: { '1.0.0': {} },
      plugin: {
        '1.0.0': { dependencies: { helper: '^1.0.0' } },
        '1.4.0': { dependencies: { helper: '^1.0.0' } },
        '2.0.0': { dependencies: { helper: '^2.0.0' } },
      },
      helper: {
        '1.0.0': { peerDependencies: { host: '^1.0.0' } },
        '2.0.0': { peerDependencies: { host: '^2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { host: '1.0.0', plugin: '1.0.0' } })).toStrictEqual({
      plugin: '1.4.0',
    })
  })

  it('unlocks another package when the fallback release widens its peer range', async () => {
    registry = {
      pinned: { '1.0.0': {} },
      peer: { '1.0.0': {}, '2.0.0': {} },
      plugin: {
        '1.0.0': { peerDependencies: { pinned: '^1.0.0', peer: '^1.0.0' } },
        '1.5.0': { peerDependencies: { pinned: '^1.0.0', peer: '^1.0.0 || ^2.0.0' } },
        '2.0.0': { peerDependencies: { pinned: '^2.0.0', peer: '^2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { pinned: '1.0.0', peer: '1.0.0', plugin: '1.0.0' } })).toStrictEqual({
      peer: '2.0.0',
      plugin: '1.5.0',
    })
  })

  it('reports the skipped newest version with its conflicting peer reason after a fallback upgrade', async () => {
    registry = {
      typescript: { '7.0.2': {} },
      'eslint-config-next': {
        '16.1.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.4.6': { peerDependencies: { typescript: '>=3.3.1' } },
        '16.5.0': { peerDependencies: { typescript: '>=4.8.4 <6.1.0' } },
      },
    }

    const current = { 'eslint-config-next': '16.1.6', typescript: '7.0.2' }
    const upgraded = { 'eslint-config-next': '16.4.6' }
    const stubbed = stubVersions(
      Object.fromEntries(Object.entries(registry).map(([name, versions]) => [name, mockPackument(name, versions)])),
    )
    try {
      const peersAfterUpgrade = await getPeerDependenciesFromRegistry(
        { 'eslint-config-next': '16.4.6', typescript: '7.0.2' },
        {},
        Object.keys(current),
      )
      const ignored = await getIgnoredUpgradesDueToPeerDeps(current, upgraded, peersAfterUpgrade, { peer: true })
      expect(ignored).toStrictEqual({
        'eslint-config-next': {
          from: '16.1.6',
          to: '16.5.0',
          reason: { 'eslint-config-next': 'typescript >=4.8.4 <6.1.0' },
        },
      })
    } finally {
      stubbed.restore()
    }
  })

  it('drops the upgrade completely when no lower release above current adheres', async () => {
    registry = {
      clean: { '1.0.0': {}, '1.1.0': {} },
      pinned: { '1.0.0': {} },
      shifter: {
        '1.0.0': {},
        '2.0.0': { peerDependencies: { pinned: '^2.0.0' } },
      },
    }

    expect(await upgrade({ dependencies: { clean: '1.0.0', pinned: '1.0.0', shifter: '1.0.0' } })).toStrictEqual({
      clean: '1.1.0',
    })
  })

  it('searches past more than 20 incompatible releases without an arbitrary pass cap', async () => {
    const incompatibleReleases = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [`2.0.${i}`, { peerDependencies: { pinned: '^2.0.0' } }]),
    )
    registry = {
      pinned: { '1.0.0': {} },
      plugin: {
        '1.0.0': { peerDependencies: { pinned: '^1.0.0' } },
        '1.5.0': { peerDependencies: { pinned: '^1.0.0' } },
        ...incompatibleReleases,
      },
    }

    expect(await upgrade({ dependencies: { pinned: '1.0.0', plugin: '1.0.0' } })).toStrictEqual({
      plugin: '1.5.0',
    })
  })
})
