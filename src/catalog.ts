import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  CATALOG_SOURCES,
  DEFAULT_CATALOG_SOURCE,
  type CatalogMeta,
  type CatalogSourceId,
  type CatalogStatusEvent,
  type DivisionInfo,
  type PersonaDetail,
  type PersonaSummary
} from './protocol.ts'

const execFileAsync = promisify(execFile)

const NON_DIVISION_DIRS = new Set([
  'integrations',
  'strategy',
  'examples',
  'scripts',
  'docs',
  'assets',
  'evals',
  'node_modules'
])

const IGNORED_FILENAMES = new Set([
  'readme.md',
  'contributing.md',
  'license.md',
  'security.md',
  'changelog.md',
  'agents.md',
  'claude.md'
])

interface DivisionPreset {
  enLabel: string
  zhLabel: string
  icon: string
  color: string
}

const DIVISION_PRESETS: Record<string, DivisionPreset> = {
  academic: { enLabel: 'Academic', zhLabel: '学术研究', icon: 'GraduationCap', color: '#8B5CF6' },
  company: { enLabel: 'Company Leadership', zhLabel: '企业高管', icon: 'Building2', color: '#4F46E5' },
  design: { enLabel: 'Design', zhLabel: '设计创意', icon: 'PenTool', color: '#EC4899' },
  engineering: { enLabel: 'Engineering', zhLabel: '工程开发', icon: 'Code', color: '#3B82F6' },
  finance: { enLabel: 'Finance', zhLabel: '金融财经', icon: 'DollarSign', color: '#22C55E' },
  'game-development': { enLabel: 'Game Development', zhLabel: '游戏开发', icon: 'Gamepad2', color: '#A855F7' },
  gis: { enLabel: 'GIS', zhLabel: '地理信息 (GIS)', icon: 'Map', color: '#14B8A6' },
  healthcare: { enLabel: 'Healthcare', zhLabel: '医疗健康', icon: 'Stethoscope', color: '#0D9488' },
  hr: { enLabel: 'Human Resources', zhLabel: '人力资源', icon: 'Users', color: '#F43F5E' },
  legal: { enLabel: 'Legal & Compliance', zhLabel: '法务合规', icon: 'Scale', color: '#64748B' },
  marketing: { enLabel: 'Marketing', zhLabel: '市场营销', icon: 'Megaphone', color: '#F97316' },
  'paid-media': { enLabel: 'Paid Media', zhLabel: '付费投放', icon: 'Target', color: '#EAB308' },
  product: { enLabel: 'Product', zhLabel: '产品管理', icon: 'Box', color: '#D946EF' },
  'project-management': { enLabel: 'Project Management', zhLabel: '项目管理', icon: 'ClipboardList', color: '#0EA5E9' },
  research: { enLabel: 'Research', zhLabel: '行业调研', icon: 'Search', color: '#7C3AED' },
  sales: { enLabel: 'Sales', zhLabel: '销售增长', icon: 'TrendingUp', color: '#10B981' },
  security: { enLabel: 'Security', zhLabel: '安全防护', icon: 'ShieldCheck', color: '#EF4444' },
  'spatial-computing': { enLabel: 'Spatial Computing', zhLabel: '空间计算', icon: 'Boxes', color: '#06B6D4' },
  specialized: { enLabel: 'Specialized', zhLabel: '垂直专家', icon: 'Sparkles', color: '#6366F1' },
  'supply-chain': { enLabel: 'Supply Chain', zhLabel: '供应链', icon: 'Truck', color: '#D97706' },
  support: { enLabel: 'Support', zhLabel: '客户支持', icon: 'LifeBuoy', color: '#84CC16' },
  testing: { enLabel: 'Testing', zhLabel: '测试质量', icon: 'FlaskConical', color: '#F59E0B' }
}

interface DivisionsFile {
  divisions?: Record<
    string,
    {
      label?: string
      icon?: string
      color?: string
    }
  >
}

