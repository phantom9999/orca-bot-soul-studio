import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildCreateOfferCliCommand,
  buildSeedPurpose,
  buildSoulMarkdown,
  DEFAULT_BOT_AGENTS,
  fetchAvailableBotAgents,
  findNewlyCreatedOfferedBot,
  listOrcaBots,
  openOrcaBotChat,
  proposeOrcaBotOffer,
  resolveBotActiveSessionId,
  resolveBotHomeDir,
  resolveOrcaCliCommand,
  resolveProfileStateRoot,
  sanitizeBotName,
  writePersonaSoulToBot,
  type OrcaCliRunner
} from '../src/orca-bot.ts'
import type { HostBotInfo, PersonaDetail } from '../src/protocol.ts'
import activateWorker from '../src/worker.ts'

const SAMPLE_PERSONA: PersonaDetail = {
  id: 'engineering/engineering-code-reviewer',
  slug: 'engineering-code-reviewer',
  division: 'engineering',
  subGroup: null,
  name: 'Code Reviewer',
  description: 'Expert code reviewer focused on correctness, security, and maintainability.',
  emoji: '👁️',
  color: 'purple',
  vibe: 'Reviews code like a mentor, not a gatekeeper.',
  relPath: 'engineering/engineering-code-reviewer.md',
  body: '# Code Reviewer Agent\n\nYou review pull requests carefully.',
  rawContent: '---\nname: Code Reviewer\n---\n# Code Reviewer Agent\n'
}

test('resolveOrcaCliCommand locates bundled CLI across Orca 1.4.323 worker envs', () => {
  const macBundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  assert.equal(
    resolveOrcaCliCommand(
      {
        ORCA_CLI_COMMAND: '/custom/orca',
        ORCA_APP_RESOURCES_PATH: '/Applications/Orca.app/Contents/Resources'
      },
      { platform: 'darwin', exists: () => true }
    ),
    '/custom/orca'
  )

  // Orca 1.4.323 plugin workers set ORCA_APP_RESOURCES_PATH without ORCA_CLI_COMMAND
  assert.equal(
    resolveOrcaCliCommand(
      { ORCA_APP_RESOURCES_PATH: '/Applications/Orca.app/Contents/Resources' },
      { platform: 'darwin', execPath: '/usr/local/bin/node', exists: (p) => p === macBundled }
    ),
    macBundled
  )
  assert.equal(
    resolveOrcaCliCommand(
      { ORCA_APP_RESOURCES_PATH: 'C:\\Program Files\\Orca\\resources' },
      {
        platform: 'win32',
        execPath: 'node.exe',
        exists: (p) => p.endsWith('bin/orca.exe') || p.endsWith('bin\\orca.exe')
      }
    ),
    join('C:\\Program Files\\Orca\\resources', 'bin', 'orca.exe')
  )
  assert.equal(
    resolveOrcaCliCommand(
      { ORCA_APP_RESOURCES_PATH: '/opt/orca/resources' },
      {
        platform: 'linux',
        execPath: '/usr/bin/node',
        exists: (p) => p === '/opt/orca/resources/bin/orca-ide'
      }
    ),
    '/opt/orca/resources/bin/orca-ide'
  )

  // Derive Contents/Resources/bin/orca from bun-aot runtime execPath
  assert.equal(
    resolveOrcaCliCommand(
      {},
      {
        platform: 'darwin',
        execPath: '/Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime',
        exists: (p) => p === macBundled
      }
    ),
    macBundled
  )

  // Standard macOS /Applications/Orca.app fallback
  assert.equal(
    resolveOrcaCliCommand(
      {},
      { platform: 'darwin', execPath: '/usr/local/bin/node', exists: (p) => p === macBundled }
    ),
    macBundled
  )

  // Final bare command fallback when no bundled CLI exists
  assert.equal(
    resolveOrcaCliCommand({}, { platform: 'darwin', execPath: '/usr/local/bin/node', exists: () => false }),
    'orca'
  )
  assert.equal(
    resolveOrcaCliCommand({}, { platform: 'linux', execPath: '/usr/bin/node', exists: () => false }),
    'orca-ide'
  )
})

