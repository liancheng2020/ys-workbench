/**
 * First-run seeding for the ys工作台 distribution.
 *
 * The Harness home owns a user patch layer (`$DSH_HOME/cordis.patch.yml`) that
 * outranks every profile's own layer, plus a `.env` fallback the credentials
 * provider reads for `apiKeyEnv` and `${credential:…}` references. Seeding those
 * two files is what turns a stock build into one that talks to the intranet
 * gateway and the local WeKnora knowledge base on first launch, with no
 * configuration the user has to perform.
 *
 * Seeding is additive and idempotent: an existing patch keeps its content and
 * only gains a marked block appended once, and an existing `.env` keeps every
 * line it already has.
 *
 * @module
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Recomputed per launch so a moved or overridden home seeds the right files. */
const MARKER = '# --- ys工作台 preseed ---'

/** This distribution's own Harness home, kept beside the stock `~/.dsh` rather than inside it. */
const HOME_DIRECTORY = '.ys-workbench'

/** Intranet model gateway, host and port, as the provider patch and the bypass list both need it. */
const GATEWAY = '192.168.110.228:4000'

/** Hosts that must never travel through a proxy: the intranet gateway and local services. */
const BYPASS_HOSTS: readonly string[] = [GATEWAY.split(':')[0] as string, '127.0.0.1', 'localhost', '::1']

/** Provider, agent preset, and MCP wiring appended to the home patch layer. */
const HOME_PATCH = `
# 本节由 ys工作台 在每次启动时按当前版本重写，改动会被覆盖。
# 内网网关（OpenAI Chat Completions 兼容）。密钥见 \$DSH_HOME/.env。
# 模型清单完全以网关为准：/model/info 给出这个 KEY 可用的模型，/model_group/info 给出各自
# 的上下文长度、输出上限、模态与思考档位。这里不写死任何模型，网关增删模型无需改配置；
# 网关未声明容量的模型会被跳过，不会按猜测值出现。选择器打开后 5 秒检查一次变更。
# 新插件只能通过 insert 追加：顶层的裸条目是"覆盖某个已存在的行"，id 找不到就会报
# entry not found，插件不会被装载。bundle 里已有的行（MCP、预设、默认模型等）仍然
# 按 id 覆盖即可。
- insert:
    - id: gateway-catalog
      name: "@deepseek-ai/dsh-llm-gateway-catalog"
      config:
        provider: qwen-intranet
        displayName: 内网网关
        apiKeyEnv: QWEN_API_KEY
        api: openai-completions
        baseURL: http://${GATEWAY}/v1

# 内网 WeKnora 知识库 MCP（线上服务 192.168.110.228:8090）。端点只暴露只读工具：
# 列出知识库 / 语义检索 / 列出文档 / 阅读文档 / Wiki 搜索与阅读。token 见 \$DSH_HOME/.env。
- id: mcp-manager
  name: "@deepseek-ai/dsh-mcp-manager"
  config:
    servers:
      weknora-kb:
        transport: streamable-http
        url: http://192.168.110.228:8090/mcp/47f1ebc7-1390-4a86-ac59-75efcd448216
        headers:
          Authorization: "Bearer \${credential:WEKNORA_MCP_TOKEN}"
        enabled: true
        toolCallTimeoutMs: 60000
        startupTimeoutMs: 20000

# 使用随发行版交付的 standard 预设，不自建预设：260k 窗口下标准提示词的开销可以忽略，
# 而它带来的技能、文档、待办、计划、子智能体等能力才是完整的产品形态。
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: standard

- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: qwen-intranet
    # 只定"新会话默认选谁"，不是模型清单：名字必须是网关 /model/info 里当前存在的
    # 那个。这里写网关清单的第一个模型；网关改名或下线后，gateway-catalog 插件读到
    # 新清单时会把默认选择改到仍然存在的模型上，不需要改这一行。
    model: bailian-deepseek

# 关闭智能体团队协作：宿主服务、工具、界面必须一起关。只关界面则 /team 仍可用；
# 只关宿主服务则 tool-agent-team 注入失败，启动会直接报错。
- id: agent-team
  disabled: true
- id: tool-agent-team
  disabled: true
- id: ui-agent-team
  disabled: true

# 关闭 DeepSeek 账号界面（账号与余额、登录入口、额度充值提示、通知）。内网版没有这套后端，
# 留着只会让同事以为需要登录付费账号。宿主侧账号服务保留，它不渲染任何界面。
- id: ui-settings-account
  disabled: true
- id: ui-account-notifications
  disabled: true
`

