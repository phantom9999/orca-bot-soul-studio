import { randomUUID } from 'node:crypto'
import {
  ensureCatalogCloned,
  loadCatalog,
  readPersonaDetail,
  resolveCatalogCacheDir,
  resolveOrcaUserDataPath,
  syncCatalogRepo
} from './catalog.ts'
import {
  fetchAvailableBotAgents,
  findNewlyCreatedOfferedBot,
  listOrcaBots,
  openOrcaBotChat,
  proposeOrcaBotOffer,
  writePersonaSoulToBot
} from './orca-bot.ts'
import {
  CATALOG_SOURCES,
  DEFAULT_CATALOG_SOURCE,
  DEFAULT_PLUGIN_SETTINGS,
  normalizeCatalogSource,
  type BotAgentChoicesResponse,
  type BotOfferCompletedEvent,
  type CatalogInitResponse,
  type CatalogSourceId,
  type CatalogStatusEvent,
  type CreateBotInput,
  type CreateBotOfferResponse,
  type HostBotsResponse,
  type PersonaDetail,
  type PluginSettings
} from './protocol.ts'

interface OrcaWorkerApi {
  readonly api: { major: number; minor: number }
  readonly grantedCapabilities: readonly string[]
  log(message: string): void
  host: {
    has(method: string): boolean
    call<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      options?: { signal?: AbortSignal }
    ): Promise<T>
  }
  commands: {
    register(
      id: string,
      handler: (args: unknown, ctx: { signal?: AbortSignal }) => unknown | Promise<unknown>
    ): { dispose(): void }
  }
  panels: {
    handle<TInput = unknown, TOutput = unknown>(
      name: string,
      handler: (
        input: TInput,
        ctx: { panel?: string; signal?: AbortSignal }
      ) => TOutput | Promise<TOutput>
    ): { dispose(): void }
    post(event: string, payload: unknown, options?: { panel?: string }): void
  }
}

const LAST_SOURCE_STORAGE_KEY = 'lastSource'
const LAST_DIVISION_PREFIX = 'lastDivision:'
const OFFER_POLL_INTERVAL_MS = 1_500
const OFFER_WATCH_TIMEOUT_MS = 10 * 60 * 1_000

interface ActiveOfferWatch {
  timer: ReturnType<typeof setInterval>
  cancel: (reason: 'cancelled' | 'shutdown') => void
}

const activeWatches = new Map<string, ActiveOfferWatch>()

async function readPluginSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  if (!orca.host.has('settings.get')) {
    return { ...DEFAULT_PLUGIN_SETTINGS }
  }
  try {
    const res = await orca.host.call<{ settings?: Record<string, unknown> }>('settings.get')
    const raw = res?.settings ?? {}
    return {
      defaultAgent:
        typeof raw.defaultAgent === 'string' && raw.defaultAgent.trim()
          ? raw.defaultAgent.trim()
          : DEFAULT_PLUGIN_SETTINGS.defaultAgent
    }
  } catch {
    return { ...DEFAULT_PLUGIN_SETTINGS }
  }
}

async function readStoredString(orca: OrcaWorkerApi, key: string): Promise<string | null> {
  if (!orca.host.has('storage.get')) {
    return null
  }
  try {
    const res = await orca.host.call<{ value: unknown }>('storage.get', { key })
    return typeof res?.value === 'string' && res.value.trim() ? res.value : null
  } catch {
    return null
  }
}

async function saveStoredString(orca: OrcaWorkerApi, key: string, value: string): Promise<void> {
  if (!orca.host.has('storage.set')) {
    return
  }
  try {
    await orca.host.call('storage.set', { key, value })
  } catch {
    // Non-critical preference persistence
  }
}

async function notifyDesktop(orca: OrcaWorkerApi, title: string, body: string): Promise<void> {
  if (!orca.host.has('notifications.show')) {
    return
  }
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {
    // Best-effort notification
  }
}

