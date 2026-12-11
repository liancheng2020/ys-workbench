/**
 * Reading a LiteLLM gateway's own model reports.
 *
 * Two endpoints answer different questions: `/model/info` lists the models the
 * calling credential may use, and `/model_group/info` describes each model
 * group (capacities, modality, reasoning). The selector shows exactly the
 * intersection — what this key can call, sized well enough to build a request
 * — and nothing this module did not read from those two replies.
 *
 * A group the gateway reports without capacities cannot become a request
 * target: pi-ai requires `contextWindow` and `maxTokens`. Such a model is
 * reported as skipped rather than sized by a guess, so a gateway that has not
 * been told its own limits shows fewer models instead of wrong ones.
 *
 * @module dsh-llm-gateway-catalog/inventory
 */

import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'

/** Thinking levels this build can dispatch, in pi-ai's escalation order. */
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Modalities a model may accept; text is always one of them. */
export type GatewayModality = 'text' | 'image'

/** One model the gateway can serve, with everything needed to build a request target. */
export interface GatewayModel {
  /** Model name requests address; the gateway's own spelling, never renamed. */
  readonly id: string
  /** Display name, identical to {@link id}: the gateway names its own models. */
  readonly name: string
  readonly contextWindow: number
  readonly maxTokens: number
  /** Modalities the group declares, always including text. */
  readonly input: readonly GatewayModality[]
  /** Thinking levels the group declares it accepts, in pi-ai's vocabulary. */
  readonly reasoningEfforts?: readonly ModelThinkingLevel[]
}

/** One listed model left out of the catalog, and why. */
export interface GatewaySkip {
  readonly id: string
  readonly reason: string
}

/** What one inventory read produced. */
export interface GatewayInventory {
  readonly models: readonly GatewayModel[]
  readonly skipped: readonly GatewaySkip[]
}

/** Endpoint, credential, and cancellation of one read. */
export interface GatewayRequest {
  /** Request base of the route, e.g. `http://gateway:4000/v1`. */
  readonly baseURL: string
  readonly apiKey?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

/** Endpoint replies larger than this are refused rather than buffered. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** A plain-object view of one decoded JSON value, or `undefined`. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** The record entries of a decoded `data` array, ignoring anything else. */
function recordsOf(value: unknown): Record<string, unknown>[] {
  const data = asRecord(value)?.['data']
  if (!Array.isArray(data)) return []
  return data.flatMap((item): Record<string, unknown>[] => {
    const record = asRecord(item)
    return record === undefined ? [] : [record]
  })
}

/** A non-empty string field, or `undefined`. */
function label(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/** A positive integer field, or `undefined` when absent or unusable. */
function capacity(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  }
  return undefined
}

/**
 * Candidate roots for the gateway's reporting endpoints. `/model_group/info`
 * answers at the root while `/model/info` also answers under the versioned
 * base, so both spellings are tried root-first; the base is otherwise a prefix,
 * so a deployment path keeps its segments.
 * @param baseURL - the route's request base.
 * @returns absolute roots to try, most canonical first.
 */
function gatewayRoots(baseURL: string): readonly string[] {
  const base = baseURL.replace(/\/+$/, '')
  const root = base.endsWith('/v1') ? base.slice(0, -3) : base
  return root === base ? [base] : [root, base]
}

/** Read a reply body, refusing one that outgrows the ceiling. */
async function readBounded(response: Response, url: string): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, 'DISCOVERY_FAILED')
  }
  if (response.body === null) return ''
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, 'DISCOVERY_FAILED')
  }
  return text
}

/**
 * Read one reporting endpoint from the first root that answers.
 * @param path - endpoint path appended to a candidate root.
 * @param request - endpoint, credential, and cancellation of the read.
 * @returns the decoded body, or `undefined` when every root answered 404.
 * @throws LlmError when a root fails for another reason or answers non-JSON.
 */