interface ParsedFrontmatter {
  name: string
  description: string
  emoji: string | null
  color: string | null
  vibe: string | null
}

export interface ParsedAgentDocument {
  frontmatter: ParsedFrontmatter
  body: string
  rawContent: string
}

export interface LoadedCatalog {
  divisions: DivisionInfo[]
  personas: PersonaSummary[]
  meta: CatalogMeta
}

export interface CatalogSyncOptions {
  source: CatalogSourceId
  cacheDir: string
  repoUrl?: string
  branch?: string
  onStatus?: (event: CatalogStatusEvent) => void
}

const inflightOperations = new Map<string, Promise<void>>()

/** Resolve Orca's userData directory matching Orca CLI/runtime conventions. */
export function resolveOrcaUserDataPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir()
): string {
  const override = env.ORCA_USER_DATA_PATH?.trim()
  if (override) {
    return override
  }
  if (platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'orca')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(homeDir, 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homeDir, '.config')
  return join(xdgConfig, 'orca')
}

/** Cache path inside Orca's userData folder for a given source (`en` -> agency-agents, `zh` -> agency-agents-zh). */
export function resolveCatalogCacheDir(
  userDataPath: string = resolveOrcaUserDataPath(),
  source: CatalogSourceId = DEFAULT_CATALOG_SOURCE
): string {
  const config = CATALOG_SOURCES[source]
  return join(userDataPath, 'plugins-data', 'bot-soul-studio', config.cacheFolder)
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function isCatalogCloned(cacheDir: string): Promise<boolean> {
  if (!(await pathExists(cacheDir))) {
    return false
  }
  const hasGit = await pathExists(join(cacheDir, '.git'))
  const hasDivisions = await pathExists(join(cacheDir, 'divisions.json'))
  const hasEngineering = await pathExists(join(cacheDir, 'engineering'))
  return hasGit || hasDivisions || hasEngineering
}

async function runGit(args: string[], timeoutMs = 120_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0'
      }
    })
    return stdout.trim()
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean }
    if (err.code === 'ENOENT') {
      throw new Error('未检测到 git 命令，请先安装 Git 并确保其在 PATH 中可用。')
    }
    if (err.killed) {
      throw new Error(`git 执行超时（${Math.round(timeoutMs / 1000)}s），请检查网络连接后重试。`)
    }
    const detail = (err.stderr || err.stdout || err.message || '未知错误').trim()
    throw new Error(`git 执行失败: ${detail}`)
  }
}

function resolveSourceRepo(options: CatalogSyncOptions): { repoUrl: string; branch: string; repoName: string } {
  const config = CATALOG_SOURCES[options.source]
  return {
    repoUrl: (options.repoUrl ?? config.repoUrl).trim(),
    branch: (options.branch ?? config.branch).trim() || 'main',
    repoName: config.repoName
  }
}

