import { escapeHtml, renderMarkdown } from './markdown.js'

const ALL_DIVISION_ID = '__all__'
const CLONE_REQUEST_TIMEOUT_MS = 120_000

const SOURCE_LABELS = {
  en: { short: 'EN', repo: 'msitarzewski/agency-agents' },
  zh: { short: 'ZH', repo: 'jnMetaCode/agency-agents-zh' }
}

const state = {
  activeSource: 'en',
  divisions: [],
  personas: [],
  meta: null,
  activeDivision: ALL_DIVISION_ID,
  searchQuery: '',
  selectedPersonaId: null,
  selectedPersonaDetail: null,
  showRawMarkdown: false,
  loadingDetail: false,
  syncing: false,
  agents: [],
  hostBots: [],
  defaultAgent: 'claude',
  creatingBot: false,
  activeOfferWatchId: null
}

const el = {
  toggleSidebarBtn: document.getElementById('toggle-sidebar-btn'),
  totalBadge: document.getElementById('total-badge'),
  searchInput: document.getElementById('search-input'),
  syncSplit: document.getElementById('sync-split'),
  syncBtn: document.getElementById('sync-btn'),
  sourceMenuBtn: document.getElementById('source-menu-btn'),
  sourceLabel: document.getElementById('source-label'),
  sourceMenu: document.getElementById('source-menu'),
  statusScreen: document.getElementById('status-screen'),
  statusSpinner: document.getElementById('status-spinner'),
  statusTitle: document.getElementById('status-title'),
  statusMessage: document.getElementById('status-message'),
  statusCachePath: document.getElementById('status-cache-path'),
  statusActions: document.getElementById('status-actions'),
  retryBtn: document.getElementById('retry-btn'),
  workspace: document.getElementById('workspace'),
  sidebar: document.getElementById('sidebar'),
  divisionList: document.getElementById('division-list'),
  cacheFooter: document.getElementById('cache-footer'),
  bannerSlot: document.getElementById('banner-slot'),
  listView: document.getElementById('list-view'),
  activeDivisionDot: document.getElementById('active-division-dot'),
  activeDivisionTitle: document.getElementById('active-division-title'),
  activeDivisionCount: document.getElementById('active-division-count'),
  personaList: document.getElementById('persona-list'),
  detailView: document.getElementById('detail-view'),
  backBtn: document.getElementById('back-btn'),
  rawToggleBtn: document.getElementById('raw-toggle-btn'),
  createBotBtn: document.getElementById('create-bot-btn'),
  detailBody: document.getElementById('detail-body'),
  createModal: document.getElementById('create-modal'),
  modalCloseBtn: document.getElementById('modal-close-btn'),
  modalCancelBtn: document.getElementById('modal-cancel-btn'),
  modalSubmitBtn: document.getElementById('modal-submit-btn'),
  createBotForm: document.getElementById('create-bot-form'),
  hostBotSelect: document.getElementById('host-bot-select'),
  hostBotHint: document.getElementById('host-bot-hint'),
  refreshHostBotsBtn: document.getElementById('refresh-host-bots-btn'),
  botNameInput: document.getElementById('bot-name-input'),
  botAgentSelect: document.getElementById('bot-agent-select'),
  botOpenCheckbox: document.getElementById('bot-open-checkbox'),
  botSoulTextarea: document.getElementById('bot-soul-textarea'),
  copyCliBtn: document.getElementById('copy-cli-btn'),
  exportSoulBtn: document.getElementById('export-soul-btn'),
  modalFeedback: document.getElementById('modal-feedback'),
  modalError: document.getElementById('modal-error')
}

function getOrcaPluginApi() {
  if (!window.orca?.plugin?.request) {
    throw new Error('未检测到 Orca 插件环境（window.orca.plugin.request 不可用）。')
  }
  return window.orca.plugin
}

async function workerRequest(name, input, timeoutMs = 30_000) {
  const api = getOrcaPluginApi()
  return await api.request(name, input, { timeoutMs })
}

function setSourceMenuOpen(open) {
  el.sourceMenu.hidden = !open
  el.sourceMenuBtn.setAttribute('aria-expanded', String(open))
}

