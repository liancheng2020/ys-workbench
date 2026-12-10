import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiAiAdapter } from '../src/adapter.ts'
import type { PiAiProviderProfile } from '../src/config.ts'
import { resolveProfiles } from '../src/config.ts'
import { discoverGatewayInventory } from '../src/discovery.ts'
import { memoryAuth } from './auth-double.ts'

/** One scripted gateway reply by path, or a status to refuse it with. */
type Reply = { body: unknown } | { status: number }

/**
 * Serve the gateway's two reporting endpoints from a script, recording the
 * paths asked for so the root/versioned fallback can be asserted.
 */
function gatewayFetch(replies: Readonly<Record<string, Reply>>, calls: string[] = []) {
  return async (input: string | URL): Promise<Response> => {
    const url = new URL(String(input))
    calls.push(`${url.pathname}`)
    const reply = replies[url.pathname]
    if (reply === undefined) return new Response('not found', { status: 404 })
    if ('status' in reply) return new Response('refused', { status: reply.status })
    return new Response(JSON.stringify(reply.body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

const LISTED = { data: [{ model_name: 'pc3' }, { model_name: 'pc2' }, { model_name: 'embed' }] }
const DESCRIBED = {
  data: [
    { model_group: 'pc3', mode: 'chat', max_input_tokens: 262144, max_output_tokens: 32768, supports_vision: true },
    // Declares no capacities at all, which is what a gateway that has not been
    // told its own model limits answers.
    { model_group: 'pc2', mode: 'chat', max_input_tokens: null, max_output_tokens: null, supports_vision: false },
    { model_group: 'embed', mode: 'embedding', max_input_tokens: 8192, max_output_tokens: 0 },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('discoverGatewayInventory', () => {
  it('sizes the credential-scoped models and reports the ones it cannot', async () => {
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: LISTED },
      '/model_group/info': { body: DESCRIBED },
    }))
    const inventory = await discoverGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    expect(inventory.entries).toEqual([{
      id: 'pc3',
      name: 'pc3',
      contextWindow: 262144,
      maxTokens: 32768,
      input: ['text', 'image'],
    }])
    expect(inventory.skipped).toEqual([
      { id: 'pc2', reason: 'model group declares no max_input_tokens' },
      { id: 'embed', reason: 'model group mode "embedding" is not chat' },
    ])
  })

  it('reads the group report from the root when the versioned base refuses it', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: LISTED },
      '/model_group/info': { body: DESCRIBED },
    }, calls))
    await discoverGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    expect(calls).toEqual(['/model/info', '/model_group/info'])
    expect(calls).not.toContain('/v1/model_group/info')
  })

  it('refuses a gateway that does not enumerate the credential', async () => {
    vi.stubGlobal('fetch', gatewayFetch({ '/model_group/info': { body: DESCRIBED } }))
    await expect(discoverGatewayInventory({ baseURL: 'http://gateway:4000/v1' }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('takes the thinking levels a group declares, dropping the ones this build cannot dispatch', async () => {
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: { data: [{ model_name: 'pc3' }, { model_name: 'pc2' }, { model_name: 'pc1' }] } },
      '/model_group/info': { body: { data: [
        // A level pi-ai has never heard of must not become a choice.
        { model_group: 'pc3', mode: 'chat', max_input_tokens: 262144, max_output_tokens: 32768,
          supports_reasoning: true, supported_reasoning_efforts: ['high', 'turbo', 'low'] },
        // Reasoning off, levels named anyway: the flag decides.
        { model_group: 'pc2', mode: 'chat', max_input_tokens: 8192, max_output_tokens: 1024,
          supports_reasoning: false, supported_reasoning_efforts: ['low', 'high'] },
        // On, but nothing this build can offer.
        { model_group: 'pc1', mode: 'chat', max_input_tokens: 8192, max_output_tokens: 1024,
          supports_reasoning: true, supported_reasoning_efforts: ['turbo'] },
      ] } },
    }))
    const inventory = await discoverGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    // Escalation order, not the gateway's order.
    expect(inventory.entries.map(entry => entry.reasoningEfforts)).toEqual([['low', 'high'], undefined, undefined])
  })
})

