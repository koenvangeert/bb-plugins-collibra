import { describe, expect, it } from 'vitest'
import { mcpEndpoint, SETTINGS } from './settings'

const accepts = (value: string) => SETTINGS.baseUrl.experimental_schema.safeParse(value).success

describe('settings', () => {
  it('defaults to the CHI BETTY server', () => {
    expect(SETTINGS.baseUrl.default).toBe('https://pesto.collibra.dev')
    expect(accepts(SETTINGS.baseUrl.default)).toBe(true)
  })

  it.each(['http://pesto.collibra.dev', 'pesto.collibra.dev', 'not a url', ''])('rejects %j as the BETTY address', (value) => {
    expect(accepts(value)).toBe(false)
  })

  it.each(['https://pesto.collibra.dev', 'https://pesto.collibra.dev/'])('talks MCP at /mcp under %s', (baseUrl) => {
    expect(mcpEndpoint(baseUrl)).toBe('https://pesto.collibra.dev/mcp')
  })
})