function renderSourceControl() {
  const info = SOURCE_LABELS[state.activeSource] || SOURCE_LABELS.en
  el.sourceLabel.textContent = info.short
  const items = el.sourceMenu.querySelectorAll('[data-source]')
  for (const item of items) {
    const active = item.dataset.source === state.activeSource
    item.classList.toggle('active', active)
    item.setAttribute('aria-checked', String(active))
  }
}

function showStatusScreen({ title, message, cacheDir, loading = true, showRetry = false }) {
  el.statusScreen.hidden = false
  el.workspace.hidden = true
  el.statusSpinner.hidden = !loading
  el.statusTitle.textContent = title
  el.statusMessage.textContent = message
  if (cacheDir) {
    el.statusCachePath.textContent = cacheDir
    el.statusCachePath.hidden = false
  } else {
    el.statusCachePath.hidden = true
  }
  el.statusActions.hidden = !showRetry
}

function showWorkspace() {
  el.statusScreen.hidden = true
  el.workspace.hidden = false
}

function showBanner({
  kind = 'success',
  message,
  openWorkspaceId = null,
  openBotName = null,
  openChatId = null,
  openLabel = '打开 Bot',
  cancelWatchId = null
}) {
  el.bannerSlot.className = `banner-slot banner-${kind}`
  el.bannerSlot.hidden = false
  el.bannerSlot.innerHTML = ''

  const text = document.createElement('div')
  text.className = 'banner-text'
  text.textContent = message

  const actions = document.createElement('div')
  actions.className = 'banner-actions'

  if (openWorkspaceId || openBotName) {
    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'btn btn-primary btn-sm'
    openBtn.textContent = openLabel
    openBtn.addEventListener('click', async () => {
      openBtn.disabled = true
      try {
        await workerRequest('bot.open', {
          ...(openWorkspaceId ? { workspaceId: openWorkspaceId } : {}),
          ...(openBotName ? { botName: openBotName } : {}),
          ...(openChatId ? { chatId: openChatId } : {})
        })
      } catch (error) {
        showBanner({
          kind: 'error',
          message: `打开 Bot 失败：${error instanceof Error ? error.message : String(error)}`
        })
      } finally {
        openBtn.disabled = false
      }
    })
    actions.appendChild(openBtn)
  }

  if (cancelWatchId) {
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'btn btn-secondary btn-sm'
    cancelBtn.textContent = '取消等待'
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.disabled = true
      await workerRequest('bot.cancelWatch', { offerWatchId: cancelWatchId }).catch(() => undefined)
    })
    actions.appendChild(cancelBtn)
  }

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'icon-btn'
  closeBtn.setAttribute('aria-label', '关闭提示')
  closeBtn.textContent = '✕'
  closeBtn.addEventListener('click', () => {
    el.bannerSlot.hidden = true
  })
  actions.appendChild(closeBtn)

  el.bannerSlot.append(text, actions)
}

function getDivisionById(id) {
  return state.divisions.find((d) => d.id === id) ?? null
}

function getFilteredPersonas() {
  const query = state.searchQuery.trim().toLowerCase()
  return state.personas.filter((persona) => {
    if (state.activeDivision !== ALL_DIVISION_ID && persona.division !== state.activeDivision) {
      return false
    }
    if (!query) {
      return true
    }
    return (
      persona.name.toLowerCase().includes(query) ||
      persona.description.toLowerCase().includes(query) ||
      (persona.vibe && persona.vibe.toLowerCase().includes(query)) ||
      (persona.subGroup && persona.subGroup.toLowerCase().includes(query)) ||
      persona.division.toLowerCase().includes(query)
    )
  })
}