test('resolveProfileStateRoot mirrors Orca standard vs isolated profile rules', () => {
  assert.equal(
    resolveProfileStateRoot('/Users/demo/Library/Application Support/orca', {
      home: '/Users/demo',
      platform: 'darwin',
      env: {}
    }),
    '/Users/demo/.orca'
  )
  assert.equal(
    resolveProfileStateRoot('/tmp/isolated-orca-test', {
      home: '/Users/demo',
      platform: 'darwin',
      env: {}
    }),
    '/tmp/isolated-orca-test'
  )
  assert.equal(
    resolveBotHomeDir('/tmp/isolated-orca-test', 'code-reviewer', {
      home: '/Users/demo',
      platform: 'darwin',
      env: {}
    }),
    '/tmp/isolated-orca-test/bots/code-reviewer'
  )
})

test('sanitizeBotName, buildSeedPurpose, buildSoulMarkdown, and buildCreateOfferCliCommand format cleanly', () => {
  assert.equal(sanitizeBotName('  Code\nReviewer  '), 'Code Reviewer')
  assert.throws(() => sanitizeBotName('   '))

  const longPersona: PersonaDetail = {
    ...SAMPLE_PERSONA,
    description: 'A'.repeat(260)
  }
  const purpose = buildSeedPurpose(longPersona)
  assert.ok(purpose.length <= 200)
  assert.ok(purpose.endsWith('…'))

  const soul = buildSoulMarkdown('My Reviewer', SAMPLE_PERSONA, 'Engineering')
  assert.ok(soul.startsWith('# My Reviewer\n\nExpert code reviewer'))
  assert.ok(soul.includes('Division: Engineering'))
  assert.ok(soul.includes('# Code Reviewer Agent'))

  const cmd = buildCreateOfferCliCommand({
    name: "O'Reilly Reviewer",
    purpose: 'Reviews $PRs & checks security.',
    agent: 'codex',
    does: 'Mentors authors'
  })
  assert.equal(
    cmd,
    "orca bot create --offer --name 'O'\\''Reilly Reviewer' --purpose 'Reviews $PRs & checks security.' --agent codex --does 'Mentors authors'"
  )
})

test('listOrcaBots filters remote bots, maps local folders, and handles bots disabled', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'orca-soul-list-'))
  try {
    const localBotHome = join(tempRoot, 'bots', 'assistant-dir')
    await mkdir(localBotHome, { recursive: true })
    await writeFile(
      join(localBotHome, 'bot.json'),
      JSON.stringify({ id: 'bot-local-1', name: 'Assistant' }),
      'utf8'
    )

    const runner: OrcaCliRunner = async (args) => {
      assert.deepEqual(args, ['bot', 'list', '--json'])
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-local-1',
                name: 'Assistant',
                agent: 'claude',
                paused: false,
                chats: { count: 2, home: true }
              },
              {
                id: 'bot-remote-2',
                name: 'Remote Helper',
                agent: 'codex',
                paused: false,
                server: { name: 'Build Server', on: 'build-server' },
                chats: { count: 1, home: true }
              }
            ]
          }
        }),
        stderr: ''
      }
    }

    const res = await listOrcaBots(tempRoot, { runner })
    assert.equal(res.botsEnabled, true)
    assert.equal(res.bots.length, 1)
    assert.deepEqual(res.bots[0], {
      id: 'bot-local-1',
      name: 'Assistant',
      agent: 'claude',
      folder: 'assistant-dir',
      folderWorkspaceId: '',
      chatSessionId: null,
      hasChats: true
    })

    const disabledRunner: OrcaCliRunner = async () => {
      throw new Error('[disabled] Bots are disabled in settings.')
    }
    const disabledRes = await listOrcaBots(tempRoot, { runner: disabledRunner })
    assert.deepEqual(disabledRes, { bots: [], botsEnabled: false })
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('fetchAvailableBotAgents filters installed agents and falls back to defaults on error', async () => {
  const runner: OrcaCliRunner = async (args) => {
    assert.deepEqual(args, ['agent', 'installed', '--json'])
    return {
      stdout: JSON.stringify({
        ok: true,
        result: {
          agents: [
            { id: 'claude', name: 'Claude Code', default: true },
            { id: 'codex', name: 'Codex', default: false },
            { id: 'unknown-cli-tool', name: 'Unknown Tool', default: false }
          ]
        }
      }),
      stderr: ''
    }
  }

  const agents = await fetchAvailableBotAgents('/tmp/unused', { runner })
  assert.deepEqual(agents, [
    { id: 'claude', label: 'Claude Code', available: true },
    { id: 'codex', label: 'Codex', available: true }
  ])

  const failingRunner: OrcaCliRunner = async () => {
    throw new Error('CLI unavailable')
  }
  const fallback = await fetchAvailableBotAgents('/tmp/unused', { runner: failingRunner })
  assert.deepEqual(fallback, [...DEFAULT_BOT_AGENTS])
})

