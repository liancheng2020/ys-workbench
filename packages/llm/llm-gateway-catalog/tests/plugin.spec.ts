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
function fakeContext() {
  const registered: { providers: string[]; adapter: unknown }[] = []
  const directory: unknown[] = []
  const configured: unknown[] = []
  const ctx = {
    fiber: { entry: { options: { id: 'gateway-catalog' } } },
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    get: (name: string) => name === 'credentials'
      ? { resolve: (_ref: string) => Promise.resolve({ value: 'key', source: 'file' }) }
      : undefined,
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
  return { ctx, registered, directory, configured }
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
      displayName: '内网 Qwen',
      baseURL: 'http://gateway:4000/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      api: 'openai-completions',
      pollIntervalMs: 5000,
      activeWindowMs: 30_000,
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
      displayName: '内网 Qwen',
      settingsNs: 'gateway-catalog',
      settingsPath: [],
      declared: true,
    }])
    // The directory's settingsPath resolves against this namespace, which is
    // where `apiKeyEnv` must remain visible.
    expect(configured).toEqual([{ auto: false }])
  })
})