function renderSidebar() {
  el.divisionList.innerHTML = ''

  const appendItem = ({ id, label, color, count }) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `division-item${state.activeDivision === id ? ' active' : ''}`
    btn.dataset.divisionId = id
    btn.innerHTML = `
      <span class="division-item-main">
        <span class="division-dot" style="background:${escapeHtml(color)}"></span>
        <span class="division-label">${escapeHtml(label)}</span>
      </span>
      <span class="division-count">${count}</span>
    `
    btn.addEventListener('click', () => {
      selectDivision(id)
    })
    el.divisionList.appendChild(btn)
  }

  appendItem({
    id: ALL_DIVISION_ID,
    label: '全部人格',
    color: 'var(--primary)',
    count: state.personas.length
  })

  const divider = document.createElement('div')
  divider.className = 'division-divider'
  el.divisionList.appendChild(divider)

  for (const division of state.divisions) {
    appendItem({
      id: division.id,
      label: division.label,
      color: division.color || '#6366F1',
      count: division.count
    })
  }

  if (state.meta) {
    const srcLabel = SOURCE_LABELS[state.meta.source]?.short || 'EN'
    const commitPart = state.meta.commit ? `@${state.meta.commit}` : 'cached'
    el.cacheFooter.textContent = `${srcLabel} · ${state.meta.branch}${commitPart}`
    el.cacheFooter.title = `来源: ${state.meta.repoName}\n缓存路径: ${state.meta.cacheDir}`
    el.totalBadge.textContent = String(state.meta.totalPersonas)
    el.totalBadge.hidden = false
  }
}

function renderPersonaList() {
  const activeDiv =
    state.activeDivision === ALL_DIVISION_ID ? null : getDivisionById(state.activeDivision)
  const filtered = getFilteredPersonas()

  el.activeDivisionTitle.textContent = activeDiv ? activeDiv.label : '全部人格'
  el.activeDivisionDot.style.background = activeDiv ? activeDiv.color : 'var(--primary)'
  el.activeDivisionCount.textContent = `(${filtered.length})`

  el.personaList.innerHTML = ''

  if (filtered.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = state.searchQuery
      ? `未找到匹配「${state.searchQuery}」的人格。`
      : '当前分组下暂无可用人格。'
    el.personaList.appendChild(empty)
    return
  }

  const fragment = document.createDocumentFragment()
  for (const persona of filtered) {
    const divInfo = getDivisionById(persona.division)
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'persona-card'

    const tags = []
    if (state.activeDivision === ALL_DIVISION_ID && divInfo) {
      tags.push(`<span class="tag">${escapeHtml(divInfo.label)}</span>`)
    }
    if (persona.subGroup) {
      tags.push(`<span class="tag">${escapeHtml(persona.subGroup)}</span>`)
    }

    card.innerHTML = `
      <div class="persona-card-top">
        <span class="persona-emoji">${escapeHtml(persona.emoji || '🤖')}</span>
        <div class="persona-title-wrap">
          <div class="persona-name">${escapeHtml(persona.name)}</div>
          ${tags.length > 0 ? `<div class="persona-tags">${tags.join('')}</div>` : ''}
        </div>
      </div>
      ${persona.vibe ? `<div class="persona-vibe">“${escapeHtml(persona.vibe)}”</div>` : ''}
      <div class="persona-desc">${escapeHtml(persona.description || '点击查看详细系统提示词')}</div>
    `
    card.addEventListener('click', () => {
      openPersonaDetail(persona.id)
    })
    fragment.appendChild(card)
  }

  el.personaList.appendChild(fragment)
}

function renderDetailView() {
  el.listView.hidden = true
  el.detailView.hidden = false

  if (state.loadingDetail || !state.selectedPersonaDetail) {
    el.createBotBtn.disabled = true
    el.rawToggleBtn.disabled = true
    el.detailBody.innerHTML = '<div class="empty-state">正在加载人格详细提示词...</div>'
    return
  }

  const persona = state.selectedPersonaDetail
  const divInfo = getDivisionById(persona.division)
  el.createBotBtn.disabled = false
  el.rawToggleBtn.disabled = false
  el.rawToggleBtn.textContent = state.showRawMarkdown ? '切换预览' : '查看源码'

  const metaTags = [
    `<span class="tag">${escapeHtml(SOURCE_LABELS[state.activeSource]?.short || 'EN')}</span>`,
    `<span class="tag">${escapeHtml(divInfo?.label || persona.division)}</span>`
  ]
  if (persona.subGroup) {
    metaTags.push(`<span class="tag">${escapeHtml(persona.subGroup)}</span>`)
  }
  metaTags.push(`<span class="tag">${escapeHtml(persona.relPath)}</span>`)

  const bodyBlock = state.showRawMarkdown
    ? `<pre class="raw-markdown">${escapeHtml(persona.body || persona.rawContent)}</pre>`
    : `<div class="markdown-content">${renderMarkdown(persona.body)}</div>`

  el.detailBody.innerHTML = `
    <div class="detail-hero">
      <div class="detail-hero-head">
        <span class="detail-emoji">${escapeHtml(persona.emoji || '🤖')}</span>
        <h1 class="detail-title">${escapeHtml(persona.name)}</h1>
      </div>
      <div class="detail-meta">${metaTags.join('')}</div>
      ${persona.description ? `<p class="detail-desc">${escapeHtml(persona.description)}</p>` : ''}
      ${persona.vibe ? `<div class="detail-vibe">${escapeHtml(persona.vibe)}</div>` : ''}
    </div>
    ${bodyBlock}
  `
}