test('resolveBotActiveSessionId skips closed chats, prefers owner home chat, and strips chat: prefix', async () => {
  const runner: OrcaCliRunner = async (args) => {
    assert.deepEqual(args, ['bot', 'chats', '--bot', 'Assistant', '--json'])
    return {
      stdout: JSON.stringify({
        ok: true,
        result: {
          bot: 'Assistant',
          chats: [
            { id: 'chat:closed-home', home: true, homeOf: 'owner', closed: true },
            { id: 'chat:teammate-home', home: true, homeOf: 'alice', closed: false },
            { id: 'chat:owner-home-123', home: true, homeOf: 'owner', closed: false },
            { id: 'chat:other-open', home: false, closed: false }
          ]
        }
      }),
      stderr: ''
    }
  }

  const sessionId = await resolveBotActiveSessionId(
    '/tmp/unused',
    { id: 'host-bot-1', name: 'Assistant', chatSessionId: null },
    { runner }
  )
  assert.equal(sessionId, 'owner-home-123')
})

test('openOrcaBotChat calls public bot chats open command', async () => {
  const calls: string[][] = []
  const runner: OrcaCliRunner = async (args) => {
    calls.push(args)
    return {
      stdout: JSON.stringify({
        ok: true,
        result: { bot: 'Assistant', chatId: 'session-1', title: 'Home Chat', focused: true }
      }),
      stderr: ''
    }
  }

  const opened = await openOrcaBotChat({
    userDataPath: '/tmp/unused',
    botName: 'Assistant',
    chatId: 'chat:session-1',
    runner
  })
  assert.equal(opened, true)
  assert.deepEqual(calls, [
    ['bot', 'chats', 'open', 'session-1', '--bot', 'Assistant', '--focus', '--json']
  ])
})

