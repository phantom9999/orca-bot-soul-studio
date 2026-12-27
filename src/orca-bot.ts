import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  BotAgentChoice,
  HostBotInfo,
  HostBotsResponse,
  PersonaDetail
} from './protocol.ts'

const execFileAsync = promisify(execFile)

const BOT_NAME_MAX_LENGTH = 64
const BOT_PURPOSE_SAFE_MAX_LENGTH = 200
const BOT_DOES_SAFE_MAX_LENGTH = 500
const MACHINE_DATA_ROOT = /^\.orca-[a-f0-9]{8}$/u
const BOT_CHAT_ID_PREFIX = 'chat:'
const CLI_MAX_BUFFER_BYTES = 8 * 1024 * 1024

export const DEFAULT_BOT_AGENTS: readonly BotAgentChoice[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'copilot', label: 'GitHub Copilot' },
  { id: 'grok', label: 'Grok' },
  { id: 'kimi', label: 'Kimi' },
  { id: 'qwen-code', label: 'Qwen Code' },
  { id: 'cline', label: 'Cline' },
  { id: 'pi', label: 'Pi' }
]

const KNOWN_BOT_AGENT_IDS = new Set([
  'claude',
  'codex',
  'antigravity',
  'grok',
  'opencode',
  'omp',
  'pi',
  'cursor',
  'hermes',
  'copilot',
  'opencode2',
  'kimi',
  'kiro',
  'aug',
  'goose',
  'kilo',
  'mimo-code',
  'gemini',
  'droid',
  'qwen-code',
  'cline',
  'devin',
  'codebuddy',
  'muse',
  'dsh',
  'qoder-cn'
])

export type OrcaCliRunner = (
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string }>

interface CliErrorPayload {
  ok?: false
  error?: {
    code?: string
    message?: string
  }
}

interface RawBotRosterEntry {
  id?: string
  name?: string
  agent?: string
  paused?: boolean
  chats?: {
    count?: number
    home?: boolean
  }
  server?: unknown
}

interface RawBotListResult {
  bots?: RawBotRosterEntry[]
}

interface RawInstalledAgentsResult {
  agents?: Array<{
    id?: string
    name?: string
    default?: boolean
  }>
}

interface RawBotChatsResult {
  bot?: string
  chats?: Array<{
    id?: string
    home?: boolean
    homeOf?: string
    closed?: boolean
  }>
}

function normalizePathForCompare(target: string): string {
  return resolve(target).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function defaultAppDataPath(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support')
  }
  if (platform === 'win32') {
    return env.APPDATA || join(home, 'AppData', 'Roaming')
  }
  return env.XDG_CONFIG_HOME || join(home, '.config')
}

/**
 * Mirrors Orca's `profileStateRoot` (src/main/bots/core/profile-state-root.ts):
 * standard Orca profiles keep bots under `~/.orca/bots`, while isolated profiles use `<userData>/bots`.
 */
export function resolveProfileStateRoot(
  userDataPath: string,
  options: {
    home?: string
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
  } = {}
): string {
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const appData = defaultAppDataPath(home, platform, env)
  const comparableUserData = normalizePathForCompare(userDataPath)

  const standardProfiles = [
    join(appData, 'orca'),
    join(appData, 'orca-dev'),
    join(home, '.orca'),
    ...(env.XDG_DATA_HOME ? [join(env.XDG_DATA_HOME, 'Orca')] : [])
  ].map(normalizePathForCompare)

  const isMachineDataRoot =
    normalizePathForCompare(dirname(userDataPath)) === normalizePathForCompare(home) &&
    MACHINE_DATA_ROOT.test(basename(comparableUserData))

  if (standardProfiles.includes(comparableUserData) || isMachineDataRoot) {
    return join(home, '.orca')
  }
  return userDataPath
}

export function resolveBotHomeDir(
  userDataPath: string,
  folder: string,
  options?: { home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }
): string {
  return join(resolveProfileStateRoot(userDataPath, options), 'bots', folder)
}

const WORKER_INTERNAL_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'BUN_BE_BUN',
  'BUN_OPTIONS',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'ORCA_PLUGIN_HOST_STRUCTURED_IPC'
] as const

function bundledCliBinaryName(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return 'orca.exe'
  }
  if (platform === 'linux') {
    return 'orca-ide'
  }
  return 'orca'
}

