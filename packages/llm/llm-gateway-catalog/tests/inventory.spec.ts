import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAvailableModels, readGatewayInventory } from '../src/inventory.ts'

/** One scripted gateway reply by path, or a status to refuse it with. */
type Reply = { body: unknown } | { status: number }

/** Serve the gateway's two reporting endpoints from a script, recording the paths asked for. */
function gatewayFetch(replies: Readonly<Record<string, Reply>>, calls: string[] = []) {
  return async (input: string | URL): Promise<Response> => {
    const url = new URL(String(input))
    calls.push(url.pathname)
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
    // Declares no capacities, which is what a gateway that has not been told
    // its own model limits answers.
    { model_group: 'pc2', mode: 'chat', max_input_tokens: null, max_output_tokens: null, supports_vision: false },
    { model_group: 'embed', mode: 'embedding', max_input_tokens: 8192, max_output_tokens: 0 },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readGatewayInventory', () => {
  it('sizes the credential-scoped models and reports the ones it cannot', async () => {
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { body: LISTED }, '/model_group/info': { body: DESCRIBED } }))
    const inventory = await readGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    expect(inventory.models).toEqual([{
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
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { body: LISTED }, '/model_group/info': { body: DESCRIBED } }, calls))
    await readGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    expect(calls).toEqual(['/model/info', '/model_group/info'])
    expect(calls).not.toContain('/v1/model_group/info')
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
    const inventory = await readGatewayInventory({ baseURL: 'http://gateway:4000/v1', apiKey: 'k' })

    // Escalation order, not the gateway's order.
    expect(inventory.models.map(model => model.reasoningEfforts)).toEqual([['low', 'high'], undefined, undefined])
  })
})

describe('readAvailableModels', () => {
  it('lists only names, so a periodic check can compare sets cheaply', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { body: LISTED } }, calls))
    expect(await readAvailableModels({ baseURL: 'http://gateway:4000/v1' })).toEqual(['pc3', 'pc2', 'embed'])
    expect(calls).toEqual(['/model/info'])
  })

  it('refuses a gateway that does not enumerate the credential', async () => {
    vi.stubGlobal('fetch', gatewayFetch({ '/model_group/info': { body: DESCRIBED } }))
    await expect(readAvailableModels({ baseURL: 'http://gateway:4000/v1' }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })
})

describe('readGatewayInventory without a group report', () => {
  it('refuses rather than reporting every model as unusable', async () => {
    // A gateway that answers nothing at /model_group/info has not said its
    // models are unusable; the caller must keep serving what it already read.
    vi.stubGlobal('fetch', gatewayFetch({ '/model/info': { body: LISTED } }))
    await expect(readGatewayInventory({ baseURL: 'http://gateway:4000/v1' }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })
})