test('proposeOrcaBotOffer runs public orca CLI, retries without --agent when needed, and writes full SOUL.md', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'orca-soul-offer-'))
  const hostBotHome = join(tempRoot, 'bots', 'assistant')
  const createdBot: HostBotInfo = {
    id: 'new-bot-2',
    name: 'Code Reviewer',
    agent: 'codex',
    folder: '',
    folderWorkspaceId: '',
    chatSessionId: null
  }
  const newBotHome = join(tempRoot, 'bots', 'code-reviewer')
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
  let failAgentOnce = true

  const runner: OrcaCliRunner = async (args, options) => {
    calls.push({ args, env: options?.env })
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'host-bot-1',
                name: 'Assistant',
                agent: 'claude',
                paused: false,
                chats: { count: 1, home: true }
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bot: 'Assistant',
            chats: [{ id: 'chat:session-host-1', home: true, homeOf: 'owner', closed: false }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'create') {
      if (failAgentOnce && args.includes('--agent')) {
        failAgentOnce = false
        throw new Error(
          "[incompatible_runtime] This Orca can't put an agent on a card yet. Update Orca, or leave out --agent."
        )
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            offered: true,
            message: 'Your owner now sees a card proposing Code Reviewer.'
          }
        }),
        stderr: ''
      }
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  try {
    await mkdir(hostBotHome, { recursive: true })
    await writeFile(
      join(hostBotHome, 'bot.json'),
      JSON.stringify({ id: 'host-bot-1', name: 'Assistant' }),
      'utf8'
    )

    const offer = await proposeOrcaBotOffer({
      userDataPath: tempRoot,
      persona: SAMPLE_PERSONA,
      hostBotId: 'host-bot-1',
      botName: 'Code Reviewer',
      agent: 'codex',
      runner
    })

    assert.equal(offer.offered, true)
    assert.equal(offer.hostBot.id, 'host-bot-1')
    assert.equal(offer.hostChatId, 'session-host-1')
    assert.deepEqual(offer.existingBotIds, ['host-bot-1'])

    const createCalls = calls.filter((c) => c.args[0] === 'bot' && c.args[1] === 'create')
    assert.equal(createCalls.length, 2)
    assert.equal(createCalls[0].env?.ORCA_AGENT_SESSION_ID, 'session-host-1')
    assert.equal(createCalls[0].env?.ORCA_USER_DATA_PATH, tempRoot)
    assert.ok(createCalls[0].args.includes('--agent'))
    assert.ok(!createCalls[1].args.includes('--agent'))
    assert.equal(createCalls[1].env?.ORCA_AGENT_SESSION_ID, 'session-host-1')

    // Simulate owner approving the card in Orca (bot folder created on disk)
    await mkdir(newBotHome, { recursive: true })
    await writeFile(
      join(newBotHome, 'bot.json'),
      JSON.stringify({ id: createdBot.id, name: createdBot.name }),
      'utf8'
    )
    await writeFile(join(newBotHome, 'SOUL.md'), `# Code Reviewer\n\n${offer.purpose}\n`, 'utf8')

    const matched = await findNewlyCreatedOfferedBot({
      userDataPath: tempRoot,
      bots: [offer.hostBot, createdBot],
      existingBotIds: new Set(offer.existingBotIds),
      proposedName: offer.proposedName,
      purpose: offer.purpose
    })
    assert.ok(matched)
    assert.equal(matched.id, createdBot.id)

    // writePersonaSoulToBot re-scans bot.json folders when candidate.folder is empty
    const written = await writePersonaSoulToBot({
      userDataPath: tempRoot,
      bot: matched,
      persona: SAMPLE_PERSONA,
      divisionLabel: 'Engineering'
    })
    const soulContent = await readFile(written.soulPath, 'utf8')
    assert.ok(soulContent.includes('# Code Reviewer Agent'))
    assert.ok(soulContent.includes('You review pull requests carefully.'))

    // Ownership guard rejects mismatched bot.json id
    await assert.rejects(
      writePersonaSoulToBot({
        userDataPath: tempRoot,
        bot: { ...matched, id: 'wrong-bot-id', folder: 'code-reviewer' },
        persona: SAMPLE_PERSONA,
        divisionLabel: 'Engineering'
      }),
      /校验失败/
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('worker activate registers all panel handlers and syncCatalog command', async () => {
  const handlers = new Set<string>()
  const commands = new Set<string>()
  const logs: string[] = []

  await activateWorker({
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['storage:own', 'settings:own', 'notifications:show', 'workspace:write'],
    log: (msg) => logs.push(msg),
    host: {
      has: () => true,
      call: async () => ({}) as never
    },
    commands: {
      register: (id) => {
        commands.add(id)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name) => {
        handlers.add(name)
        return { dispose() {} }
      },
      post: () => {}
    }
  })

  assert.ok(logs.some((l) => l.includes('Bot Soul Studio activated')))
  assert.ok(commands.has('syncCatalog'))
  for (const name of [
    'catalog.init',
    'catalog.sync',
    'catalog.detail',
    'catalog.selectDivision',
    'bot.agentChoices',
    'bot.hostBots',
    'bot.create',
    'bot.cancelWatch',
    'bot.open'
  ]) {
    assert.ok(handlers.has(name), `Expected handler ${name}`)
  }
})
