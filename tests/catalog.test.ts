import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  loadCatalog,
  parseAgentMarkdown,
  parseFrontmatterYaml,
  readPersonaDetail,
  resolveCatalogCacheDir,
  resolveOrcaUserDataPath
} from '../src/catalog.ts'
import { CATALOG_SOURCES, DEFAULT_CATALOG_SOURCE, normalizeCatalogSource } from '../src/protocol.ts'

test('resolveOrcaUserDataPath and resolveCatalogCacheDir isolate EN and ZH caches', () => {
  assert.equal(DEFAULT_CATALOG_SOURCE, 'en')
  assert.equal(normalizeCatalogSource('zh'), 'zh')
  assert.equal(normalizeCatalogSource('en'), 'en')
  assert.equal(normalizeCatalogSource('other'), 'en')

  assert.equal(
    resolveOrcaUserDataPath({ ORCA_USER_DATA_PATH: '/custom/orca-profile' }, 'darwin', '/Users/demo'),
    '/custom/orca-profile'
  )
  assert.equal(
    resolveOrcaUserDataPath({}, 'darwin', '/Users/demo'),
    '/Users/demo/Library/Application Support/orca'
  )
  assert.equal(
    resolveOrcaUserDataPath({ APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'win32', 'C:\\Users\\demo'),
    join('C:\\Users\\demo\\AppData\\Roaming', 'orca')
  )
  assert.equal(
    resolveOrcaUserDataPath({ XDG_CONFIG_HOME: '/home/demo/.cfg' }, 'linux', '/home/demo'),
    '/home/demo/.cfg/orca'
  )

  assert.equal(
    resolveCatalogCacheDir('/custom/orca-profile', 'en'),
    '/custom/orca-profile/plugins-data/bot-soul-studio/agency-agents'
  )
  assert.equal(
    resolveCatalogCacheDir('/custom/orca-profile', 'zh'),
    '/custom/orca-profile/plugins-data/bot-soul-studio/agency-agents-zh'
  )
  assert.equal(CATALOG_SOURCES.en.repoUrl, 'https://github.com/msitarzewski/agency-agents.git')
  assert.equal(CATALOG_SOURCES.zh.repoUrl, 'https://github.com/jnMetaCode/agency-agents-zh.git')
})

test('parseFrontmatterYaml handles quotes, colons, and multiline scalars', () => {
  const yaml = [
    'name: "Frontend Developer: UI Specialist"',
    "description: 'Builds fast, accessible web apps: zero compromises.'",
    'emoji: 🎨',
    'vibe: >',
    '  Ships clean interfaces',
    '  every single day.',
    'color: "#3B82F6"'
  ].join('\n')

  const parsed = parseFrontmatterYaml(yaml)
  assert.equal(parsed.name, 'Frontend Developer: UI Specialist')
  assert.equal(parsed.description, 'Builds fast, accessible web apps: zero compromises.')
  assert.equal(parsed.emoji, '🎨')
  assert.equal(parsed.vibe, 'Ships clean interfaces every single day.')
  assert.equal(parsed.color, '#3B82F6')
})

test('parseAgentMarkdown handles BOM, CRLF, and skips non-agent docs', () => {
  const valid =
    '\uFEFF---\r\nname: Code Reviewer\r\ndescription: Reviews PRs thoroughly.\r\nemoji: 👁️\nvibe: Teaches while reviewing.\r\n---\r\n\r\n# Code Reviewer\r\n\r\nYou review code.\r\n'
  const doc = parseAgentMarkdown(valid)
  assert.ok(doc)
  assert.equal(doc.frontmatter.name, 'Code Reviewer')
  assert.equal(doc.frontmatter.description, 'Reviews PRs thoroughly.')
  assert.equal(doc.frontmatter.emoji, '👁️')
  assert.equal(doc.frontmatter.vibe, 'Teaches while reviewing.')
  assert.ok(doc.body.startsWith('# Code Reviewer'))

  assert.equal(parseAgentMarkdown('# Just a README\nNo frontmatter'), null)
  assert.equal(parseAgentMarkdown('---\ndescription: Missing name\n---\nBody'), null)
  assert.equal(parseAgentMarkdown('---\nname: Unclosed'), null)
})

test('loadCatalog and readPersonaDetail parse EN divisions.json, nested subgroups, and block traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bot-soul-en-fixture-'))
  try {
    await writeFile(
      join(root, 'divisions.json'),
      JSON.stringify({
        divisions: {
          engineering: { label: 'Engineering', icon: 'Code', color: '#3B82F6' },
          'game-development': { label: 'Game Development', icon: 'Gamepad2', color: '#A855F7' }
        }
      }),
      'utf8'
    )

    await mkdir(join(root, 'engineering'), { recursive: true })
    await mkdir(join(root, 'game-development', 'unity'), { recursive: true })
    await mkdir(join(root, 'integrations'), { recursive: true })
    await mkdir(join(root, 'scripts'), { recursive: true })

    await writeFile(
      join(root, 'engineering', 'engineering-code-reviewer.md'),
      [
        '---',
        'name: Code Reviewer',
        'description: Reviews pull requests for correctness and security.',
        'emoji: 👁️',
        'vibe: Reviews code like a mentor.',
        '---',
        '',
        '# Code Reviewer Agent',
        '',
        'You review code thoroughly.'
      ].join('\n'),
      'utf8'
    )
    await writeFile(join(root, 'engineering', 'README.md'), '# Engineering docs\n', 'utf8')

    await writeFile(
      join(root, 'game-development', 'unity', 'unity-architect.md'),
      [
        '---',
        'name: Unity Architect',
        'description: Builds modular Unity gameplay systems.',
        'emoji: 🎮',
        '---',
        '',
        '# Unity Architect'
      ].join('\n'),
      'utf8'
    )

    // Non-division directories must be excluded
    await writeFile(
      join(root, 'integrations', 'converted.md'),
      '---\nname: Should Not Appear\n---\nBody\n',
      'utf8'
    )

    const catalog = await loadCatalog(root, 'en')
    assert.equal(catalog.meta.source, 'en')
    assert.equal(catalog.meta.repoName, 'msitarzewski/agency-agents')
    assert.equal(catalog.divisions.length, 2)
    assert.equal(catalog.personas.length, 2)

    const divisionIds = new Set(catalog.divisions.map((d) => d.id))
    assert.ok(divisionIds.has('engineering'))
    assert.ok(divisionIds.has('game-development'))
    assert.ok(!divisionIds.has('integrations'))
    assert.ok(!divisionIds.has('scripts'))

    const nestedUnity = catalog.personas.find(
      (p) => p.division === 'game-development' && p.subGroup === 'unity'
    )
    assert.ok(nestedUnity)
    assert.equal(nestedUnity.id, 'game-development/unity/unity-architect')

    const detail = await readPersonaDetail(root, 'engineering/engineering-code-reviewer')
    assert.equal(detail.name, 'Code Reviewer')
    assert.ok(detail.body.includes('You review code thoroughly.'))

    await assert.rejects(() => readPersonaDetail(root, '../etc/passwd'))
    await assert.rejects(() => readPersonaDetail(root, '/etc/passwd'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCatalog parses ZH repo layout without divisions.json and excludes evals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bot-soul-zh-fixture-'))
  try {
    const dirs = ['engineering', 'company', 'hr', 'legal', 'supply-chain', 'evals', 'integrations']
    for (const dir of dirs) {
      await mkdir(join(root, dir), { recursive: true })
    }

    await writeFile(
      join(root, 'engineering', 'engineering-ai-engineer.md'),
      [
        '---',
        'name: AI 工程师',
        'description: 精通机器学习模型开发与部署的 AI 工程专家。',
        'emoji: 🤖',
        '---',
        '',
        '# AI 工程师',
        '',
        '## 核心使命',
        '- 构建可靠的 AI 系统'
      ].join('\n'),
      'utf8'
    )
    await writeFile(
      join(root, 'company', 'chief-technology-officer.md'),
      '---\nname: 首席技术官\ndescription: 负责技术战略规划。\n---\n# CTO\n',
      'utf8'
    )
    await writeFile(
      join(root, 'hr', 'hr-recruiter.md'),
      '---\nname: 招聘专家\ndescription: 负责核心人才招聘。\n---\n# HR\n',
      'utf8'
    )
    await writeFile(
      join(root, 'legal', 'legal-contract-reviewer.md'),
      '---\nname: 合同审查法务\ndescription: 负责商业合同风险审查。\n---\n# Legal\n',
      'utf8'
    )
    await writeFile(
      join(root, 'supply-chain', 'supply-chain-strategist.md'),
      '---\nname: 供应链策略师\ndescription: 优化全球供应链网络。\n---\n# Supply Chain\n',
      'utf8'
    )
    await writeFile(
      join(root, 'evals', 'eval-case.md'),
      '---\nname: 评测样本\n---\n# Eval\n',
      'utf8'
    )

    const catalog = await loadCatalog(root, 'zh')
    assert.equal(catalog.meta.source, 'zh')
    assert.equal(catalog.meta.repoName, 'jnMetaCode/agency-agents-zh')
    assert.equal(catalog.divisions.length, 5)
    assert.equal(catalog.personas.length, 5)

    const divisionMap = new Map(catalog.divisions.map((d) => [d.id, d]))
    assert.equal(divisionMap.get('engineering')?.label, '工程开发')
    assert.equal(divisionMap.get('company')?.label, '企业高管')
    assert.equal(divisionMap.get('hr')?.label, '人力资源')
    assert.equal(divisionMap.get('legal')?.label, '法务合规')
    assert.equal(divisionMap.get('supply-chain')?.label, '供应链')
    assert.ok(!divisionMap.has('evals'))
    assert.ok(!divisionMap.has('integrations'))

    const aiEngineer = await readPersonaDetail(root, 'engineering/engineering-ai-engineer')
    assert.equal(aiEngineer.name, 'AI 工程师')
    assert.ok(aiEngineer.body.includes('核心使命'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