function showListView() {
  state.selectedPersonaId = null
  state.selectedPersonaDetail = null
  state.showRawMarkdown = false
  el.detailView.hidden = true
  el.listView.hidden = false
  renderPersonaList()
}

function selectDivision(divisionId) {
  state.activeDivision = divisionId
  renderSidebar()
  showListView()
  workerRequest('catalog.selectDivision', {
    division: divisionId,
    source: state.activeSource
  }).catch(() => undefined)
}

async function openPersonaDetail(personaId) {
  const sourceAtRequest = state.activeSource
  state.selectedPersonaId = personaId
  state.selectedPersonaDetail = null
  state.showRawMarkdown = false
  state.loadingDetail = true
  renderDetailView()

  try {
    const detail = await workerRequest('catalog.detail', {
      id: personaId,
      source: sourceAtRequest
    })
    if (state.selectedPersonaId !== personaId || state.activeSource !== sourceAtRequest) {
      return
    }
    state.selectedPersonaDetail = detail
    state.loadingDetail = false
    renderDetailView()
  } catch (error) {
    state.loadingDetail = false
    el.detailBody.innerHTML = `<div class="inline-error">加载人格详情失败：${escapeHtml(
      error instanceof Error ? error.message : String(error)
    )}</div>`
  }
}

function showModalFeedback(message) {
  el.modalFeedback.textContent = message
  el.modalFeedback.hidden = !message
}

function quotePosixArg(value) {
  if (/^[A-Za-z0-9._/:=-]+$/u.test(value)) {
    return value
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function buildCreateOfferCliCommandFromForm() {
  const persona = state.selectedPersonaDetail
  if (!persona) {
    return ''
  }
  const name = (el.botNameInput.value.trim() || persona.name).slice(0, 64)
  const rawPurpose = (persona.description || persona.vibe || persona.name)
    .replace(/\s+/g, ' ')
    .trim()
  const purpose =
    rawPurpose.length <= 200 ? rawPurpose : `${rawPurpose.slice(0, 199).trimEnd()}…`
  const agent = (el.botAgentSelect.value || state.defaultAgent || '').trim()
  const rawDoes = (persona.vibe || '').replace(/\s+/g, ' ').trim()
  const does =
    rawDoes.length === 0
      ? ''
      : rawDoes.length <= 500
        ? rawDoes
        : `${rawDoes.slice(0, 499).trimEnd()}…`

  const parts = [
    'orca',
    'bot',
    'create',
    '--offer',
    '--name',
    quotePosixArg(name),
    '--purpose',
    quotePosixArg(purpose)
  ]
  if (agent) {
    parts.push('--agent', quotePosixArg(agent))
  }
  if (does) {
    parts.push('--does', quotePosixArg(does))
  }
  return parts.join(' ')
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback below
    }
  }
  const temp = document.createElement('textarea')
  temp.value = text
  temp.setAttribute('readonly', '')
  temp.style.position = 'fixed'
  temp.style.opacity = '0'
  document.body.appendChild(temp)
  temp.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } finally {
    temp.remove()
  }
  return copied
}

