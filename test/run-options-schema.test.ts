import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('ncurc JSON Schema', () => {
  it('allows the editor schema declaration while still rejecting unknown options', () => {
    const schema = JSON.parse(readFileSync(new URL('../src/types/RunOptions.json', import.meta.url), 'utf8'))
    const options = schema.definitions.RunOptions

    expect(options.properties.$schema).toMatchObject({ type: 'string', format: 'uri-reference' })
    expect(options.additionalProperties).toBe(false)
  })
})