async function readEndpoint(path: string, request: GatewayRequest): Promise<unknown | undefined> {
  for (const root of gatewayRoots(request.baseURL)) {
    const url = `${root}${path}`
    const headers = new Headers(request.headers === undefined ? undefined : Object.entries(request.headers))
    headers.set('accept', 'application/json')
    if (request.apiKey !== undefined) headers.set('authorization', `Bearer ${request.apiKey}`)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        ...request.signal === undefined ? {} : { signal: request.signal },
      })
    } catch (error: unknown) {
      if (request.signal?.aborted) {
        throw new LlmError('gateway model inventory aborted by caller', 'ABORTED', { cause: error })
      }
      throw new LlmError(`could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
    }
    if (response.status === 404) continue
    if (!response.ok) {
      throw new LlmError(
        `${url} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`,
        'DISCOVERY_FAILED',
      )
    }
    const text = await readBounded(response, url)
    try {
      return JSON.parse(text) as unknown
    } catch (error: unknown) {
      throw new LlmError(`${url} did not answer with JSON`, 'DISCOVERY_FAILED', { cause: error })
    }
  }
  return undefined
}

/**
 * The thinking levels one model group declares.
 *
 * `supports_reasoning` decides whether the group thinks at all, and
 * `supported_reasoning_efforts` names the levels a request may ask for — the
 * same strings it sends as `reasoning_effort`. A level this build cannot
 * dispatch is dropped rather than offered; `off` is not a declared effort, and
 * only appears when a route can spell "stop thinking", which these groups do
 * not.
 * @param group - one `/model_group/info` entry.
 * @returns the declared levels in escalation order, or `undefined`.
 */
function declaredReasoningEfforts(group: Record<string, unknown>): readonly ModelThinkingLevel[] | undefined {
  if (group['supports_reasoning'] !== true) return undefined
  const declared = group['supported_reasoning_efforts']
  if (!Array.isArray(declared)) return undefined
  const levels = THINKING_LEVELS.filter(level => level !== 'off' && declared.some(value => value === level))
  return levels.length === 0 ? undefined : levels
}

/**
 * The model names the calling credential may use.
 *
 * This is the cheap half of an inventory read, so a periodic check can compare
 * the set and only fetch the expensive group report when it changed.
 * @param request - endpoint, credential, and cancellation of the read.
 * @returns the names in the gateway's own order.
 * @throws LlmError when the endpoint is unreadable.
 */
export async function readAvailableModels(request: GatewayRequest): Promise<readonly string[]> {
  const listed = await readEndpoint('/model/info', request)
  if (listed === undefined) {
    throw new LlmError(
      `${request.baseURL} does not report /model/info; the gateway cannot enumerate this credential's models`,
      'DISCOVERY_FAILED',
    )
  }
  const names: string[] = []
  for (const item of recordsOf(listed)) {
    const id = label(item['model_name'])
    if (id !== undefined && !names.includes(id)) names.push(id)
  }
  return names
}

/**
 * Read the models one gateway route may serve, sized by their model groups.
 * @param request - endpoint, credential, and cancellation of the read.
 * @returns the usable models in the gateway's own order, plus the skipped ones.
 * @throws LlmError when the availability endpoint itself is unreadable.
 */
export async function readGatewayInventory(request: GatewayRequest): Promise<GatewayInventory> {
  const names = await readAvailableModels(request)
  const described = await readEndpoint('/model_group/info', request)
  if (described === undefined) {
    // A gateway that does not describe its groups at all is a gateway this
    // read cannot judge, not one that reported nothing usable: the caller must
    // treat it as a failed read and keep what it already serves.
    throw new LlmError(
      `${request.baseURL} does not report /model_group/info; the gateway cannot describe this credential's models`,
      'DISCOVERY_FAILED',
    )
  }
  const groups = new Map<string, Record<string, unknown>>()
  for (const group of recordsOf(described)) {
    const name = label(group['model_group'])
    if (name !== undefined) groups.set(name, group)
  }
  const models: GatewayModel[] = []
  const skipped: GatewaySkip[] = []
  for (const id of names) {
    const group = groups.get(id)
    if (group === undefined) {
      skipped.push({ id, reason: 'the gateway does not report this model in /model_group/info' })
      continue
    }
    // Only a chat model can answer a conversation; an embedding or rerank
    // group the credential also covers must not reach the composer.
    const mode = label(group['mode'])
    if (mode !== undefined && mode !== 'chat') {
      skipped.push({ id, reason: `model group mode "${mode}" is not chat` })
      continue
    }
    const contextWindow = capacity(group['max_input_tokens'])
    if (contextWindow === undefined) {
      skipped.push({ id, reason: 'model group declares no max_input_tokens' })
      continue
    }
    const maxTokens = capacity(group['max_output_tokens'])
    if (maxTokens === undefined) {
      skipped.push({ id, reason: 'model group declares no max_output_tokens' })
      continue
    }
    const reasoningEfforts = declaredReasoningEfforts(group)
    models.push({
      id,
      name: id,
      contextWindow,
      maxTokens,
      input: group['supports_vision'] === true ? ['text', 'image'] : ['text'],
      ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
    })
  }
  return { models, skipped }
}
