import { describe, expect, it } from 'vitest'
import listedDependencies from '../src/lib/listedDependencies.ts'
import { mergePeerDependencies, peersOf, rootOf, satisfiesPeer } from '../src/lib/peerPaths.ts'

describe('peerPaths', () => {
  it('returns the listed package a path belongs to', () => {
    expect(rootOf('eslint-config-next')).toBe('eslint-config-next')
    expect(rootOf('eslint-config-next > typescript-eslint > @typescript-eslint/parser')).toBe('eslint-config-next')
  })

  it('returns the entries of a package and the transitive dependencies it brings in', () => {
    const peerDependencies = {
      'eslint-config-next': { eslint: '>=9.0.0' },
      'eslint-config-next > eslint-plugin-react': { eslint: '^9.7' },
      'eslint-config-next-extra': { eslint: '^10.0.0' },
    }
    expect(peersOf(peerDependencies, 'eslint-config-next')).toStrictEqual([
      ['eslint-config-next', { eslint: '>=9.0.0' }],
      ['eslint-config-next > eslint-plugin-react', { eslint: '^9.7' }],
    ])
  })

  it('replaces every entry of a package, dropping transitive peers it no longer requires', () => {
    const base = {
      plugin: { helper: '^1.0.0' },
      'plugin > helper': { host: '^1.0.0' },
      host: {},
    }
    expect(mergePeerDependencies(base, { plugin: {} })).toStrictEqual({ host: {}, plugin: {} })
  })

  it('keeps the entries of a package that next does not mention', () => {
    const base = { plugin: { helper: '^1.0.0' }, 'plugin > helper': { host: '^1.0.0' } }
    expect(mergePeerDependencies(base, { host: {} })).toStrictEqual({ ...base, host: {} })
  })

  it('evaluates peer compatibility and treats non-semver specs as compatible', () => {
    expect(satisfiesPeer('9.39.5', '^9.0.0')).toBe(true)
    expect(satisfiesPeer('10.0.0', '^9.0.0')).toBe(false)
    expect(satisfiesPeer(undefined, '^9.0.0')).toBe(true)
    expect(satisfiesPeer('catalog:', '^9.0.0')).toBe(true)
    expect(satisfiesPeer('9.39.5', 'workspace:*')).toBe(true)
  })

  it('merges current dependencies with listedPackages without duplicates', () => {
    expect(listedDependencies({ a: '1.0.0', b: '1.0.0' }, { listedPackages: ['b', 'c'] })).toStrictEqual([
      'a',
      'b',
      'c',
    ])
  })
})
