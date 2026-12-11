/**
 * A pi-ai route whose model list comes from an OpenAI-compatible gateway.
 *
 * The gateway answers two questions the installed pi-ai catalog cannot: which
 * models this credential may use (`/model/info`) and what each one is
 * (`/model_group/info`). This plugin reads both, turns the intersection into
 * resolved pi-ai profiles, and keeps one adapter registered for its route while
 * replacing the profiles underneath whenever the gateway's list changes — so
 * adding or removing a model at the gateway reaches the model selector without
 * a configuration edit or a restart.
 *
 * Reads are cheap and conditional: a periodic check fetches only the name list
 * and stops there unless the set actually changed. It runs at the fast rate
 * while a surface is reading the route, and at the slow rate otherwise, so an
 * added model is already in a selector's catalog the next time it opens rather
 * than only after a restart. Every swap is announced as `llm/models-updated`,
 * which is what makes a selector holding one cached catalog reload.
 *
 * A model the gateway reports without capacities is left out rather than sized
 * by a guess: pi-ai requires a context window and an output ceiling, and an
 * invented one would trim history or cap replies at a number nobody chose.
 *
 * @module dsh-llm-gateway-catalog
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only imports that augment Context with the settings service and Fiber with its entry.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
// Type-only: makes the deployment's default selection readable through `ctx.get`.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import z from '@deepseek-ai/schemastery'
import { credentialRef, normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import type { ApiKeyRejection } from '@deepseek-ai/dsh-credentials'
import { INVALID_CREDENTIAL_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { authContextFrom, credentialStoreFrom, PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { readAvailableModels, readGatewayInventory } from './inventory.ts'
import type { GatewayModel, GatewayRequest } from './inventory.ts'
import { buildProfiles } from './profiles.ts'
import { GatewayCatalogAdapter } from './wrapper.ts'

/** Plugin configuration: one gateway route. */
export interface Config {
  /** Route key the models register under; also the provider id surfaces show. */
  provider: string
  /** Display name shown in the model selector. */
  displayName: string
  /** Request base of the gateway, e.g. `http://gateway:4000/v1`. */
  baseURL: string
  /** Wire protocol the gateway speaks. */
  api: string
  /** Credential reference resolved per call; absent defers to pi-ai's own discovery. */
  apiKeyEnv?: string
  /** Deployment headers sent with every request and every inventory read. */
  headers?: Record<string, string>
  /** How often the watcher looks at the gateway while a surface is reading this route. */
  pollIntervalMs: number
  /** How long after the last read the watcher keeps the fast rate instead of the slow one. */
  activeWindowMs: number
  /**
   * The slow rate: how often an idle route still checks, and how often the full
   * report is re-read even when the name list is unchanged. A gateway can
   * resize a model, add a modality, or declare thinking levels without renaming
   * anything, and the cheap name check cannot see that.
   */
  fullRefreshMs: number
  /** Ceiling on one inventory read; a hung endpoint must not hold a selector open. */
  requestTimeoutMs: number
}

export const Config: z<Config> = z.object({
  provider: z.string().required(),
  displayName: z.string(),
  baseURL: z.string().required(),
  api: z.string().default('openai-completions'),
  apiKeyEnv: z.string().role('credential-ref'),
  headers: z.dict(z.string()),
  pollIntervalMs: z.number().default(5000),
  activeWindowMs: z.number().default(30_000),
  fullRefreshMs: z.number().default(60_000),
  requestTimeoutMs: z.number().default(10_000),
})

export const name = 'llm-gateway-catalog'

export const inject = ['llm']

/** Whether two name lists describe the same set, ignoring order. */
function sameModels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every(id => right.includes(id))
}

/**
 * Everything a selector can see about one inventory, as one comparable string.
 *
 * Names alone are not enough: a gateway can resize a model, add a modality, or
 * declare thinking levels under a name it kept, and a listener told nothing
 * would keep showing the stale description.
 * @param models - the models one read produced.
 * @returns a signature that changes exactly when the served catalog does.
 */
function fingerprint(models: readonly GatewayModel[]): string {
  return models
    .map(model => [model.id, model.contextWindow, model.maxTokens, model.input.join('+'),
      model.reasoningEfforts?.join(',') ?? ''].join('\u0000'))
    .join('\u0001')
}