function startOfferCompletionWatch(options: {
  orca: OrcaWorkerApi
  userDataPath: string
  offerWatchId: string
  existingBotIds: Set<string>
  proposedName: string
  purpose: string
  persona: PersonaDetail
  divisionLabel?: string
  soulOverride?: string
  openAfterCreate: boolean
}): void {
  const {
    orca,
    userDataPath,
    offerWatchId,
    existingBotIds,
    proposedName,
    purpose,
    persona,
    divisionLabel,
    soulOverride,
    openAfterCreate
  } = options

  const startedAt = Date.now()
  let polling = false
  let finished = false

  const stop = () => {
    if (finished) return
    finished = true
    const entry = activeWatches.get(offerWatchId)
    if (entry) {
      clearInterval(entry.timer)
      activeWatches.delete(offerWatchId)
    }
  }

  const emit = (payload: BotOfferCompletedEvent) => {
    orca.panels.post('bot.offerCompleted', payload)
  }

  const timer = setInterval(async () => {
    if (finished || polling) {
      return
    }
    if (Date.now() - startedAt > OFFER_WATCH_TIMEOUT_MS) {
      stop()
      emit({
        offerWatchId,
        status: 'timeout',
        message: `等待确认创建「${proposedName}」已超时（10 分钟）。如果之后在卡片中确认创建，请重新写入 SOUL.md。`
      })
      return
    }

    polling = true
    try {
      const { bots } = await listOrcaBots(userDataPath)
      const matched = await findNewlyCreatedOfferedBot({
        userDataPath,
        bots,
        existingBotIds,
        proposedName,
        purpose
      })
      if (!matched) {
        return
      }

      stop()
      const { soulPath } = await writePersonaSoulToBot({
        userDataPath,
        bot: matched,
        persona,
        divisionLabel,
        soulOverride
      })

      let opened = false
      if (openAfterCreate) {
        if (matched.folderWorkspaceId && orca.host.has('workspace.open')) {
          try {
            await orca.host.call('workspace.open', { workspaceId: matched.folderWorkspaceId })
            opened = true
          } catch (err) {
            orca.log(
              `SOUL.md written but workspace.open failed: ${err instanceof Error ? err.message : String(err)}`
            )
          }
        } else {
          opened = await openOrcaBotChat({ userDataPath, botName: matched.name })
        }
      }

      orca.log(`Applied full persona SOUL.md to newly created bot "${matched.name}" (${matched.id})`)
      await notifyDesktop(
        orca,
        'Bot 人格已注入',
        `已为新创建的 Bot「${matched.name}」写入完整 SOUL.md（来源：${persona.name}）。`
      )

      emit({
        offerWatchId,
        status: 'completed',
        message: `已检测到新 Bot「${matched.name}」创建完成，完整人格已自动写入 ${soulPath}`,
        botId: matched.id,
        name: matched.name,
        botName: matched.name,
        agent: matched.agent,
        folderWorkspaceId: matched.folderWorkspaceId,
        soulPath,
        opened
      })
    } catch (error) {
      if (finished) {
        const message = error instanceof Error ? error.message : String(error)
        orca.log(`Offer completion watch error: ${message}`)
        emit({
          offerWatchId,
          status: 'error',
          message: `检测到新 Bot 但写入完整 SOUL.md 失败：${message}`
        })
      }
    } finally {
      polling = false
    }
  }, OFFER_POLL_INTERVAL_MS)

  activeWatches.set(offerWatchId, {
    timer,
    cancel: (reason) => {
      stop()
      if (reason === 'cancelled') {
        emit({
          offerWatchId,
          status: 'cancelled',
          message: `已取消等待「${proposedName}」的创建确认。`
        })
      }
    }
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const userDataPath = resolveOrcaUserDataPath()
  orca.log(`Bot Soul Studio activated. User data: ${userDataPath}`)

  const postStatus = (event: CatalogStatusEvent) => {
    orca.panels.post('catalog.status', event)
  }

  const resolveActiveSource = async (explicit?: unknown): Promise<CatalogSourceId> => {
    if (explicit === 'en' || explicit === 'zh') {
      await saveStoredString(orca, LAST_SOURCE_STORAGE_KEY, explicit)
      return explicit
    }
    const stored = await readStoredString(orca, LAST_SOURCE_STORAGE_KEY)
    return stored ? normalizeCatalogSource(stored) : DEFAULT_CATALOG_SOURCE
  }

  const loadFullSummary = async (
    source: CatalogSourceId,
    forceSync: boolean
  ): Promise<CatalogInitResponse> => {
    const settings = await readPluginSettings(orca)
    const cacheDir = resolveCatalogCacheDir(userDataPath, source)
    const sourceConfig = CATALOG_SOURCES[source]

    try {
      if (forceSync) {
        await syncCatalogRepo({
          source,
          cacheDir,
          onStatus: postStatus
        })
      } else {
        await ensureCatalogCloned({
          source,
          cacheDir,
          onStatus: postStatus
        })
      }

      postStatus({
        source,
        state: 'loading',
        message: `正在解析 ${sourceConfig.repoName} 的分组与人格列表...`,
        cacheDir
      })

      const catalog = await loadCatalog(cacheDir, source)
      const lastDivision = await readStoredString(orca, `${LAST_DIVISION_PREFIX}${source}`)

      postStatus({
        source,
        state: 'ready',
        message: `已加载 ${sourceConfig.label} 源共 ${catalog.meta.totalPersonas} 个人格`,
        cacheDir
      })

      return {
        source,
        divisions: catalog.divisions,
        personas: catalog.personas,
        meta: catalog.meta,
        defaultAgent: settings.defaultAgent,
        lastDivision
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      orca.log(`Catalog load (${source}) failed: ${message}`)
      postStatus({
        source,
        state: 'error',
        message,
        cacheDir
      })
      throw error
    }
  }

  orca.panels.handle<{ source?: CatalogSourceId }, CatalogInitResponse>(
    'catalog.init',
    async (input) => {
      const source = await resolveActiveSource(input?.source)
      return await loadFullSummary(source, false)
    }
  )

  orca.panels.handle<{ source?: CatalogSourceId }, CatalogInitResponse>(
    'catalog.sync',
    async (input) => {
      const source = await resolveActiveSource(input?.source)
      const result = await loadFullSummary(source, true)
      const label = CATALOG_SOURCES[source].label
      await notifyDesktop(
        orca,
        'Bot Soul Studio',
        `已更新 ${label} 人格库（${CATALOG_SOURCES[source].repoName}），共 ${result.meta.totalPersonas} 个人格。`
      )
      return result
    }
  )

  orca.panels.handle<{ id?: string; source?: CatalogSourceId }, ReturnType<typeof readPersonaDetail>>(
    'catalog.detail',
    async (input) => {
      if (!input || typeof input.id !== 'string' || !input.id.trim()) {
        throw new Error('缺少人格 ID。')
      }
      const source = normalizeCatalogSource(
        input.source ?? (await readStoredString(orca, LAST_SOURCE_STORAGE_KEY))
      )
      const cacheDir = resolveCatalogCacheDir(userDataPath, source)
      return await readPersonaDetail(cacheDir, input.id)
    }
  )

  orca.panels.handle<{ division?: string; source?: CatalogSourceId }, { ok: true }>(
    'catalog.selectDivision',
    async (input) => {
      if (input && typeof input.division === 'string') {
        const source = normalizeCatalogSource(
          input.source ?? (await readStoredString(orca, LAST_SOURCE_STORAGE_KEY))
        )
        await saveStoredString(orca, `${LAST_DIVISION_PREFIX}${source}`, input.division)
      }
      return { ok: true }
    }
  )

  orca.panels.handle<unknown, BotAgentChoicesResponse>('bot.agentChoices', async () => {
    const settings = await readPluginSettings(orca)
    const agents = await fetchAvailableBotAgents(userDataPath)
    return {
      agents,
      defaultAgent: settings.defaultAgent
    }
  })

  orca.panels.handle<unknown, HostBotsResponse>('bot.hostBots', async () => {
    return await listOrcaBots(userDataPath)
  })

  orca.panels.handle<CreateBotInput, CreateBotOfferResponse>('bot.create', async (input) => {
    if (!input || typeof input.personaId !== 'string' || !input.personaId.trim()) {
      throw new Error('缺少人格 ID，无法发送创建卡片。')
    }

    const source = normalizeCatalogSource(
      input.source ?? (await readStoredString(orca, LAST_SOURCE_STORAGE_KEY))
    )
    const cacheDir = resolveCatalogCacheDir(userDataPath, source)
    const settings = await readPluginSettings(orca)
    const persona = await readPersonaDetail(cacheDir, input.personaId)
    const catalog = await loadCatalog(cacheDir, source)
    const divisionInfo = catalog.divisions.find((d) => d.id === persona.division)

    const offer = await proposeOrcaBotOffer({
      userDataPath,
      persona,
      hostBotId: input.hostBotId,
      botName: input.name,
      agent: input.agent || settings.defaultAgent
    })

    if (!offer.offered) {
      throw new Error(offer.message || 'Orca 未接受此次 Bot 创建提案，请尝试更换 Bot 名称。')
    }

    let openedHostChat = false
    if (offer.hostBot.folderWorkspaceId && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: offer.hostBot.folderWorkspaceId })
        openedHostChat = true
      } catch (err) {
        orca.log(
          `Offer posted but workspace.open failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    } else {
      openedHostChat = await openOrcaBotChat({
        userDataPath,
        botName: offer.hostBot.name,
        chatId: offer.hostChatId
      })
    }

    const offerWatchId = randomUUID()
    startOfferCompletionWatch({
      orca,
      userDataPath,
      offerWatchId,
      existingBotIds: new Set(offer.existingBotIds),
      proposedName: offer.proposedName,
      purpose: offer.purpose,
      persona,
      divisionLabel: divisionInfo?.label ?? persona.division,
      soulOverride: input.soulOverride,
      openAfterCreate: input.openAfterCreate !== false
    })

    orca.log(
      `Posted create offer for "${offer.proposedName}" (${offer.agent}) from ${source}/${persona.id} in host bot "${offer.hostBot.name}"`
    )
    await notifyDesktop(
      orca,
      '已发送创建 Bot 卡片',
      `请在「${offer.hostBot.name}」的聊天中点击 Create bot 确认创建「${offer.proposedName}」，确认后将自动写入完整 SOUL.md。`
    )

    return {
      offerWatchId,
      offered: true,
      message: offer.message,
      proposedName: offer.proposedName,
      agent: offer.agent,
      hostBotId: offer.hostBot.id,
      hostBotName: offer.hostBot.name,
      hostWorkspaceId: offer.hostBot.folderWorkspaceId,
      hostChatId: offer.hostChatId,
      openedHostChat
    }
  })

  orca.panels.handle<{ offerWatchId?: string }, { ok: true }>('bot.cancelWatch', async (input) => {
    if (input?.offerWatchId) {
      activeWatches.get(input.offerWatchId)?.cancel('cancelled')
    }
    return { ok: true }
  })

  orca.panels.handle<
    { workspaceId?: string; botName?: string; chatId?: string },
    { opened: boolean }
  >('bot.open', async (input) => {
    if (input?.workspaceId && orca.host.has('workspace.open')) {
      await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
      return { opened: true }
    }
    if (input?.botName) {
      const opened = await openOrcaBotChat({
        userDataPath,
        botName: input.botName,
        chatId: input.chatId
      })
      return { opened }
    }
    throw new Error('缺少工作区或 Bot 信息。')
  })

  orca.commands.register('syncCatalog', async () => {
    const source = await resolveActiveSource()
    const result = await loadFullSummary(source, true)
    orca.panels.post('catalog.updated', result)
    return `Synced ${source} (${result.meta.totalPersonas} personas)`
  })
}

export async function deactivate(): Promise<void> {
  for (const watch of activeWatches.values()) {
    watch.cancel('shutdown')
  }
  activeWatches.clear()
}