async function performShallowClone(options: CatalogSyncOptions): Promise<void> {
  const { repoUrl, branch, repoName } = resolveSourceRepo(options)
  const cacheDir = resolve(options.cacheDir)
  const parentDir = dirname(cacheDir)

  await mkdir(parentDir, { recursive: true })
  const tempDir = join(parentDir, `${CATALOG_SOURCES[options.source].cacheFolder}.tmp-${process.pid}-${Date.now()}`)

  options.onStatus?.({
    source: options.source,
    state: 'cloning',
    message: `首次使用 ${CATALOG_SOURCES[options.source].label} 源，正在浅克隆 ${repoName} (${branch}) 到 Orca 缓存目录...`,
    cacheDir
  })

  try {
    await runGit([
      'clone',
      '--depth',
      '1',
      '--single-branch',
      '--branch',
      branch,
      '--',
      repoUrl,
      tempDir
    ])
    if (await pathExists(cacheDir)) {
      await rm(cacheDir, { recursive: true, force: true })
    }
    await rename(tempDir, cacheDir)
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function performShallowUpdate(options: CatalogSyncOptions): Promise<void> {
  const { repoUrl, branch, repoName } = resolveSourceRepo(options)
  const cacheDir = resolve(options.cacheDir)

  if (!(await pathExists(join(cacheDir, '.git')))) {
    await performShallowClone(options)
    return
  }

  options.onStatus?.({
    source: options.source,
    state: 'syncing',
    message: `正在同步 ${repoName} (${branch}) 最新提示词...`,
    cacheDir
  })

  const currentRemote = await runGit(['-C', cacheDir, 'remote', 'get-url', 'origin']).catch(() => '')
  if (currentRemote && currentRemote !== repoUrl) {
    await runGit(['-C', cacheDir, 'remote', 'set-url', 'origin', '--', repoUrl])
  }

  await runGit(['-C', cacheDir, 'fetch', '--depth', '1', 'origin', branch])
  await runGit(['-C', cacheDir, 'reset', '--hard', 'FETCH_HEAD'])
}

function runDeduplicated(key: string, work: () => Promise<void>): Promise<void> {
  const existing = inflightOperations.get(key)
  if (existing) {
    return existing
  }
  const task = work().finally(() => {
    if (inflightOperations.get(key) === task) {
      inflightOperations.delete(key)
    }
  })
  inflightOperations.set(key, task)
  return task
}

/** Ensure the selected source repo exists in Orca's cache directory; shallow-clones on first use. */
export async function ensureCatalogCloned(options: CatalogSyncOptions): Promise<void> {
  if (await isCatalogCloned(options.cacheDir)) {
    return
  }
  await runDeduplicated(`clone:${resolve(options.cacheDir)}`, async () => {
    if (await isCatalogCloned(options.cacheDir)) {
      return
    }
    await performShallowClone(options)
  })
}

/** Pull latest commits into the cached shallow clone (or clone if absent). */
export async function syncCatalogRepo(options: CatalogSyncOptions): Promise<void> {
  await runDeduplicated(`sync:${resolve(options.cacheDir)}`, async () => {
    if (!(await isCatalogCloned(options.cacheDir))) {
      await performShallowClone(options)
      return
    }
    await performShallowUpdate(options)
  })
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\ntr])/g, (_, ch: string) => {
        if (ch === 'n') return '\n'
        if (ch === 't') return '\t'
        if (ch === 'r') return '\r'
        return ch
      })
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

/**
 * Tolerant YAML frontmatter parser tailored to agency-agents / agency-agents-zh markdown files.
 */
export function parseFrontmatterYaml(yamlText: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }

    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      continue
    }

    const key = match[1].toLowerCase()
    const rawValue = match[2].trim()

    if (/^[|>][+-]?$/.test(rawValue)) {
      const folded = rawValue.startsWith('>')
      const blockLines: string[] = []
      let baseIndent: number | null = null
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]
        if (nextLine.trim() === '') {
          blockLines.push('')
          i += 1
          continue
        }
        const indentMatch = /^(\s+)/.exec(nextLine)
        if (!indentMatch) {
          break
        }
        if (baseIndent === null) {
          baseIndent = indentMatch[1].length
        }
        if (indentMatch[1].length < baseIndent) {
          break
        }
        blockLines.push(nextLine.slice(baseIndent))
        i += 1
      }
      const joined = folded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trim()
      result[key] = joined
      continue
    }

    if (rawValue === '') {
      const contLines: string[] = []
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]
        if (/^\s+/.test(nextLine)) {
          contLines.push(nextLine.trim())
          i += 1
        } else {
          break
        }
      }
      result[key] = unquoteYamlScalar(contLines.join(' '))
      continue
    }

    let combined = rawValue
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
      i += 1
      combined = `${combined} ${lines[i].trim()}`
    }
    result[key] = unquoteYamlScalar(combined)
  }

  return result
}

/**
 * Split and parse a single agent markdown file.
 * Returns null for non-agent markdown files (e.g. README without frontmatter or missing name).
 */