async function exportSoulMarkdownFile(content) {
  if (window.orca?.files?.saveAs) {
    return await window.orca.files.saveAs({
      suggestedName: 'SOUL.md',
      mimeType: 'text/markdown',
      data: content
    })
  }
  if (window.orca?.host?.call) {
    return await window.orca.host.call('files.saveAs', {
      suggestedName: 'SOUL.md',
      mimeType: 'text/markdown',
      data: content
    })
  }
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'SOUL.md'
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  return { status: 'saved' }
}

function buildDefaultSoulPreview(botName, persona) {
  const divInfo = getDivisionById(persona.division)
  const summary = (persona.description || persona.vibe || `Persona based on ${persona.name}`).trim()
  const metaParts = [`Source: \`${persona.id}\``]
  if (divInfo?.label) {
    metaParts.push(`Division: ${divInfo.label}`)
  }
  if (persona.vibe) {
    metaParts.push(`Vibe: ${persona.vibe}`)
  }
  return `# ${botName}\n\n${summary}\n\n> ${metaParts.join(' · ')}\n\n---\n\n${(persona.body || '').trim()}\n`
}

async function ensureAgentChoicesLoaded() {
  if (state.agents.length > 0) {
    return
  }
  try {
    const res = await workerRequest('bot.agentChoices', {}, 10_000)
    if (Array.isArray(res?.agents) && res.agents.length > 0) {
      state.agents = res.agents
    }
    if (typeof res?.defaultAgent === 'string' && res.defaultAgent) {
      state.defaultAgent = res.defaultAgent
    }
  } catch {
    state.agents = [
      { id: 'claude', label: 'Claude Code' },
      { id: 'codex', label: 'Codex' },
      { id: 'gemini', label: 'Gemini' },
      { id: 'antigravity', label: 'Antigravity' }
    ]
  }
}

async function refreshHostBots() {
  el.refreshHostBotsBtn.disabled = true
  el.hostBotSelect.innerHTML = '<option value="">正在读取已有 Bot...</option>'
  el.hostBotHint.hidden = true

  try {
    const res = await workerRequest('bot.hostBots', {}, 10_000)
    state.hostBots = Array.isArray(res?.bots) ? res.bots : []
    populateHostBotSelect(res?.botsEnabled !== false)
  } catch (error) {
    state.hostBots = []
    el.hostBotSelect.innerHTML = '<option value="">读取失败</option>'
    el.hostBotHint.textContent = `无法读取已有 Bot：${error instanceof Error ? error.message : String(error)}`
    el.hostBotHint.hidden = false
    el.modalSubmitBtn.disabled = true
  } finally {
    el.refreshHostBotsBtn.disabled = false
  }
}

function populateHostBotSelect(botsEnabled = true) {
  el.hostBotSelect.innerHTML = ''
  if (!botsEnabled) {
    el.hostBotSelect.innerHTML = '<option value="">Orca Bots 功能未开启</option>'
    el.hostBotHint.textContent = '请先在 Orca 设置中启用 Bots 功能。'
    el.hostBotHint.hidden = false
    el.modalSubmitBtn.disabled = true
    return
  }

  if (state.hostBots.length === 0) {
    el.hostBotSelect.innerHTML = '<option value="">暂无已有 Bot</option>'
    el.hostBotHint.textContent =
      '发送官方创建卡片需要至少 1 个已有 Bot。请先在 Orca 左侧栏新建任意一个 Bot 并打开其聊天，然后点「刷新列表」。'
    el.hostBotHint.hidden = false
    el.modalSubmitBtn.disabled = true
    return
  }

  const sorted = [...state.hostBots].sort((a, b) => {
    const aReady = a.chatSessionId || a.hasChats ? 1 : 0
    const bReady = b.chatSessionId || b.hasChats ? 1 : 0
    return bReady - aReady
  })

  for (const bot of sorted) {
    const ready = Boolean(bot.chatSessionId || bot.hasChats)
    const option = document.createElement('option')
    option.value = bot.id
    option.textContent = ready
      ? `${bot.name} (${bot.agent})`
      : `${bot.name} (${bot.agent} · 需先打开一次聊天)`
    el.hostBotSelect.appendChild(option)
  }

  const firstReady = sorted.find((b) => b.chatSessionId || b.hasChats)
  if (!firstReady) {
    el.hostBotHint.textContent =
      '提示：请先在 Orca 中点击打开所选 Bot 的聊天窗口一次，确保聊天会话已激活。'
    el.hostBotHint.hidden = false
  } else {
    el.hostBotHint.hidden = true
  }
  el.modalSubmitBtn.disabled = false
}