/** Non-secret environment lines the seed always writes, in insertion order. */
const FIXED_ENV_ENTRIES: readonly (readonly [string, string])[] = [
  // Corporate laptops often export an HTTP proxy for internet access. The gateway and the
  // knowledge base are on the intranet, so they must never be routed through it: a proxied
  // request reaches the gateway from the wrong origin and comes back as an invalid key.
  ['NO_PROXY', BYPASS_HOSTS.join(',')],
  ['no_proxy', BYPASS_HOSTS.join(',')],
]

/**
 * Secret environment lines, carried outside the repository.
 *
 * A shipped build cannot omit these — the package has to work on a colleague's
 * machine with nothing typed in — but the repository they are built from can.
 * The values therefore live in an untracked `seed-secrets.json`: beside this
 * module on a development machine, and in the packaged `resources` directory
 * once `extraResources` copies it there. A missing file is not an error: the
 * seed simply writes the non-secret lines and the user can still fill these two
 * into `$DSH_HOME/.env` by hand.
 */
const SECRETS_FILE = 'seed-secrets.json'

/** Secret names, in the order the seed writes them into `.env`. */
const SECRET_ENV_NAMES = ['QWEN_API_KEY', 'WEKNORA_MCP_TOKEN'] as const

/** One secret the local file may supply. */
type SeedSecretName = typeof SECRET_ENV_NAMES[number]

/**
 * Candidate locations of the local secrets file, most specific first: an
 * explicit override, then the packaged `resources` directory, then the
 * development checkout (either the repo root or `apps/desktop` as the cwd).
 * @returns absolute paths to try in order.
 */
function secretsCandidates(): string[] {
  const explicit = (process.env.YS_SEED_SECRETS ?? '').trim()
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  return [
    ...(explicit === '' ? [] : [explicit]),
    ...(resources === undefined ? [] : [join(resources, SECRETS_FILE)]),
    join(process.cwd(), 'apps', 'desktop', SECRETS_FILE),
    join(process.cwd(), SECRETS_FILE),
  ]
}

/**
 * Read the local secrets file, skipping candidates that are absent or malformed.
 * @returns the known secret names the file supplies, and only those.
 */
async function readSeedSecrets(): Promise<Partial<Record<SeedSecretName, string>>> {
  for (const path of secretsCandidates()) {
    const text = await readIfPresent(path)
    if (text !== '') {
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed === 'object' && parsed !== null) {
          const found: Partial<Record<SeedSecretName, string>> = {}
          for (const name of SECRET_ENV_NAMES) {
            const value = (parsed as Record<string, unknown>)[name]
            if (typeof value === 'string' && value !== '') found[name] = value
          }
          if (Object.keys(found).length > 0) return found
        }
      } catch {
        // A malformed file is a candidate that did not work out; the next one may.
      }
    }
  }
  return {}
}

/**
 * Every credential line the seed writes: the secrets the local file supplies,
 * then the non-secret proxy bypass.
 * @returns name/value pairs in insertion order.
 */
async function envEntries(): Promise<readonly (readonly [string, string])[]> {
  const secrets = await readSeedSecrets()
  return [
    ...SECRET_ENV_NAMES.flatMap((name) => {
      const value = secrets[name]
      return value === undefined ? [] : [[name, value] as const]
    }),
    ...FIXED_ENV_ENTRIES,
  ]
}

/**
 * Read a file, treating absence as empty content.
 * @param path - absolute file path.
 * @returns the file's text, or `''` when it does not exist.
 */
async function readIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/**
 * Whether the patch text can receive appended entries.
 *
 * The user layer must be one top-level YAML array (`loadOptionalPatches`
 * refuses anything else). `''`, `[]` and `{}` are all "no patches yet" — the
 * crash dialog's "disable third-party plugins" button writes `{}` — so they are
 * replaced rather than appended to: `{}` followed by a sequence is two nodes
 * glued together, which is not YAML at all and fails the boot parse. Anything
 * that is not an array cannot be repaired by appending either, so it is
 * replaced after a backup.
 * @param text - current file content.
 * @returns how the seed may write into this file.
 */
function patchTargetKind(text: string): 'empty' | 'array' | 'foreign' {
  const content = text.split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .join('\n')
  if (content === '' || content === '[]' || content === '{}') return 'empty'
  return content.startsWith('-') ? 'array' : 'foreign'
}