/** A gateway-backed route whose model list comes from the endpoint only. */
function gatewayRoute(overrides: Partial<PiAiProviderProfile> = {}) {
  return resolveProfiles({
    'qwen-intranet': {
      displayName: 'Intranet Qwen',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      baseURL: 'http://gateway:4000/v1',
      gatewayCatalog: true,
      compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'qwen' },
      ...overrides,
    } as PiAiProviderProfile,
  })
}

/** An adapter over one resolved profile set, with a credential that always resolves. */
function adapterFor(profiles: ReturnType<typeof gatewayRoute>): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: async () => 'gateway-key',
    auth: memoryAuth(),
  })
}

describe('PiAiAdapter gateway catalog', () => {
  it('serves the endpoint models and resolves their capacities and modalities', async () => {
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: { data: [{ model_name: 'pc3' }] } },
      '/model_group/info': { body: DESCRIBED },
    }))
    const adapter = adapterFor(gatewayRoute())

    expect(await adapter.listModels('qwen-intranet')).toEqual([{
      provider: 'qwen-intranet',
      id: 'pc3',
      name: 'pc3',
      inputModalities: ['text', 'image'],
    }])
    const resolved = await adapter.resolveModel('qwen-intranet', 'pc3')
    expect(resolved.context).toEqual({ contextWindow: 262144 })
    expect(resolved.inputModalities).toEqual(['text', 'image'])
  })

  it('keeps serving the discovered list without refetching inside the window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'))
    const calls: string[] = []
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: { data: [{ model_name: 'pc3' }] } },
      '/model_group/info': { body: DESCRIBED },
    }, calls))
    const adapter = adapterFor(gatewayRoute())

    await adapter.listModels('qwen-intranet')
    await adapter.listModels('qwen-intranet')
    expect(calls).toEqual(['/model/info', '/model_group/info'])

    // Past the window the route asks again and appends nothing it already serves.
    vi.setSystemTime(new Date('2026-12-10T08:01:01Z'))
    expect(await adapter.listModels('qwen-intranet')).toHaveLength(1)
    expect(calls.filter(path => path === '/model/info')).toHaveLength(2)
  })

  it('rejects a first read it cannot make, so the catalog can report it', async () => {
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { status: 500 } }))
    const adapter = adapterFor(gatewayRoute())
    await expect(adapter.listModels('qwen-intranet')).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('keeps a list it already served when a later read fails', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'))
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: { data: [{ model_name: 'pc3' }] } },
      '/model_group/info': { body: DESCRIBED },
    }))
    const adapter = adapterFor(gatewayRoute())
    await adapter.listModels('qwen-intranet')

    vi.setSystemTime(new Date('2026-12-10T08:05:00Z'))
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { status: 503 } }))
    expect(await adapter.listModels('qwen-intranet')).toHaveLength(1)
  })

  it('offers the thinking levels the gateway declares, as its own wire spellings', async () => {
    vi.stubGlobal('fetch', gatewayFetch({
      '/model/info': { body: { data: [{ model_name: 'pc3' }] } },
      '/model_group/info': { body: { data: [{ model_group: 'pc3', mode: 'chat', max_input_tokens: 262144,
        max_output_tokens: 32768, supports_reasoning: true, supported_reasoning_efforts: ['low', 'high'] }] } },
    }))
    const adapter = adapterFor(gatewayRoute())

    const resolved = await adapter.resolveModel('qwen-intranet', 'pc3')
    // Exactly what the group named: `off` appears only when a route can spell
    // "stop thinking", and this one declares no such level.
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high'])
  })

  it('refuses a route that also lists models in configuration', () => {
    expect(() => gatewayRoute({
      models: [{ id: 'pc3', name: 'pc3', contextWindow: 1024, maxTokens: 128 }],
    })).toThrow(/gatewayCatalog beside a models list/)
  })
})