function populateAgentSelect() {
  el.botAgentSelect.innerHTML = ''
  for (const agent of state.agents) {
    const option = document.createElement('option')
    option.value = agent.id
    option.textContent = agent.label || agent.id
    if (agent.id === state.defaultAgent) {
      option.selected = true
    }
    el.botAgentSelect.appendChild(option)
  }
}

async function openCreateBotModal() {
  const persona = state.selectedPersonaDetail
  if (!persona) return

  el.botNameInput.value = persona.name.slice(0, 64)
  el.botSoulTextarea.value = buildDefaultSoulPreview(el.botNameInput.value, persona)
  el.botSoulTextarea.dataset.edited = 'false'
  showModalFeedback('')
  el.modalError.hidden = true
  el.modalError.textContent = ''
  el.createModal.hidden = false

  await Promise.all([ensureAgentChoicesLoaded(), refreshHostBots()])
  populateAgentSelect()

  el.botNameInput.focus()
  el.botNameInput.select()
}

function closeCreateBotModal() {
  if (state.creatingBot) return
  el.createModal.hidden = true
}

function applyCatalogResponse(res, { resetDetail = false } = {}) {
  const sourceChanged = res.source && res.source !== state.activeSource
  if (res.source === 'en' || res.source === 'zh') {
    state.activeSource = res.source
  }
  renderSourceControl()

  state.divisions = Array.isArray(res.divisions) ? res.divisions : []
  state.personas = Array.isArray(res.personas) ? res.personas : []
  state.meta = res.meta || null
  if (typeof res.defaultAgent === 'string' && res.defaultAgent) {
    state.defaultAgent = res.defaultAgent
  }

  const validDivisionIds = new Set([ALL_DIVISION_ID, ...state.divisions.map((d) => d.id)])
  if (res.lastDivision && validDivisionIds.has(res.lastDivision)) {
    state.activeDivision = res.lastDivision
  } else if (sourceChanged || !validDivisionIds.has(state.activeDivision)) {
    state.activeDivision = state.divisions[0]?.id ?? ALL_DIVISION_ID
  }

  showWorkspace()
  renderSidebar()
  if (resetDetail || sourceChanged || !state.selectedPersonaId) {
    showListView()
  } else {
    openPersonaDetail(state.selectedPersonaId)
  }
}

async function loadCatalogSource({ source, forceSync = false, switching = false } = {}) {
  if (state.syncing) return
  const targetSource = source ?? state.activeSource
  const sourceInfo = SOURCE_LABELS[targetSource] || SOURCE_LABELS.en

  state.syncing = true
  el.syncBtn.disabled = true
  el.sourceMenuBtn.disabled = true
  el.syncBtn.textContent = forceSync ? '同步中...' : '加载中...'

  if (!state.meta || switching) {
    showStatusScreen({
      title: forceSync
        ? `正在同步 ${sourceInfo.short} 人格库...`
        : `正在加载 ${sourceInfo.short} 人格库...`,
      message: `首次使用 ${sourceInfo.short} 源将在 Orca 缓存路径浅克隆 ${sourceInfo.repo}，请稍候...`,
      loading: true,
      showRetry: false
    })
  }

  try {
    const method = forceSync ? 'catalog.sync' : 'catalog.init'
    const payload = source ? { source } : {}
    const res = await workerRequest(method, payload, CLONE_REQUEST_TIMEOUT_MS)
    applyCatalogResponse(res, { resetDetail: switching })
    if (forceSync) {
      showBanner({
        kind: 'success',
        message: `${sourceInfo.short} 人格库（${sourceInfo.repo}）已同步完成，共 ${res.meta?.totalPersonas ?? state.personas.length} 个人格。`
      })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!state.meta || switching) {
      showStatusScreen({
        title: `无法加载 ${sourceInfo.short} 人格库`,
        message,
        loading: false,
        showRetry: true
      })
    } else {
      showBanner({
        kind: 'error',
        message: `同步失败：${message}`
      })
    }
  } finally {
    state.syncing = false
    el.syncBtn.disabled = false
    el.sourceMenuBtn.disabled = false
    el.syncBtn.textContent = '更新'
  }
}

