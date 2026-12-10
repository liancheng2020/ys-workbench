/**
 * Turning one gateway inventory into resolved pi-ai profiles.
 *
 * The profiles are rebuilt from scratch on every read, so the route serves
 * exactly what the gateway reported at that moment: a model the gateway added
 * appears, one it removed disappears, and a capacity it changed is the one
 * requests use. Nothing is merged with the previous list.
 *
 * @module dsh-llm-gateway-catalog/profiles
 */

import type { Model } from '@earendil-works/pi-ai'
import type { PiAiCompatProfile, PiAiProviderProfile, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai/src/config.ts'
import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/src/config.ts'
import type { GatewayModel } from './inventory.ts'

/**
 * Route-level wire switches for an OpenAI-compatible gateway.
 *
 * Kept here rather than in configuration: they describe how this gateway
 * speaks, not what its models are, and a deployment that edits them edits this
 * package. `thinkingFormat` is deliberately absent — the gateway declares its
 * thinking levels as OpenAI `reasoning_effort` values, while pi-ai's `qwen`
 * format only sends a boolean `enable_thinking` and would ignore the level.
 */
const ROUTE_COMPAT: PiAiCompatProfile = {
  supportsDeveloperRole: false,
  maxTokensField: 'max_tokens',
}

/** One resolved route set, keyed by the route the plugin owns. */
export type ResolvedRoutes = ReadonlyMap<string, ResolvedPiAiProviderProfile>

/** What {@link buildProfiles} needs beyond the inventory itself. */
export interface ProfileSource {
  /** Route key the models are registered under. */
  readonly provider: string
  readonly displayName: string
  readonly baseURL: string
  readonly api: string
  /** Credential reference the adapter resolves per call; absent defers to pi-ai's own discovery. */
  readonly apiKeyEnv?: string
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Build the profiles one route serves from one inventory read.
 * @param source - route-level configuration.
 * @param models - the gateway's models, already sized and filtered.
 * @returns the resolved route set, ready for a `PiAiAdapter`.
 * @throws PiAiCatalogError when the inventory cannot form a serviceable route.
 */
export function buildProfiles(source: ProfileSource, models: readonly GatewayModel[]): ResolvedRoutes {
  const profile: PiAiProviderProfile = {
    displayName: source.displayName,
    ...source.apiKeyEnv === undefined ? {} : { apiKeyEnv: source.apiKeyEnv },
    api: source.api,
    baseURL: source.baseURL,
    ...source.headers === undefined ? {} : { headers: source.headers },
    compat: ROUTE_COMPAT,
    models: models.map(model => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: [...model.input] as Model<'openai-completions'>['input'],
      // The gateway's own level names are the wire spellings a request sends.
      ...model.reasoningEfforts === undefined ? {} : {
        reasoningEfforts: Object.fromEntries(model.reasoningEfforts.map(level => [level, level])),
      },
    })),
  }
  return resolveProfiles({ [source.provider]: profile })
}
