import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildSeedPurpose,
  buildSoulMarkdown,
  findNewlyCreatedOfferedBot,
  proposeOrcaBotOffer,
  resolveBotHomeDir,
  resolveProfileStateRoot,
  sanitizeBotName,
  writePersonaSoulToBot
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

test('sanitizeBotName, buildSeedPurpose, and buildSoulMarkdown format cleanly', () => {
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
})

test('proposeOrcaBotOffer posts bots.createOffer and post-approval writePersonaSoulToBot writes full SOUL.md', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'orca-soul-offer-'))
  const socketPath = join(tempRoot, 'orca.sock')
  const hostBot: HostBotInfo = {
    id: 'host-bot-1',
    name: 'Assistant',
    agent: 'claude',
    folder: 'assistant',
    folderWorkspaceId: 'ws-host-1',
    chatSessionId: 'session-host-1'
  }
  const createdBot: HostBotInfo = {
    id: 'new-bot-2',
    name: 'Code Reviewer',
    agent: 'codex',
    folder: 'code-reviewer',
    folderWorkspaceId: 'ws-new-2',
    chatSessionId: null
  }
  const newBotHome = join(tempRoot, 'bots', createdBot.folder)
  const receivedCalls: Array<{ method: string; params: unknown }> = []

  const server = createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
        if (!line) continue

        const req = JSON.parse(line) as { id: string; method: string; params?: unknown }
        receivedCalls.push({ method: req.method, params: req.params })

        if (req.method === 'bots.list') {
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: { bots: [hostBot], botsEnabled: true }
            })}\n`
          )
        } else if (req.method === 'bots.createOffer') {
          socket.write(`${JSON.stringify({ _keepalive: true })}\n`)
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                offered: true,
                message: 'Your owner now sees a card proposing Code Reviewer.'
              }
            })}\n`
          )
        }
      }
    })
  })

  try {
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    await writeFile(
      join(tempRoot, 'orca-runtime.json'),
      JSON.stringify({
        runtimeId: 'rt-1',
        pid: process.pid,
        authToken: 'secret-token',
        transports: [{ kind: 'unix', endpoint: socketPath }]
      }),
      'utf8'
    )

    const offer = await proposeOrcaBotOffer({
      userDataPath: tempRoot,
      persona: SAMPLE_PERSONA,
      hostBotId: hostBot.id,
      botName: 'Code Reviewer',
      agent: 'codex'
    })

    assert.equal(offer.offered, true)
    assert.equal(offer.hostBot.id, hostBot.id)
    assert.deepEqual(offer.existingBotIds, [hostBot.id])

    const offerCall = receivedCalls.find((c) => c.method === 'bots.createOffer')
    assert.ok(offerCall)
    assert.deepEqual(offerCall.params, {
      callerSessionId: 'session-host-1',
      name: 'Code Reviewer',
      purpose: SAMPLE_PERSONA.description,
      agent: 'codex',
      does: SAMPLE_PERSONA.vibe
    })

    // Simulate the owner clicking "Create bot" on the confirmation card in Orca
    await mkdir(newBotHome, { recursive: true })
    await writeFile(
      join(newBotHome, 'bot.json'),
      JSON.stringify({ id: createdBot.id, name: createdBot.name }),
      'utf8'
    )
    await writeFile(join(newBotHome, 'SOUL.md'), `# Code Reviewer\n\n${offer.purpose}\n`, 'utf8')

    const matched = await findNewlyCreatedOfferedBot({
      userDataPath: tempRoot,
      bots: [hostBot, createdBot],
      existingBotIds: new Set(offer.existingBotIds),
      proposedName: offer.proposedName,
      purpose: offer.purpose
    })
    assert.ok(matched)
    assert.equal(matched.id, createdBot.id)

    const written = await writePersonaSoulToBot({
      userDataPath: tempRoot,
      bot: matched,
      persona: SAMPLE_PERSONA,
      divisionLabel: 'Engineering'
    })

    const soulContent = await readFile(written.soulPath, 'utf8')
    assert.ok(soulContent.includes('# Code Reviewer Agent'))
    assert.ok(soulContent.includes('You review pull requests carefully.'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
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
