export type CatalogSourceId = 'en' | 'zh'

export interface CatalogSourceConfig {
  id: CatalogSourceId
  label: string
  displayName: string
  repoName: string
  repoUrl: string
  branch: string
  cacheFolder: string
}

export const CATALOG_SOURCES: Record<CatalogSourceId, CatalogSourceConfig> = {
  en: {
    id: 'en',
    label: 'EN',
    displayName: 'English (agency-agents)',
    repoName: 'msitarzewski/agency-agents',
    repoUrl: 'https://github.com/msitarzewski/agency-agents.git',
    branch: 'main',
    cacheFolder: 'agency-agents'
  },
  zh: {
    id: 'zh',
    label: 'ZH',
    displayName: '中文 (agency-agents-zh)',
    repoName: 'jnMetaCode/agency-agents-zh',
    repoUrl: 'https://github.com/jnMetaCode/agency-agents-zh.git',
    branch: 'main',
    cacheFolder: 'agency-agents-zh'
  }
}

export const DEFAULT_CATALOG_SOURCE: CatalogSourceId = 'en'

export function normalizeCatalogSource(value: unknown): CatalogSourceId {
  return value === 'zh' ? 'zh' : 'en'
}

export interface DivisionInfo {
  id: string
  label: string
  icon: string
  color: string
  count: number
}

export interface PersonaSummary {
  id: string
  slug: string
  division: string
  subGroup: string | null
  name: string
  description: string
  emoji: string | null
  color: string | null
  vibe: string | null
  relPath: string
}

export interface PersonaDetail extends PersonaSummary {
  body: string
  rawContent: string
}

export interface CatalogMeta {
  source: CatalogSourceId
  repoName: string
  cacheDir: string
  repoUrl: string
  branch: string
  commit: string | null
  updatedAt: string | null
  totalPersonas: number
}

export type CatalogStatusState =
  | 'idle'
  | 'cloning'
  | 'syncing'
  | 'loading'
  | 'ready'
  | 'error'

export interface CatalogStatusEvent {
  source: CatalogSourceId
  state: CatalogStatusState
  message: string
  cacheDir?: string
}

export interface CatalogInitResponse {
  source: CatalogSourceId
  divisions: DivisionInfo[]
  personas: PersonaSummary[]
  meta: CatalogMeta
  defaultAgent: string
  lastDivision: string | null
}

export interface BotAgentChoice {
  id: string
  label: string
  available?: boolean
}

export interface BotAgentChoicesResponse {
  agents: BotAgentChoice[]
  defaultAgent: string
}

export interface HostBotInfo {
  id: string
  name: string
  agent: string
  folder: string
  folderWorkspaceId: string
  chatSessionId: string | null
  hasChats?: boolean
  createdAt?: number
}

export interface HostBotsResponse {
  bots: HostBotInfo[]
  botsEnabled: boolean
}

export interface CreateBotInput {
  source?: CatalogSourceId
  personaId: string
  hostBotId: string
  name?: string
  agent?: string
  soulOverride?: string
  openAfterCreate?: boolean
}

export interface CreateBotOfferResponse {
  offerWatchId: string
  offered: boolean
  message: string
  proposedName: string
  agent: string
  hostBotId: string
  hostBotName: string
  hostWorkspaceId: string
  hostChatId?: string
  openedHostChat: boolean
}

export interface BotOfferCompletedEvent {
  offerWatchId: string
  status: 'completed' | 'timeout' | 'cancelled' | 'error'
  message: string
  botId?: string
  name?: string
  botName?: string
  agent?: string
  folderWorkspaceId?: string
  soulPath?: string
  opened?: boolean
}

export interface PluginSettings {
  defaultAgent: string
}

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  defaultAgent: 'claude'
}