export function parseAgentMarkdown(source: string): ParsedAgentDocument | null {
  const normalized = source.replace(/^\uFEFF/, '')
  const lines = normalized.replace(/\r\n/g, '\n').split('\n')

  if (lines.length < 3 || lines[0].trim() !== '---') {
    return null
  }

  let closingIndex = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      closingIndex = i
      break
    }
  }
  if (closingIndex === -1) {
    return null
  }

  const frontmatterRaw = lines.slice(1, closingIndex).join('\n')
  const fields = parseFrontmatterYaml(frontmatterRaw)
  const name = fields.name?.trim()
  if (!name) {
    return null
  }

  const body = lines.slice(closingIndex + 1).join('\n').replace(/^\n+/, '')

  return {
    frontmatter: {
      name,
      description: fields.description?.trim() ?? '',
      emoji: fields.emoji?.trim() || null,
      color: fields.color?.trim() || null,
      vibe: fields.vibe?.trim() || null
    },
    body,
    rawContent: normalized
  }
}

function formatDivisionFallbackLabel(id: string, source: CatalogSourceId): string {
  const preset = DIVISION_PRESETS[id]
  if (preset) {
    return source === 'zh' ? preset.zhLabel : preset.enLabel
  }
  return id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

async function readDivisionsConfig(
  cacheDir: string,
  source: CatalogSourceId
): Promise<Array<{ id: string; label: string; icon: string; color: string }>> {
  const divisionsPath = join(cacheDir, 'divisions.json')
  try {
    const raw = await readFile(divisionsPath, 'utf8')
    const parsed = JSON.parse(raw) as DivisionsFile
    if (parsed.divisions && typeof parsed.divisions === 'object') {
      return Object.entries(parsed.divisions).map(([id, info]) => {
        const preset = DIVISION_PRESETS[id]
        return {
          id,
          label:
            source === 'zh'
              ? preset?.zhLabel || info?.label?.trim() || formatDivisionFallbackLabel(id, source)
              : info?.label?.trim() || formatDivisionFallbackLabel(id, source),
          icon: info?.icon?.trim() || preset?.icon || 'Folder',
          color: info?.color?.trim() || preset?.color || '#6366F1'
        }
      })
    }
  } catch {
    // Fall back to scanning top-level directories below (e.g. agency-agents-zh).
  }

  const entries = await readdir(cacheDir, { withFileTypes: true })
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !NON_DIVISION_DIRS.has(entry.name.toLowerCase())
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const preset = DIVISION_PRESETS[entry.name]
      return {
        id: entry.name,
        label: formatDivisionFallbackLabel(entry.name, source),
        icon: preset?.icon || 'Folder',
        color: preset?.color || '#6366F1'
      }
    })
}

async function collectMarkdownFiles(dirPath: string): Promise<string[]> {
  const results: string[] = []
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return results
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue
    }
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const nested = await collectMarkdownFiles(fullPath)
      results.push(...nested)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      if (IGNORED_FILENAMES.has(entry.name.toLowerCase())) {
        continue
      }
      results.push(fullPath)
    }
  }
  return results
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join(posix.sep)
}

async function readGitMeta(cacheDir: string): Promise<{ commit: string | null; updatedAt: string | null }> {
  if (!(await pathExists(join(cacheDir, '.git')))) {
    const info = await stat(cacheDir).catch(() => null)
    return {
      commit: null,
      updatedAt: info ? info.mtime.toISOString() : null
    }
  }
  const commit = await runGit(['-C', cacheDir, 'rev-parse', '--short', 'HEAD'], 10_000).catch(() => null)
  const committedAt = await runGit(['-C', cacheDir, 'show', '-s', '--format=%cI', 'HEAD'], 10_000).catch(
    () => null
  )
  return {
    commit: commit || null,
    updatedAt: committedAt || null
  }
}