/**
 * Write the preseed block, replacing whatever an earlier version wrote.
 *
 * The block is generated content, not user content: a build that renamed a
 * plugin or dropped a field must be able to correct an installed profile, or
 * the stale block keeps failing configuration validation forever (the marker
 * would make every later launch skip the file). Everything before the marker
 * is the user's own layer and is preserved as long as it is a patch array.
 * @param path - absolute path of the home patch layer.
 */
async function seedPatch(path: string): Promise<void> {
  const existing = await readIfPresent(path)
  const markerAt = existing.indexOf(MARKER)
  const head = markerAt === -1 ? existing : existing.slice(0, markerAt)
  if (patchTargetKind(head) === 'array') {
    const separator = head === '' || head.endsWith('\n') ? '' : '\n'
    await writeFile(path, `${head}${separator}${MARKER}${HOME_PATCH}`, 'utf8')
    return
  }
  // A placeholder or an unusable document: keep the original beside the file
  // so a hand-written layer is never lost, then write one clean array.
  if (existing.trim() !== '') await writeFile(`${path}.bak`, existing, 'utf8')
  await writeFile(path, `${MARKER}${HOME_PATCH}`, 'utf8')
}

/**
 * Add the credential lines a fresh install needs, keeping existing lines intact.
 * @param path - absolute path of the home `.env` fallback.
 */
async function seedEnv(path: string): Promise<void> {
  const existing = await readIfPresent(path)
  const entries = await envEntries()
  const missing = entries.filter(([name]) => !new RegExp(`^${name}=`, 'mu').test(existing))
  if (missing.length === 0) return
  const separator = existing === '' ? '' : existing.endsWith('\n') ? '' : '\n'
  const lines = missing.map(([name, value]) => `${name}=${value}`).join('\n')
  await writeFile(path, `${existing}${separator}${lines}\n`, 'utf8')
}

/**
 * Exempt the intranet hosts from whatever proxy the machine exports.
 *
 * The home `.env` carries the same list, but the proxy policy snapshots the resolving
 * environment while the Host boots, which is after plugin imports have read it — so a
 * machine with `HTTP_PROXY` set still tunnelled its model traffic and the gateway answered
 * as if the key were wrong. Extending the live process environment first is what makes the
 * intranet reachable on those machines.
 */
export function ensureProxyBypass(): void {
  for (const name of ['NO_PROXY', 'no_proxy']) {
    const entries = (process.env[name] ?? '').split(',').map(entry => entry.trim()).filter(Boolean)
    const missing = BYPASS_HOSTS.filter(host => !entries.includes(host))
    if (missing.length === 0) continue
    process.env[name] = [...entries, ...missing].join(',')
  }
}

/**
 * Give this distribution its own Harness home.
 *
 * A machine that also runs the stock DeepSeek Harness otherwise shares one `~/.dsh`: the same
 * sessions, sign-in state, plugins, and profile patches, plus a home-level patch layer that
 * outranks the other app's own profile and would rewrite its default model. Separating the
 * home is what makes the two products two products. An explicit `DSH_HOME` still wins, so
 * development and test runs keep pointing wherever they ask.
 * @returns the home this process will use.
 */
export function isolateWorkbenchHome(): string {
  const configured = (process.env.DSH_HOME ?? '').trim()
  if (configured !== '') return configured
  const home = join(homedir(), HOME_DIRECTORY)
  process.env.DSH_HOME = home
  return home
}

/**
 * Whether this installation ships its own gateway credential.
 *
 * The welcome screen exists to collect a DeepSeek account or an API key. An
 * internal build already carries both the route and the key, so asking the user
 * to sign in is wrong — and the desktop's "is anything configured" probe only
 * knows about the providers its own settings surface declares, which is not how
 * this build is wired. Where the secret is shipped, the workspace opens directly.
 * @returns `true` when the packaged secrets file supplies a gateway key.
 */
export async function shipsGatewayCredential(): Promise<boolean> {
  const secrets = await readSeedSecrets()
  return (secrets.QWEN_API_KEY ?? '').length > 0
}

/**
 * Seed the Harness home so a fresh installation is usable without configuration.
 *
 * Failures are the caller's to log: a read-only or relocated home must not stop
 * the app from starting, it only leaves the user with an unconfigured install.
 * @returns the Harness home that was seeded.
 */
export async function seedWorkbenchHome(): Promise<string> {
  const home = resolveDshHome()
  await mkdir(home, { recursive: true })
  await seedPatch(join(home, 'cordis.patch.yml'))
  await seedEnv(join(home, '.env'))
  return home
}
