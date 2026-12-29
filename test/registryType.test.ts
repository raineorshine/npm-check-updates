import { describe, expect, it } from 'vitest'
import ncu from '../src/index.ts'

describe('staticRegistry', () => {
  it.each(['npm', 'deno'] as const)('uses the static registry file with packageManager %s', async packageManager => {
    const output = await ncu({
      packageManager,
      packageData: {
        dependencies: {
          'ncu-test-v2': '1.0.0',
        },
      },
      registryType: 'json',
      registry: './test/test-data/registry.json',
    })

    expect(output).toStrictEqual({
      'ncu-test-v2': '99.9.9',
    })
  })

  it('ignore dependencies that are not in the static registry', async () => {
    const output = await ncu({
      packageData: {
        dependencies: {
          'ncu-test-tag': '1.0.0',
        },
      },
      registryType: 'json',
      registry: './test/test-data/registry.json',
    })

    expect(output).toStrictEqual({})
  })

  it('fetch static registry from a url', async () => {
    const output = await ncu({
      packageData: {
        dependencies: {
          'ncu-test-tag': '1.0.0',
        },
      },
      registryType: 'json',
      registry:
        // https://gist.github.com/raineorshine/0802d7388c69193bed49c5ee6ab611b9
        'https://gist.githubusercontent.com/raineorshine/0802d7388c69193bed49c5ee6ab611b9/raw/6f22bfdf19b7596089e56e0b14cd66d077f049d5/staticRegistry.json',
    })

    expect(output).toStrictEqual({})
  })

  it('infer registryType json when --registry file path ends in .json', async () => {
    const output = await ncu({
      packageData: {
        dependencies: {
          'ncu-test-v2': '1.0.0',
        },
      },
      registry: './test/test-data/registry.json',
    })

    expect(output).toStrictEqual({
      'ncu-test-v2': '99.9.9',
    })
  })

  it('infer registryType json when --registry url ends in .json', async () => {
    const output = await ncu({
      packageData: {
        dependencies: {
          'ncu-test-v2': '1.0.0',
        },
      },
      registry:
        // https://gist.github.com/raineorshine/0802d7388c69193bed49c5ee6ab611b9
        'https://gist.githubusercontent.com/raineorshine/0802d7388c69193bed49c5ee6ab611b9/raw/6f22bfdf19b7596089e56e0b14cd66d077f049d5/staticRegistry.json',
    })

    expect(output).toStrictEqual({
      'ncu-test-v2': '99.9.9',
    })
  })
})