/** Scan cached repository for `source` and return divisions + lightweight persona summaries. */
export async function loadCatalog(
  cacheDir: string,
  source: CatalogSourceId = DEFAULT_CATALOG_SOURCE
): Promise<LoadedCatalog> {
  const sourceConfig = CATALOG_SOURCES[source]
  const configuredDivisions = await readDivisionsConfig(cacheDir, source)
  const divisions: DivisionInfo[] = []
  const personas: PersonaSummary[] = []

  for (const div of configuredDivisions) {
    const divDir = join(cacheDir, div.id)
    if (!(await pathExists(divDir))) {
      continue
    }

    const mdFiles = await collectMarkdownFiles(divDir)
    const divPersonas: PersonaSummary[] = []

    for (const filePath of mdFiles) {
      const raw = await readFile(filePath, 'utf8').catch(() => null)
      if (!raw) {
        continue
      }
      const parsed = parseAgentMarkdown(raw)
      if (!parsed) {
        continue
      }

      const relPath = toPosixPath(relative(cacheDir, filePath))
      const id = relPath.replace(/\.md$/i, '')
      const relInsideDivision = toPosixPath(relative(divDir, filePath))
      const parts = relInsideDivision.split('/')
      const subGroup = parts.length > 1 ? parts.slice(0, -1).join('/') : null
      const slug = parts[parts.length - 1].replace(/\.md$/i, '')

      divPersonas.push({
        id,
        slug,
        division: div.id,
        subGroup,
        name: parsed.frontmatter.name,
        description: parsed.frontmatter.description,
        emoji: parsed.frontmatter.emoji,
        color: parsed.frontmatter.color,
        vibe: parsed.frontmatter.vibe,
        relPath
      })
    }

    if (divPersonas.length > 0) {
      divPersonas.sort((a, b) => a.name.localeCompare(b.name, source === 'zh' ? 'zh-CN' : 'en'))
      divisions.push({
        ...div,
        count: divPersonas.length
      })
      personas.push(...divPersonas)
    }
  }

  const gitMeta = await readGitMeta(cacheDir)

  return {
    divisions,
    personas,
    meta: {
      source,
      repoName: sourceConfig.repoName,
      cacheDir,
      repoUrl: sourceConfig.repoUrl,
      branch: sourceConfig.branch,
      commit: gitMeta.commit,
      updatedAt: gitMeta.updatedAt,
      totalPersonas: personas.length
    }
  }
}

/** Read and parse a single persona detail safely from the cached repository. */
export async function readPersonaDetail(
  cacheDir: string,
  personaId: string
): Promise<PersonaDetail> {
  const trimmed = personaId.trim().replace(/\\/g, '/')
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.split('/').includes('..')) {
    throw new Error('非法的人格标识。')
  }

  const rootResolved = resolve(cacheDir)
  const filePath = resolve(rootResolved, `${trimmed}.md`)
  if (!filePath.startsWith(`${rootResolved}${sep}`)) {
    throw new Error('人格路径超出缓存目录范围。')
  }

  const raw = await readFile(filePath, 'utf8').catch(() => {
    throw new Error(`找不到人格文件: ${trimmed}.md`)
  })
  const parsed = parseAgentMarkdown(raw)
  if (!parsed) {
    throw new Error(`人格文件格式无效: ${trimmed}.md`)
  }

  const relPath = toPosixPath(relative(rootResolved, filePath))
  const segments = relPath.split('/')
  const division = segments[0] ?? 'specialized'
  const subGroup = segments.length > 2 ? segments.slice(1, -1).join('/') : null
  const slug = segments[segments.length - 1].replace(/\.md$/i, '')

  return {
    id: trimmed,
    slug,
    division,
    subGroup,
    name: parsed.frontmatter.name,
    description: parsed.frontmatter.description,
    emoji: parsed.frontmatter.emoji,
    color: parsed.frontmatter.color,
    vibe: parsed.frontmatter.vibe,
    relPath,
    body: parsed.body,
    rawContent: parsed.rawContent
  }
}
