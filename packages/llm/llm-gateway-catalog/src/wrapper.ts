/**
 * The adapter the registry holds while the served models change underneath it.
 *
 * Registering a route is a one-time act: the registry keeps the adapter
 * instance and only its route names may be replaced. So the instance a
 * gateway-backed route registers is this one, and it forwards every call to
 * whichever `PiAiAdapter` the last inventory produced. A stream captures that
 * delegate once, at call time, which is what makes a swap safe while requests
 * are running: an in-flight reply finishes on the models it started with, and
 * only later calls see the new list.
 *
 * @module dsh-llm-gateway-catalog/wrapper
 */

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

/** What the wrapper needs from the plugin that owns it. */
export interface GatewayAdapterOptions {
  /** The route this wrapper serves. */
  readonly provider: string
  /** Display name shown before the first inventory lands. */
  readonly displayName: string
  /** The adapter currently serving this route, or `undefined` before the first read. */
  readonly current: () => LlmAdapter | undefined
  /** Report that a surface is reading this route, which keeps the watcher awake. */
  readonly activity: () => void
}

/**
 * One stable adapter whose delegate is replaced when the gateway's list changes.
 */
export class GatewayCatalogAdapter extends LlmAdapter {
  constructor(private readonly options: GatewayAdapterOptions) {
    super()
  }

  /** The delegate, or a failure naming the route for a call that arrived too early. */
  private delegate(): LlmAdapter {
    const inner = this.options.current()
    if (inner === undefined) {
      throw new LlmError(
        `gateway route "${this.options.provider}" serves no model right now; the gateway has not answered`
        + ' /model/info yet, or its last answer listed no model this build can size',
        'NO_ADAPTER',
      )
    }
    return inner
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const inner = this.options.current()
    return inner === undefined
      ? { id: provider, name: this.options.displayName }
      : inner.providerInfo(provider)
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.options.current()?.providerRetryPolicy(provider)
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    return this.delegate().imageRequestTarget(provider, model, image)
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.options.activity()
    const inner = this.options.current()
    // Before the first read there is nothing to list; the watcher fills it in
    // and the next open of the selector sees the models.
    if (inner === undefined) return Promise.resolve([])
    return inner.listModels(provider)
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    this.options.activity()
    return this.delegate().resolveModel(provider, model, signal)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    this.options.activity()
    return this.delegate().prepareCall(provider, model, signal)
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.options.activity()
    // Captured once: the whole reply belongs to the delegate that started it.
    return this.delegate().stream(options)
  }
}