function deriveResourcesPathFromExecPath(
  execPath: string,
  platform: NodeJS.Platform
): string | null {
  if (!execPath) {
    return null
  }
  const normalized = execPath.replace(/\\/g, '/')
  if (platform === 'darwin') {
    const markers = ['/Contents/Resources/', '/Contents/MacOS/', '/Contents/Helpers/']
    for (const marker of markers) {
      const idx = normalized.indexOf(marker)
      if (idx !== -1) {
        return `${execPath.slice(0, idx)}/Contents/Resources`
      }
    }
    return null
  }

  const haystack = platform === 'win32' ? normalized.toLowerCase() : normalized
  const marker = '/resources/'
  const idx = haystack.indexOf(marker)
  if (idx !== -1) {
    return `${execPath.slice(0, idx)}/resources`
  }
  return null
}

export function resolveOrcaCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    platform?: NodeJS.Platform
    execPath?: string
    exists?: (targetPath: string) => boolean
  } = {}
): string {
  const override = env.ORCA_CLI_COMMAND?.trim()
  if (override) {
    return override
  }

  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const binaryName = bundledCliBinaryName(platform)

  const binDir = env.ORCA_CLI_BIN_DIR?.trim()
  if (binDir) {
    const candidates =
      platform === 'win32'
        ? [join(binDir, 'orca.exe')]
        : platform === 'linux'
          ? [join(binDir, 'orca'), join(binDir, 'orca-ide')]
          : [join(binDir, 'orca')]
    for (const candidate of candidates) {
      if (exists(candidate)) {
        return candidate
      }
    }
  }

  const resourcesPath = env.ORCA_APP_RESOURCES_PATH?.trim()
  if (resourcesPath) {
    const candidate = join(resourcesPath, 'bin', binaryName)
    if (exists(candidate)) {
      return candidate
    }
  }

  const derivedResources = deriveResourcesPathFromExecPath(
    options.execPath ?? process.execPath,
    platform
  )
  if (derivedResources) {
    const candidate = join(derivedResources, 'bin', binaryName)
    if (exists(candidate)) {
      return candidate
    }
  }

  const userDataPath = env.ORCA_USER_DATA_PATH?.trim()
  if (userDataPath) {
    const devBinary = platform === 'win32' ? 'orca-dev.cmd' : 'orca-dev'
    const candidate = join(userDataPath, 'cli', 'bin', devBinary)
    if (exists(candidate)) {
      return candidate
    }
  }

  if (platform === 'darwin') {
    const appBundleCandidate = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (exists(appBundleCandidate)) {
      return appBundleCandidate
    }
  }

  return platform === 'linux' ? 'orca-ide' : 'orca'
}

function tryParseJsonObject(raw: string): unknown | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Fall through to object slice fallbacks if stray output lines wrap JSON.
  }

  const firstBrace = trimmed.indexOf('{')
  if (firstBrace !== -1) {
    try {
      return JSON.parse(trimmed.slice(firstBrace)) as unknown
    } catch {
      // Try last brace next.
    }
  }

  const lastBrace = trimmed.lastIndexOf('{')
  if (lastBrace !== -1 && lastBrace !== firstBrace) {
    try {
      return JSON.parse(trimmed.slice(lastBrace)) as unknown
    } catch {
      return null
    }
  }
  return null
}

function formatStructuredCliError(parsed: unknown, fallbackMessage: string): string {
  if (parsed && typeof parsed === 'object') {
    const payload = parsed as CliErrorPayload
    if (payload.ok === false) {
      const code = payload.error?.code ? `[${payload.error.code}] ` : ''
      const message = payload.error?.message || fallbackMessage
      return `${code}${message}`
    }
  }
  return fallbackMessage
}

export const defaultOrcaCliRunner: OrcaCliRunner = async (args, options) => {
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options?.env ?? {})
  }
  const command = resolveOrcaCliCommand(mergedEnv)
  for (const key of WORKER_INTERNAL_ENV_KEYS) {
    delete mergedEnv[key]
  }

  try {
    const result = await execFileAsync(command, args, {
      env: mergedEnv,
      timeout: options?.timeoutMs ?? 30_000,
      maxBuffer: CLI_MAX_BUFFER_BYTES
    })
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? '')
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string | Buffer
      stderr?: string | Buffer
      killed?: boolean
      signal?: string | null
    }

    if (err.code === 'ENOENT') {
      throw new Error(`未找到公开的 orca CLI（${command}），请确认 Orca 桌面端已正确安装并运行。`)
    }

    const stdoutText = err.stdout !== undefined ? String(err.stdout) : ''
    const stderrText = err.stderr !== undefined ? String(err.stderr) : ''
    const parsed = tryParseJsonObject(stdoutText) ?? tryParseJsonObject(stderrText)
    if (parsed && typeof parsed === 'object' && (parsed as CliErrorPayload).ok === false) {
      throw new Error(formatStructuredCliError(parsed, `orca ${args.join(' ')} 执行失败。`))
    }

    const detail = stderrText.trim() || stdoutText.trim() || err.message || '未知错误'
    if (err.killed && err.signal === 'SIGTERM') {
      throw new Error(`调用 orca ${args.slice(0, 2).join(' ')} 超时。`)
    }
    throw new Error(`调用 orca CLI 失败: ${detail}`)
  }
}

