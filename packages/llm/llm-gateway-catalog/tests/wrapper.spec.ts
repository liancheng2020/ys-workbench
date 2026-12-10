import { describe, expect, it, vi } from 'vitest'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { GatewayCatalogAdapter } from '../src/wrapper.ts'

/** A delegate that records which instance served a call. */
class Recorder extends LlmAdapter {
  constructor(private readonly tag: string) {
    super()
  }

  override listModels(): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider: 'route', id: this.tag, name: this.tag }])
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: this.tag }
  }
}

/** A wrapper over a mutable delegate slot, with the activity hook recorded. */
function wrapperOver(slot: { inner: LlmAdapter | undefined }) {
  const activity = vi.fn()
  const adapter = new GatewayCatalogAdapter({
    provider: 'route',
    displayName: 'Gateway',
    current: () => slot.inner,
    activity,
  })
  return { adapter, activity }
}

describe('GatewayCatalogAdapter', () => {
  it('offers nothing before the first read, and names the route in a call that arrives too early', async () => {
    const { adapter } = wrapperOver({ inner: undefined })
    expect(await adapter.listModels('route')).toEqual([])
    expect(adapter.providerInfo('route')).toEqual({ id: 'route', name: 'Gateway' })
    await expect(adapter.resolveModel('route', 'pc3')).rejects.toMatchObject({ code: 'NO_ADAPTER' })
  })

  it('forwards to whichever delegate is current, and counts a read as activity', async () => {
    const slot: { inner: LlmAdapter | undefined } = { inner: new Recorder('first') }
    const { adapter, activity } = wrapperOver(slot)

    expect((await adapter.listModels('route'))[0]?.id).toBe('first')
    expect(activity).toHaveBeenCalledTimes(1)

    slot.inner = new Recorder('second')
    expect((await adapter.listModels('route'))[0]?.id).toBe('second')
  })

  it('keeps a stream on the delegate that started it when the list changes mid-reply', async () => {
    const slot: { inner: LlmAdapter | undefined } = { inner: new Recorder('first') }
    const { adapter } = wrapperOver(slot)

    const stream = adapter.stream({} as GenerateOptions)
    slot.inner = new Recorder('second')

    const chunks: StreamChunk[] = []
    for await (const chunk of stream) chunks.push(chunk)
    expect(chunks).toEqual([{ type: 'text-delta', index: 0, text: 'first' }])
  })
})