// Event bindings
el.toggleSidebarBtn.addEventListener('click', () => {
  el.sidebar.classList.toggle('collapsed')
})

el.searchInput.addEventListener('input', (event) => {
  state.searchQuery = event.target.value
  if (state.selectedPersonaId) {
    showListView()
  } else {
    renderPersonaList()
  }
})

el.syncBtn.addEventListener('click', () => {
  setSourceMenuOpen(false)
  loadCatalogSource({ source: state.activeSource, forceSync: true })
})

el.sourceMenuBtn.addEventListener('click', (event) => {
  event.stopPropagation()
  setSourceMenuOpen(el.sourceMenu.hidden)
})

el.sourceMenu.addEventListener('click', (event) => {
  const item = event.target.closest('[data-source]')
  if (!item) return
  const nextSource = item.dataset.source
  setSourceMenuOpen(false)
  if (nextSource !== 'en' && nextSource !== 'zh') return
  if (nextSource === state.activeSource && state.meta) {
    return
  }
  state.activeSource = nextSource
  renderSourceControl()
  loadCatalogSource({ source: nextSource, forceSync: false, switching: true })
})

document.addEventListener('click', (event) => {
  if (!el.sourceMenu.hidden && !el.syncSplit.contains(event.target)) {
    setSourceMenuOpen(false)
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.sourceMenu.hidden) {
    setSourceMenuOpen(false)
  }
})

el.retryBtn.addEventListener('click', () => {
  loadCatalogSource({ source: state.activeSource, forceSync: false, switching: true })
})

el.backBtn.addEventListener('click', () => {
  showListView()
})

el.rawToggleBtn.addEventListener('click', () => {
  state.showRawMarkdown = !state.showRawMarkdown
  renderDetailView()
})

el.createBotBtn.addEventListener('click', () => {
  openCreateBotModal()
})

el.refreshHostBotsBtn.addEventListener('click', () => {
  refreshHostBots()
})

el.modalCloseBtn.addEventListener('click', closeCreateBotModal)
el.modalCancelBtn.addEventListener('click', closeCreateBotModal)
el.createModal.addEventListener('click', (event) => {
  if (event.target === el.createModal) {
    closeCreateBotModal()
  }
})

el.botSoulTextarea.addEventListener('input', () => {
  el.botSoulTextarea.dataset.edited = 'true'
})

el.botNameInput.addEventListener('input', () => {
  if (el.botSoulTextarea.dataset.edited !== 'true' && state.selectedPersonaDetail) {
    el.botSoulTextarea.value = buildDefaultSoulPreview(
      el.botNameInput.value.trim() || state.selectedPersonaDetail.name,
      state.selectedPersonaDetail
    )
  }
})

el.copyCliBtn.addEventListener('click', async () => {
  const command = buildCreateOfferCliCommandFromForm()
  if (!command) return
  el.modalError.hidden = true
  const copied = await copyTextToClipboard(command)
  if (copied) {
    showModalFeedback('已复制 orca bot create --offer 命令，可在已有 Bot 的聊天终端中运行。')
  } else {
    el.modalError.textContent = '复制失败，请检查剪贴板权限。'
    el.modalError.hidden = false
  }
})

el.exportSoulBtn.addEventListener('click', async () => {
  const content = el.botSoulTextarea.value
  if (!content.trim()) return
  el.modalError.hidden = true
  try {
    const result = await exportSoulMarkdownFile(content)
    if (result?.status === 'cancelled') {
      showModalFeedback('已取消导出 SOUL.md。')
    } else {
      showModalFeedback('已导出 SOUL.md 模板文件。')
    }
  } catch (error) {
    el.modalError.textContent = `导出失败：${error instanceof Error ? error.message : String(error)}`
    el.modalError.hidden = false
  }
})