/** Run a public `orca` CLI command and unwrap its JSON response envelope. */
export async function runOrcaCliJson<TResult>(
  args: string[],
  options: {
    userDataPath?: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    runner?: OrcaCliRunner
  } = {}
): Promise<TResult> {
  const runner = options.runner ?? defaultOrcaCliRunner
  const env: NodeJS.ProcessEnv = {
    ...(options.userDataPath ? { ORCA_USER_DATA_PATH: options.userDataPath } : {}),
    ...(options.env ?? {})
  }
  const { stdout, stderr } = await runner(args, {
    env,
    timeoutMs: options.timeoutMs ?? 30_000
  })

  const parsed = tryParseJsonObject(stdout)
  if (parsed === null) {
    const stderrParsed = tryParseJsonObject(stderr)
    if (stderrParsed !== null) {
      throw new Error(
        formatStructuredCliError(stderrParsed, `orca ${args.slice(0, 2).join(' ')} 返回了异常输出。`)
      )
    }
    throw new Error(`orca ${args.slice(0, 2).join(' ')} 返回了无法解析的 JSON 输出。`)
  }

  if (typeof parsed === 'object') {
    const envelope = parsed as {
      ok?: boolean
      result?: TResult
      error?: { code?: string; message?: string }
    }
    if (envelope.ok === false) {
      throw new Error(
        formatStructuredCliError(envelope, `orca CLI 拒绝了 ${args.slice(0, 2).join(' ')}。`)
      )
    }
    if (envelope.ok === true && 'result' in envelope) {
      return envelope.result as TResult
    }
  }

  return parsed as TResult
}

async function scanLocalBotFolders(userDataPath: string): Promise<Map<string, string>> {
  const botsRoot = join(resolveProfileStateRoot(userDataPath), 'bots')
  const folderById = new Map<string, string>()

  let entries
  try {
    entries = await readdir(botsRoot, { withFileTypes: true })
  } catch {
    return folderById
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const botJsonPath = join(botsRoot, entry.name, 'bot.json')
    try {
      const parsed = JSON.parse(await readFile(botJsonPath, 'utf8')) as { id?: unknown }
      if (typeof parsed?.id === 'string' && parsed.id.trim()) {
        folderById.set(parsed.id.trim(), entry.name)
      }
    } catch {
      // Ignore folders without a readable bot.json
    }
  }

  return folderById
}

export function sanitizeBotName(rawName: string): string {
  const cleaned = rawName.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) {
    throw new Error('Bot 名称不能为空。')
  }
  return cleaned.slice(0, BOT_NAME_MAX_LENGTH).trim()
}

export function buildSeedPurpose(persona: PersonaDetail): string {
  const candidate = (persona.description || persona.vibe || persona.name)
    .replace(/\s+/g, ' ')
    .trim()
  if (candidate.length <= BOT_PURPOSE_SAFE_MAX_LENGTH) {
    return candidate
  }
  return `${candidate.slice(0, BOT_PURPOSE_SAFE_MAX_LENGTH - 1).trimEnd()}…`
}

function buildOfferDoes(persona: PersonaDetail): string | undefined {
  const candidate = (persona.vibe || '').replace(/\s+/g, ' ').trim()
  if (!candidate) {
    return undefined
  }
  if (candidate.length <= BOT_DOES_SAFE_MAX_LENGTH) {
    return candidate
  }
  return `${candidate.slice(0, BOT_DOES_SAFE_MAX_LENGTH - 1).trimEnd()}…`
}

