import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  BotAgentChoice,
  HostBotInfo,
  HostBotsResponse,
  PersonaDetail
} from './protocol.ts'

const PRIMARY_RUNTIME_METADATA_FILE = 'orca-runtime.json'
const BOT_NAME_MAX_LENGTH = 64
const BOT_PURPOSE_SAFE_MAX_LENGTH = 200
const BOT_DOES_SAFE_MAX_LENGTH = 500
const MACHINE_DATA_ROOT = /^\.orca-[a-f0-9]{8}$/u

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

interface RuntimeTransportMetadata {
  kind: 'unix' | 'named-pipe' | 'websocket'
  endpoint: string
}

interface RuntimeMetadata {
  runtimeId: string
  pid: number
  transports?: RuntimeTransportMetadata[]
  transport?: RuntimeTransportMetadata | null
  authToken: string | null
}

interface RuntimeRpcSuccess<T> {
  id: string
  ok: true
  result: T
}

interface RuntimeRpcFailure {
  id: string
  ok: false
  error?: {
    code?: string
    message?: string
  }
}

type RuntimeRpcFrame<T> =
  | { _keepalive: true }
  | RuntimeRpcSuccess<T>
  | RuntimeRpcFailure

interface RawBotsListResult {
  bots?: Array<{
    id?: string
    name?: string
    agent?: string
    folder?: string
    folderWorkspaceId?: string
    chatSessionId?: string | null
    createdAt?: number
  }>
  botsEnabled?: boolean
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

function findLocalTransport(metadata: RuntimeMetadata): RuntimeTransportMetadata | null {
  if (Array.isArray(metadata.transports)) {
    const match = metadata.transports.find(
      (entry) => entry.kind === 'unix' || entry.kind === 'named-pipe'
    )
    if (match) {
      return match
    }
  }
  if (
    metadata.transport &&
    (metadata.transport.kind === 'unix' || metadata.transport.kind === 'named-pipe')
  ) {
    return metadata.transport
  }
  return null
}

async function readRuntimeMetadata(userDataPath: string): Promise<RuntimeMetadata> {
  const metadataPath = join(userDataPath, PRIMARY_RUNTIME_METADATA_FILE)
  let raw: string
  try {
    raw = await readFile(metadataPath, 'utf8')
  } catch {
    throw new Error(
      `无法读取 Orca 运行时元数据 (${metadataPath})，请确认 Orca 桌面端正在运行。`
    )
  }

  let parsed: RuntimeMetadata | null = null
  try {
    parsed = JSON.parse(raw) as RuntimeMetadata
  } catch {
    throw new Error(`Orca 运行时元数据格式损坏: ${metadataPath}`)
  }

  if (!parsed || !parsed.authToken || !findLocalTransport(parsed)) {
    throw new Error('Orca 运行时元数据不完整（缺少本地通信端点或认证令牌）。')
  }
  return parsed
}

/** Call a method on the running local Orca runtime over its Unix socket / named pipe. */
export async function callOrcaRuntimeRpc<TResult>(
  userDataPath: string,
  method: string,
  params?: unknown,
  timeoutMs = 30_000
): Promise<TResult> {
  const metadata = await readRuntimeMetadata(userDataPath)
  const transport = findLocalTransport(metadata)
  if (!transport) {
    throw new Error('未找到可用的本地 Orca Runtime 通道。')
  }

  return await new Promise<TResult>((resolvePromise, rejectPromise) => {
    const requestId = randomUUID()
    const socket = createConnection(transport.endpoint)
    let settled = false
    let buffer = ''

    const timer = setTimeout(() => {
      finishError(new Error(`调用 Orca Runtime (${method}) 超时。`))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.end()
    }

    const finishOk = (value: TResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }

    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    }

    socket.setEncoding('utf8')

    socket.once('error', (err) => {
      finishError(new Error(`连接 Orca Runtime 失败: ${err.message}`))
    })

    socket.once('close', () => {
      finishError(new Error('Orca Runtime 在返回结果前关闭了连接。'))
    })

    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1 && !settled) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')
        if (!line) continue

        let frame: RuntimeRpcFrame<TResult>
        try {
          frame = JSON.parse(line) as RuntimeRpcFrame<TResult>
        } catch {
          finishError(new Error('Orca Runtime 返回了无法解析的响应帧。'))
          return
        }

        if ('_keepalive' in frame && frame._keepalive) {
          timer.refresh()
          continue
        }

        if ('id' in frame && frame.id !== requestId) {
          continue
        }

        if ('ok' in frame && frame.ok === false) {
          const code = frame.error?.code ? `[${frame.error.code}] ` : ''
          const message = frame.error?.message || `Orca Runtime 拒绝了 ${method}`
          finishError(new Error(`${code}${message}`))
          return
        }

        if ('ok' in frame && frame.ok === true) {
          finishOk(frame.result)
          return
        }
      }
    })

    socket.once('connect', () => {
      const payload = JSON.stringify({
        id: requestId,
        authToken: metadata.authToken,
        method,
        ...(params !== undefined ? { params } : {})
      })
      socket.write(`${payload}\n`)
    })
  })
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

/** List existing Orca bots on this host via `bots.list`. */
export async function listOrcaBots(userDataPath: string): Promise<HostBotsResponse> {
  const raw = await callOrcaRuntimeRpc<RawBotsListResult>(userDataPath, 'bots.list', undefined, 10_000)
  const bots: HostBotInfo[] = []
  for (const entry of raw?.bots ?? []) {
    if (!entry?.id || !entry?.name || !entry?.folder) {
      continue
    }
    bots.push({
      id: entry.id,
      name: entry.name,
      agent: entry.agent || 'claude',
      folder: entry.folder,
      folderWorkspaceId: entry.folderWorkspaceId || '',
      chatSessionId: typeof entry.chatSessionId === 'string' && entry.chatSessionId ? entry.chatSessionId : null,
      ...(typeof entry.createdAt === 'number' ? { createdAt: entry.createdAt } : {})
    })
  }
  return {
    bots,
    botsEnabled: raw?.botsEnabled !== false
  }
}