el.createBotForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (state.creatingBot || !state.selectedPersonaDetail) return

  const hostBotId = el.hostBotSelect.value
  if (!hostBotId) {
    el.modalError.textContent = '请先选择一个已有 Bot 来接收创建确认卡片。'
    el.modalError.hidden = false
    return
  }

  const botName = el.botNameInput.value.trim()
  if (!botName) {
    el.modalError.textContent = '请输入新 Bot 名称。'
    el.modalError.hidden = false
    return
  }

  state.creatingBot = true
  el.modalSubmitBtn.disabled = true
  el.modalSubmitBtn.textContent = '发送中...'
  showModalFeedback('')
  el.modalError.hidden = true

  try {
    const payload = {
      source: state.activeSource,
      personaId: state.selectedPersonaDetail.id,
      hostBotId,
      name: botName,
      agent: el.botAgentSelect.value || state.defaultAgent,
      openAfterCreate: el.botOpenCheckbox.checked,
      ...(el.botSoulTextarea.dataset.edited === 'true'
        ? { soulOverride: el.botSoulTextarea.value }
        : {})
    }
    const offer = await workerRequest('bot.create', payload, 30_000)
    state.creatingBot = false
    state.activeOfferWatchId = offer.offerWatchId
    el.createModal.hidden = true

    showBanner({
      kind: 'pending',
      message: `已向「${offer.hostBotName}」发送「${offer.proposedName}」的创建卡片！请在聊天中点击 Create bot 确认，插件正在等待并将在确认后自动写入完整 SOUL.md...`,
      openWorkspaceId: offer.hostWorkspaceId || null,
      openBotName: offer.hostBotName || null,
      openChatId: offer.hostChatId || null,
      openLabel: '查看卡片聊天',
      cancelWatchId: offer.offerWatchId
    })
  } catch (error) {
    el.modalError.textContent = error instanceof Error ? error.message : String(error)
    el.modalError.hidden = false
  } finally {
    state.creatingBot = false
    el.modalSubmitBtn.disabled = state.hostBots.length === 0
    el.modalSubmitBtn.textContent = '发送创建卡片'
  }
})

// Listen for worker push events & Orca theme updates
if (window.orca?.plugin?.on) {
  window.orca.plugin.on('catalog.status', (status) => {
    if (!status) return
    if (el.workspace.hidden) {
      if (status.state === 'cloning' || status.state === 'syncing' || status.state === 'loading') {
        const srcShort = SOURCE_LABELS[status.source]?.short || 'EN'
        showStatusScreen({
          title:
            status.state === 'cloning'
              ? `正在浅克隆 ${srcShort} 人格库...`
              : `正在加载 ${srcShort} 人格库...`,
          message: status.message || '请稍候...',
          cacheDir: status.cacheDir,
          loading: true,
          showRetry: false
        })
      } else if (status.state === 'error') {
        showStatusScreen({
          title: '加载失败',
          message: status.message || '未知错误',
          cacheDir: status.cacheDir,
          loading: false,
          showRetry: true
        })
      }
    }
  })

  window.orca.plugin.on('catalog.updated', (res) => {
    if (res) {
      applyCatalogResponse(res)
    }
  })

  window.orca.plugin.on('bot.offerCompleted', (event) => {
    if (!event) return
    if (event.offerWatchId === state.activeOfferWatchId) {
      state.activeOfferWatchId = null
    }
    if (event.status === 'completed') {
      showBanner({
        kind: 'success',
        message: event.message,
        openWorkspaceId: event.opened ? null : event.folderWorkspaceId || null,
        openBotName: event.opened ? null : event.botName || event.name || null,
        openLabel: '打开新 Bot'
      })
    } else if (event.status === 'cancelled') {
      showBanner({
        kind: 'pending',
        message: event.message
      })
    } else {
      showBanner({
        kind: 'error',
        message: event.message
      })
    }
  })
}

if (window.orca?.on) {
  window.orca.on('theme', ({ colorScheme }) => {
    document.documentElement.dataset.colorScheme = colorScheme || 'dark'
  })
}

// Kick off initial load (defaults to EN when no saved preference exists)
renderSourceControl()
loadCatalogSource({ forceSync: false })