/**
 * Register one gateway-backed pi-ai route and keep its models current.
 * @param ctx - context carrying the LLM registry and credential services.
 * @param config - the route and the watcher's timing.
 */
export function apply(ctx: Context, config: Config): void {
  const provider = config.provider
  const displayName = config.displayName ?? provider

  /**
   * Resolve one credential reference, or explain why it is unusable.
   *
   * A named reference that misses must fail loud: handing pi-ai `undefined`
   * would let it pick up an unrelated ambient key and bill another tenant.
   */
  const resolveCredential = async (ref: string, route: string): Promise<string | undefined> => {
    const credentials = ctx.get('credentials')
    const hit = credentials !== undefined
      ? (await credentials.resolve(credentialRef(ref)))?.value
      : launchEnvironmentOf(ctx).get(credentialRef(ref))?.value
    if (hit !== undefined && hit.length > 0) {
      const checked = normalizeApiKey(hit)
      if (checked.ok) return checked.value
      const defect: Record<ApiKeyRejection, string> = {
        empty: `is blank; set ${ref} to the raw key or export it in the launching environment`,
        illegalCharacters: `contains characters no HTTP header can carry; set ${ref} to the raw key alone`,
      }
      throw new LlmError(`llm-gateway-catalog: the API key resolved from ${ref} ${defect[checked.reason]}`, INVALID_CREDENTIAL_CODE)
    }
    throw new LlmError(
      `llm-gateway-catalog: no credential for route "${route}"; ${ref} is not set — store it through the`
      + ' credentials service or export it in the launching environment',
      'MISSING_CREDENTIAL',
    )
  }

  const resolveApiKey = async (route: string, profile: ResolvedPiAiProviderProfile): Promise<string | undefined> => {
    const ref = profile.apiKeyEnv
    if (ref === undefined) return undefined
    return resolveCredential(ref, route)
  }

  const auth = { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) }
  let adapter: PiAiAdapter | undefined
  let served: readonly string[] = []
  /** Signature of the catalog last announced, so a swap speaks exactly once. */
  let servedPrint = ''
  let lastRead = 0
  let lastFullRead = 0
  let lastAttempt = 0
  let stopped = false

  const request = async (signal: AbortSignal): Promise<GatewayRequest> => {
    const base: GatewayRequest = {
      baseURL: config.baseURL,
      ...config.headers === undefined ? {} : { headers: config.headers },
      signal,
    }
    if (config.apiKeyEnv === undefined) return base
    const apiKey = await resolveCredential(config.apiKeyEnv, provider)
    return apiKey === undefined ? base : { ...base, apiKey }
  }

  /**
   * Keep the deployment's default selection on a model the gateway still serves.
   *
   * A default names one model in the gateway's own spelling, and the gateway
   * may rename or withdraw it. Every Session created afterwards would then
   * start on a route that cannot answer. The first served model is the
   * gateway's own choice of what this credential may use.
   */
  const alignDefaultModel = async (): Promise<void> => {
    const defaults = ctx.get('agentDefaultModel')
    if (defaults === undefined || served.length === 0) return
    const current = defaults.currentSelection()
    if (current.provider !== provider || served.includes(current.model)) return
    const model = served[0] as string
    try {
      await defaults.saveSelection({ provider, model })
      ctx.logger.warn(
        `llm-gateway-catalog: default model "${current.model}" is no longer served by "${provider}";`
        + ` the default is now "${model}"`,
      )
    } catch (error: unknown) {
      ctx.logger.warn(
        `llm-gateway-catalog: could not move the default model off "${current.model}":`
        + ` ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * Tell every selector that this route's models changed.
   *
   * A selector keeps one catalog per Host generation and only reloads when
   * `llm/models-updated` names its provider — the event the bundled DeepSeek
   * route publishes for the same reason. A swap announced to nobody stays
   * invisible until the app restarts.
   * @param next - signature of the catalog about to be served.
   */
  const announce = (next: string): void => {
    if (next === servedPrint) return
    servedPrint = next
    ctx.emit('llm/models-updated', provider)
  }

  /** Read the gateway and swap the served models when they changed. */
  const refresh = async (): Promise<void> => {
    if (stopped) return
    lastAttempt = Date.now()
    const signal = AbortSignal.timeout(config.requestTimeoutMs)
    try {
      const base = await request(signal)
      const names = await readAvailableModels(base)
      // The cheap check: an unchanged name list means the expensive report
      // would say what the route already serves — until a full read is due,
      // because a capacity, a modality, or a thinking level can change under
      // a name the gateway kept.
      const fullReadDue = Date.now() - lastFullRead >= config.fullRefreshMs
      if (adapter !== undefined && !fullReadDue && sameModels(names, served)) return
      const inventory = await readGatewayInventory(base)
      lastFullRead = Date.now()
      const skipped = inventory.skipped.map(skip => `${skip.id} (${skip.reason})`).join(', ')
      const announced = fingerprint(inventory.models)
      if (inventory.models.length === 0) {
        // An empty list is the gateway's answer, not a hiccup. Keeping the
        // previous one would keep offering models the gateway no longer has,
        // and selecting one of those fails at the first request instead of
        // here, with nothing naming the gateway as the cause. The route
        // therefore serves nothing until a later read finds a usable model.
        // (`buildProfiles` is not asked to build an empty route: pi-ai reads
        // an empty model list as "serve the installed catalog", which is not
        // what an empty gateway report means.)
        adapter = undefined
        served = []
        ctx.logger.warn(`llm-gateway-catalog: "${provider}" reported no usable model; skipped: ${skipped}`)
        announce(announced)
        return
      }
      const profiles = buildProfiles({
        provider,
        displayName,
        baseURL: config.baseURL,
        api: config.api,
        ...config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv },
        ...config.headers === undefined ? {} : { headers: config.headers },
      }, inventory.models)
      // Swapped, not mutated: a reply already streaming holds the previous
      // adapter and finishes on the models it started with.
      adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey, auth })
      served = inventory.models.map(model => model.id)
      if (inventory.skipped.length > 0) {
        ctx.logger.debug(`llm-gateway-catalog: "${provider}" skipped ${inventory.skipped.length} model(s): ${skipped}`)
      }
      announce(announced)
      await alignDefaultModel()
    } catch (error: unknown) {
      // A failed read says nothing about the gateway's models, so the route
      // keeps serving what it last read.
      ctx.logger.warn(`llm-gateway-catalog: reading "${provider}" failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const wrapper = new GatewayCatalogAdapter({
    provider,
    displayName,
    current: () => adapter,
    activity: () => { lastRead = Date.now() },
  })
  ctx.llm.registerAdapter([provider], wrapper)

  // The provider directory is what makes this route *configured* for everything
  // outside the LLM seam: the desktop welcome gate asks the directory for each
  // route's credential reference and only enters the workspace when one of them
  // is stored. Without this entry the route serves models but the app still
  // greets the user with a sign-in page.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const directory = ctx.llm.registerConfigurableProviders([{
    provider,
    displayName,
    settingsNs,
    // This plugin's whole config is the route, and `apiKeyEnv` sits at its root.
    settingsPath: [],
    declared: true,
  }])
  ctx.effect(() => () => { directory() })

  ctx.effect(() => {
    const timer = setInterval(() => {
      const idle = Date.now() - lastRead > config.activeWindowMs
      // A surface that recently read this route keeps the fast rate. An idle
      // desktop still checks, just at the slow one: a model the gateway added
      // while nobody was looking is then already in the catalog the next time
      // a selector opens, instead of appearing only after a restart.
      if (idle && Date.now() - lastAttempt < config.fullRefreshMs) return
      void refresh()
    }, config.pollIntervalMs)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  })

  // The first read happens without waiting for a selector, so the route is
  // ready by the time one opens — and it retries with backoff until the route
  // actually serves something. A gateway that answers with nothing usable (a
  // model being re-provisioned, a credential not readable yet) must not leave
  // the route empty until someone opens the selector: with no model the
  // selector is exactly what the user cannot reach.
  const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000]
  const retryUntilServed = (attempt = 0): void => {
    if (stopped || served.length > 0 || attempt >= RETRY_DELAYS_MS.length) return
    setTimeout(() => {
      if (stopped || served.length > 0) return
      void refresh().then(() => retryUntilServed(attempt + 1))
    }, RETRY_DELAYS_MS[attempt])
  }
  void refresh().then(() => retryUntilServed())
}
