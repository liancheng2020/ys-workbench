import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../src/index.ts'

/** The gateway's two reports, as the plugin reads them. */
function gatewayFetch(): typeof fetch {
  return (async (input: string | URL) => {
    const path = new URL(String(input)).pathname
    const body = path === '/model/info'
      ? { data: [{ model_name: 'pc3' }] }
      : { data: [{ model_group: 'pc3', mode: 'chat', max_input_tokens: 262144, max_output_tokens: 32768 }] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

/** A context recording what the plugin registered, with the seams it injects faked. */
function fakeContext(defaultModel?: { provider: string; model: string }) {
  const registered: { providers: string[]; adapter: unknown }[] = []
  const directory: unknown[] = []
  const configured: unknown[] = []
  const saved: { provider: string; model: string }[] = []
  const emitted: [string, ...unknown[]][] = []
  const ctx = {
    fiber: { entry: { options: { id: 'gateway-catalog' } } },
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    emit: (event: string, ...args: unknown[]) => { emitted.push([event, ...args]) },
    get: (name: string) => {
      if (name === 'credentials') return { resolve: (_ref: string) => Promise.resolve({ value: 'key', source: 'file' }) }
      if (name === 'agentDefaultModel' && defaultModel !== undefined) {
        return {
          currentSelection: () => defaultModel,
          saveSelection: (next: { provider: string; model: string }) => { saved.push(next); return Promise.resolve() },
        }
      }
      return undefined
    },
    inject: (names: string[], run: (child: unknown) => void) => {
      if (!names.includes('settings')) return
      run({
        effect: (factory: () => unknown) => factory(),
        settings: { configure: (options: unknown) => { configured.push(options) } },
      })
    },
    effect: (factory: () => unknown) => factory(),
    llm: {
      registerAdapter: (providers: string[], adapter: unknown) => {
        registered.push({ providers, adapter })
        return Object.assign(() => undefined, { replace: () => undefined })
      },
      registerConfigurableProviders: (entries: unknown[]) => {
        directory.push(...entries)
        return () => undefined
      },
    },
  }
  return { ctx, registered, directory, configured, saved, emitted }
}

/** One tick of the event loop, enough for the plugin's first read to settle. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('gateway-catalog plugin', () => {
  it('registers both the adapter and the provider directory entry the welcome gate reads', async () => {
    vi.stubGlobal('fetch', gatewayFetch())
    const { ctx, registered, directory, configured } = fakeContext()

    apply(ctx as never, Config({
      provider: 'qwen-intranet',
      displayName: '内网网关',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
      fullRefreshMs: 60_000,
      requestTimeoutMs: 10_000,
    }))
    await settle()

    // The adapter serves the route, and the first read already reached the gateway.
    expect(registered).toHaveLength(1)
    expect(registered[0]?.providers).toEqual(['qwen-intranet'])
    const listed = await (registered[0]?.adapter as { listModels: (p: string) => Promise<{ id: string }[]> })
      .listModels('qwen-intranet')
    expect(listed.map(model => model.id)).toEqual(['pc3'])

    // Without this entry the desktop treats the app as unconfigured and shows
    // the sign-in welcome page, whatever the adapter can serve.
    expect(directory).toEqual([{
      provider: 'qwen-intranet',
      displayName: '内网网关',
      settingsNs: 'gateway-catalog',
      settingsPath: [],
      declared: true,
    }])
    // The directory's settingsPath resolves against this namespace, which is
    // where `apiKeyEnv` must remain visible.
    expect(configured).toEqual([{ auto: false }])
  })

  it('announces the served catalog so a selector holding a cached one reloads', async () => {
    vi.stubGlobal('fetch', gatewayFetch())
    const { ctx, emitted } = fakeContext()

    apply(ctx as never, Config({
      provider: 'qwen-intranet',
      displayName: '内网网关',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
      fullRefreshMs: 60_000,
      requestTimeoutMs: 10_000,
    }))
    await settle()

    // Without this event the client keeps the catalog it loaded at startup
    // and never asks again, whatever the route now serves.
    expect(emitted).toEqual([['llm/models-updated', 'qwen-intranet']])
  })

  it('moves a default selection off a model the gateway no longer serves', async () => {
    vi.stubGlobal('fetch', gatewayFetch())
    const { ctx, saved } = fakeContext({ provider: 'qwen-intranet', model: 'retired-pc' })

    apply(ctx as never, Config({
      provider: 'qwen-intranet',
      displayName: '内网网关',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
      fullRefreshMs: 60_000,
      requestTimeoutMs: 10_000,
    }))
    await settle()

    // A new Session would otherwise start on a route that cannot answer.
    expect(saved).toEqual([{ provider: 'qwen-intranet', model: 'pc3' }])
  })

  it('leaves a default selection that the gateway still serves alone', async () => {
    vi.stubGlobal('fetch', gatewayFetch())
    const { ctx, saved } = fakeContext({ provider: 'qwen-intranet', model: 'pc3' })

    apply(ctx as never, Config({
      provider: 'qwen-intranet',
      displayName: '内网网关',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
      fullRefreshMs: 60_000,
      requestTimeoutMs: 10_000,
    }))
    await settle()

    expect(saved).toEqual([])
  })

  it('serves nothing when the gateway reports no model this build can size', async () => {
    // A gateway that lists a model and describes it without capacities has
    // answered; serving a previous list instead would keep offering models
    // the gateway no longer has.
    vi.stubGlobal('fetch', (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      const body = path === '/model/info'
        ? { data: [{ model_name: 'pc3' }] }
        : { data: [{ model_group: 'pc3', mode: 'chat', max_input_tokens: null, max_output_tokens: null }] }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch)
    const { ctx, registered, saved } = fakeContext({ provider: 'qwen-intranet', model: 'pc3' })

    apply(ctx as never, Config({
      provider: 'qwen-intranet',
      displayName: '内网网关',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
      fullRefreshMs: 60_000,
      requestTimeoutMs: 10_000,
    }))
    await settle()

    const listed = await (registered[0]?.adapter as { listModels: (p: string) => Promise<{ id: string }[]> })
      .listModels('qwen-intranet')
    expect(listed).toEqual([])
    expect(saved).toEqual([])
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('reported no usable model'))
  })
})