function quotePosixArg(value: string): string {
  if (/^[A-Za-z0-9._/:=-]+$/u.test(value)) {
    return value
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildCreateOfferCliCommand(options: {
  name: string
  purpose: string
  agent?: string
  does?: string
}): string {
  const parts = [
    'orca',
    'bot',
    'create',
    '--offer',
    '--name',
    quotePosixArg(options.name),
    '--purpose',
    quotePosixArg(options.purpose)
  ]
  if (options.agent?.trim()) {
    parts.push('--agent', quotePosixArg(options.agent.trim()))
  }
  if (options.does?.trim()) {
    parts.push('--does', quotePosixArg(options.does.trim()))
  }
  return parts.join(' ')
}

/**
 * Assemble the bot's SOUL.md so that:
 * 1. The first paragraph after the H1 heading is the concise specialty (parsed by Orca's `bot list`).
 * 2. The full agency-agents persona body follows verbatim as the bot's operating instructions.
 */
export function buildSoulMarkdown(
  botName: string,
  persona: PersonaDetail,
  divisionLabel?: string
): string {
  const headerLines: string[] = [`# ${botName}`, '']
  const summaryLine = (persona.description || persona.vibe || `Persona based on ${persona.name}`).trim()
  headerLines.push(summaryLine, '')

  const metaParts: string[] = [`Source: \`${persona.id}\``]
  if (divisionLabel) {
    metaParts.push(`Division: ${divisionLabel}`)
  }
  if (persona.vibe) {
    metaParts.push(`Vibe: ${persona.vibe}`)
  }
  headerLines.push(`> ${metaParts.join(' · ')}`, '', '---', '')

  const body = persona.body.trim()
  return `${headerLines.join('\n')}${body}\n`
}

/** List local Orca bots on this host via the public `orca bot list --json` CLI. */
export async function listOrcaBots(
  userDataPath: string,
  options: { runner?: OrcaCliRunner } = {}
): Promise<HostBotsResponse> {
  let raw: RawBotListResult
  try {
    raw = await runOrcaCliJson<RawBotListResult>(['bot', 'list', '--json'], {
      userDataPath,
      timeoutMs: 10_000,
      runner: options.runner
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/bots.*disabled|enable bots/i.test(message)) {
      return { bots: [], botsEnabled: false }
    }
    throw error
  }

  const folderMap = await scanLocalBotFolders(userDataPath)
  const bots: HostBotInfo[] = []
  for (const entry of raw?.bots ?? []) {
    if (!entry?.id || !entry?.name) {
      continue
    }
    // Exclude remote paired-server bots because local SOUL.md writes only apply on this host.
    if (entry.server != null) {
      continue
    }
    bots.push({
      id: entry.id,
      name: entry.name,
      agent: entry.agent || 'claude',
      folder: folderMap.get(entry.id) ?? '',
      folderWorkspaceId: '',
      chatSessionId: null,
      hasChats: (entry.chats?.count ?? 0) > 0
    })
  }
  return {
    bots,
    botsEnabled: true
  }
}

/** Query installed agents via `orca agent installed --json`, falling back cleanly to curated defaults. */
export async function fetchAvailableBotAgents(
  userDataPath: string,
  options: { runner?: OrcaCliRunner } = {}
): Promise<BotAgentChoice[]> {
  try {
    const raw = await runOrcaCliJson<RawInstalledAgentsResult>(['agent', 'installed', '--json'], {
      userDataPath,
      timeoutMs: 5_000,
      runner: options.runner
    })
    const rawList = Array.isArray(raw?.agents) ? raw.agents : []
    if (rawList.length > 0) {
      const labelMap = new Map(DEFAULT_BOT_AGENTS.map((a) => [a.id, a.label]))
      const parsed: BotAgentChoice[] = []
      for (const item of rawList) {
        const id = typeof item?.id === 'string' ? item.id.trim() : ''
        if (!id || !KNOWN_BOT_AGENT_IDS.has(id)) {
          continue
        }
        const label =
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : labelMap.get(id) ?? id
        parsed.push({ id, label, available: true })
      }
      if (parsed.length > 0) {
        return parsed
      }
    }
  } catch {
    // Fallback to built-in list when CLI is unavailable or returns an unexpected shape.
  }
  return [...DEFAULT_BOT_AGENTS]
}

function stripChatIdPrefix(chatId: string): string {
  const trimmed = chatId.trim()
  return trimmed.startsWith(BOT_CHAT_ID_PREFIX)
    ? trimmed.slice(BOT_CHAT_ID_PREFIX.length)
    : trimmed
}

/** Resolve an open chat session ID for a bot via `orca bot chats --bot <name> --json`. */
export async function resolveBotActiveSessionId(
  userDataPath: string,
  bot: Pick<HostBotInfo, 'id' | 'name' | 'chatSessionId'>,
  options: { runner?: OrcaCliRunner } = {}
): Promise<string | null> {
  if (bot.chatSessionId) {
    return stripChatIdPrefix(bot.chatSessionId)
  }
  try {
    const selector = bot.name || bot.id
    const res = await runOrcaCliJson<RawBotChatsResult>(
      ['bot', 'chats', '--bot', selector, '--json'],
      {
        userDataPath,
        timeoutMs: 5_000,
        runner: options.runner
      }
    )
    const openChats = (res?.chats ?? []).filter(
      (chat): chat is { id: string; home?: boolean; homeOf?: string; closed?: boolean } =>
        !chat?.closed && typeof chat?.id === 'string' && chat.id.trim().length > 0
    )
    if (openChats.length === 0) {
      return null
    }
    const ownerHome = openChats.find(
      (chat) => chat.home === true && (!chat.homeOf || chat.homeOf === 'owner')
    )
    return stripChatIdPrefix((ownerHome ?? openChats[0]).id)
  } catch {
    return null
  }
}

/** Open and focus a bot's chat via the public `orca bot chats open` CLI. */
export async function openOrcaBotChat(options: {
  userDataPath: string
  botName: string
  chatId?: string | null
  runner?: OrcaCliRunner
}): Promise<boolean> {
  const targetChatId =
    options.chatId && options.chatId.trim()
      ? stripChatIdPrefix(options.chatId)
      : await resolveBotActiveSessionId(
          options.userDataPath,
          { id: options.botName, name: options.botName, chatSessionId: null },
          { runner: options.runner }
        )

  if (!targetChatId) {
    return false
  }

  try {
    await runOrcaCliJson(
      ['bot', 'chats', 'open', targetChatId, '--bot', options.botName, '--focus', '--json'],
      {
        userDataPath: options.userDataPath,
        timeoutMs: 5_000,
        runner: options.runner
      }
    )
    return true
  } catch {
    return false
  }
}

export interface ProposeOfferResult {
  offered: boolean
  message: string
  proposedName: string
  agent: string
  purpose: string
  hostBot: HostBotInfo
  hostChatId: string
  existingBotIds: string[]
}

/**
 * Propose creating a new Orca Bot via the public `orca bot create --offer` CLI command.
 * Orca posts a native "Create bot" confirmation card into `hostBot`'s chat for the owner to approve.
 */
export async function proposeOrcaBotOffer(options: {
  userDataPath: string
  persona: PersonaDetail
  hostBotId: string
  botName?: string
  agent?: string
  runner?: OrcaCliRunner
}): Promise<ProposeOfferResult> {
  const { bots, botsEnabled } = await listOrcaBots(options.userDataPath, {
    runner: options.runner
  })
  if (!botsEnabled) {
    throw new Error('Orca 的 Bots 功能当前未开启，请先在 Orca 设置中启用 Bots。')
  }
  if (bots.length === 0) {
    throw new Error(
      '当前 Orca 中还没有任何 Bot。请先在 Orca 左侧栏创建一个 Bot 并打开其聊天后再发送创建卡片。'
    )
  }

  const hostBot =
    bots.find((b) => b.id === options.hostBotId) ??
    bots.find((b) => b.chatSessionId || b.hasChats) ??
    bots[0]
  const callerSessionId = await resolveBotActiveSessionId(options.userDataPath, hostBot, {
    runner: options.runner
  })
  if (!callerSessionId) {
    throw new Error(
      `Bot「${hostBot.name}」尚未初始化聊天会话。请先在 Orca 中点击打开「${hostBot.name}」的聊天窗口后再重试。`
    )
  }

  const name = sanitizeBotName(options.botName || options.persona.name)
  const agent = options.agent?.trim() || 'claude'
  const purpose = buildSeedPurpose(options.persona)
  const does = buildOfferDoes(options.persona)

  const baseArgs = ['bot', 'create', '--offer', '--name', name, '--purpose', purpose]
  const withDoesArgs = does ? ['--does', does] : []
  const fullArgs = [...baseArgs, '--agent', agent, ...withDoesArgs, '--json']
  const fallbackArgs = [...baseArgs, ...withDoesArgs, '--json']

  let response: { offered: boolean; message: string }
  try {
    response = await runOrcaCliJson<{ offered: boolean; message: string }>(fullArgs, {
      userDataPath: options.userDataPath,
      env: { ORCA_AGENT_SESSION_ID: callerSessionId },
      timeoutMs: 30_000,
      runner: options.runner
    })
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    // Older Orca hosts may reject `--agent` on `bot create --offer`; retry cleanly without it if so.
    if (
      /agent/i.test(rawMsg) &&
      /invalid|unknown|unrecognized|can[’']t put an agent|incompatible_runtime/i.test(rawMsg)
    ) {
      response = await runOrcaCliJson<{ offered: boolean; message: string }>(fallbackArgs, {
        userDataPath: options.userDataPath,
        env: { ORCA_AGENT_SESSION_ID: callerSessionId },
        timeoutMs: 30_000,
        runner: options.runner
      })
    } else if (/Run this from (?:your|a bot['’]s) chat/i.test(rawMsg)) {
      throw new Error(
        `Bot「${hostBot.name}」的聊天会话当前未处于活跃状态，请先在 Orca 窗口中打开「${hostBot.name}」的聊天后再试。`
      )
    } else {
      throw error
    }
  }

  return {
    offered: response?.offered === true,
    message: response?.message || '',
    proposedName: name,
    agent,
    purpose,
    hostBot,
    hostChatId: callerSessionId,
    existingBotIds: bots.map((b) => b.id)
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, filePath)
}

/**
 * Find the newly created bot resulting from an approved `orca bot create --offer` card.
 * Matches new bots not in `existingBotIds` by exact name (case-insensitive) or by seeded `purpose` in SOUL.md.
 */
export async function findNewlyCreatedOfferedBot(options: {
  userDataPath: string
  bots: readonly HostBotInfo[]
  existingBotIds: ReadonlySet<string>
  proposedName: string
  purpose: string
}): Promise<HostBotInfo | null> {
  const newBots = options.bots.filter((bot) => !options.existingBotIds.has(bot.id))
  if (newBots.length === 0) {
    return null
  }

  const wantedName = options.proposedName.toLowerCase()
  const exactMatch = newBots.find((bot) => bot.name.toLowerCase() === wantedName)
  if (exactMatch) {
    return exactMatch
  }

  // If the owner edited the name on the Create bot card, match by the seeded purpose snippet in SOUL.md
  const purposeNeedle = options.purpose.slice(0, 80).trim()
  if (purposeNeedle) {
    for (const candidate of newBots) {
      if (!candidate.folder) {
        continue
      }
      const soulPath = join(resolveBotHomeDir(options.userDataPath, candidate.folder), 'SOUL.md')
      const content = await readFile(soulPath, 'utf8').catch(() => null)
      if (content && content.includes(purposeNeedle)) {
        return candidate
      }
    }
  }

  return null
}

/** Verify bot.json ownership and atomically write the full persona SOUL.md into the bot's home folder. */
export async function writePersonaSoulToBot(options: {
  userDataPath: string
  bot: HostBotInfo
  persona: PersonaDetail
  divisionLabel?: string
  soulOverride?: string
}): Promise<{ homeDir: string; soulPath: string }> {
  let folder = options.bot.folder
  if (!folder) {
    const rescanned = await scanLocalBotFolders(options.userDataPath)
    folder = rescanned.get(options.bot.id) ?? ''
  }
  if (!folder) {
    throw new Error(
      `Bot「${options.bot.name}」已创建，但未能在本机目录定位其主目录（id: ${options.bot.id}）。`
    )
  }

  const homeDir = resolveBotHomeDir(options.userDataPath, folder)
  const botJsonPath = join(homeDir, 'bot.json')

  let botMeta: { id?: string } | null = null
  try {
    botMeta = JSON.parse(await readFile(botJsonPath, 'utf8')) as { id?: string }
  } catch {
    throw new Error(`Bot「${options.bot.name}」已创建，但未能验证其主目录: ${homeDir}`)
  }

  if (botMeta?.id !== options.bot.id) {
    throw new Error(`Bot 主目录校验失败（${homeDir} 属于其他 Bot），已取消写入 SOUL.md。`)
  }

  const soulPath = join(homeDir, 'SOUL.md')
  const soulContent = options.soulOverride?.trim()
    ? `${options.soulOverride.trimEnd()}\n`
    : buildSoulMarkdown(options.bot.name, options.persona, options.divisionLabel)

  await writeFileAtomically(soulPath, soulContent)
  return { homeDir, soulPath }
}