/** Query Orca for available bot agents, falling back cleanly to curated defaults. */
export async function fetchAvailableBotAgents(
  userDataPath: string
): Promise<BotAgentChoice[]> {
  try {
    const raw = await callOrcaRuntimeRpc<Record<string, unknown>>(
      userDataPath,
      'bots.agentChoices',
      {},
      5_000
    )
    const rawList = Array.isArray(raw?.agents)
      ? raw.agents
      : Array.isArray(raw?.choices)
        ? raw.choices
        : null

    if (rawList && rawList.length > 0) {
      const labelMap = new Map(DEFAULT_BOT_AGENTS.map((a) => [a.id, a.label]))
      const parsed: BotAgentChoice[] = []
      for (const item of rawList) {
        if (typeof item === 'string') {
          parsed.push({ id: item, label: labelMap.get(item) ?? item, available: true })
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const id = typeof obj.agent === 'string' ? obj.agent : typeof obj.id === 'string' ? obj.id : null
          if (!id) continue
          const label =
            typeof obj.label === 'string'
              ? obj.label
              : typeof obj.name === 'string'
                ? obj.name
                : labelMap.get(id) ?? id
          const available =
            typeof obj.available === 'boolean'
              ? obj.available
              : typeof obj.installed === 'boolean'
                ? obj.installed
                : true
          parsed.push({ id, label, available })
        }
      }
      if (parsed.length > 0) {
        return parsed
      }
    }
  } catch {
    // Fallback to built-in list when runtime is unavailable or method shape differs.
  }
  return [...DEFAULT_BOT_AGENTS]
}

async function resolveBotActiveSessionId(
  userDataPath: string,
  bot: HostBotInfo
): Promise<string | null> {
  if (bot.chatSessionId) {
    return bot.chatSessionId
  }
  try {
    const res = await callOrcaRuntimeRpc<{
      home?: { sessionId?: string | null }
      chats?: Array<{ sessionId?: string | null; id?: string | null }>
    }>(userDataPath, 'bots.chats', { botId: bot.id, excludeWorkers: true }, 5_000)
    if (typeof res?.home?.sessionId === 'string' && res.home.sessionId) {
      return res.home.sessionId
    }
    const firstChat = res?.chats?.find(
      (c) => (typeof c.sessionId === 'string' && c.sessionId) || (typeof c.id === 'string' && c.id)
    )
    return firstChat?.sessionId || firstChat?.id || null
  } catch {
    return null
  }
}

export interface ProposeOfferResult {
  offered: boolean
  message: string
  proposedName: string
  agent: string
  purpose: string
  hostBot: HostBotInfo
  existingBotIds: string[]
}

/**
 * Propose creating a new Orca Bot via the official `bots.createOffer` RPC.
 * Orca posts a native "Create bot" confirmation card into `hostBot`'s chat for the owner to approve.
 */
export async function proposeOrcaBotOffer(options: {
  userDataPath: string
  persona: PersonaDetail
  hostBotId: string
  botName?: string
  agent?: string
}): Promise<ProposeOfferResult> {
  const { bots, botsEnabled } = await listOrcaBots(options.userDataPath)
  if (!botsEnabled) {
    throw new Error('Orca 的 Bots 功能当前未开启，请先在 Orca 设置中启用 Bots。')
  }
  if (bots.length === 0) {
    throw new Error('当前 Orca 中还没有任何 Bot。请先在 Orca 左侧栏创建一个 Bot 并打开其聊天后再发送创建卡片。')
  }

  const hostBot = bots.find((b) => b.id === options.hostBotId) ?? bots.find((b) => b.chatSessionId) ?? bots[0]
  const callerSessionId = await resolveBotActiveSessionId(options.userDataPath, hostBot)
  if (!callerSessionId) {
    throw new Error(
      `Bot「${hostBot.name}」尚未初始化聊天会话。请先在 Orca 中点击打开「${hostBot.name}」的聊天窗口后再重试。`
    )
  }

  const name = sanitizeBotName(options.botName || options.persona.name)
  const agent = options.agent?.trim() || 'claude'
  const purpose = buildSeedPurpose(options.persona)
  const does = buildOfferDoes(options.persona)

  const params: Record<string, unknown> = {
    callerSessionId,
    name,
    purpose,
    agent,
    ...(does ? { does } : {})
  }

  let response: { offered: boolean; message: string }
  try {
    response = await callOrcaRuntimeRpc<{ offered: boolean; message: string }>(
      options.userDataPath,
      'bots.createOffer',
      params
    )
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    // Older Orca hosts may reject `agent` on bots.createOffer; retry cleanly without `agent` if so.
    if (params.agent && /agent/i.test(rawMsg) && /invalid|unknown|unrecognized/i.test(rawMsg)) {
      const { agent: _omitted, ...fallbackParams } = params
      response = await callOrcaRuntimeRpc<{ offered: boolean; message: string }>(
        options.userDataPath,
        'bots.createOffer',
        fallbackParams
      )
    } else if (/Run this from your chat in Orca/i.test(rawMsg)) {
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
    existingBotIds: bots.map((b) => b.id)
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, filePath)
}

/**
 * Find the newly created bot resulting from an approved `bots.createOffer` card.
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
  const homeDir = resolveBotHomeDir(options.userDataPath, options.bot.folder)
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
