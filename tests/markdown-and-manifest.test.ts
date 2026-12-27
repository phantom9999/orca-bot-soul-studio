import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderMarkdown } from '../src/panel/markdown.js'

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

test('renderMarkdown formats markdown structures and escapes XSS payloads', () => {
  const md = [
    '# Title',
    '',
    'Hello **world** with `inline <script>` and <img src=x onerror=alert(1)>.',
    '',
    '- Item 1',
    '- Item 2',
    '',
    '> Important quote',
    '',
    '```ts',
    'const x = "<b>raw</b>"',
    '```'
  ].join('\n')

  const html = renderMarkdown(md)
  assert.ok(html.includes('<h1>Title</h1>'))
  assert.ok(html.includes('<strong>world</strong>'))
  assert.ok(html.includes('<code>inline &lt;script&gt;</code>'))
  assert.ok(!html.includes('<img '))
  assert.ok(!html.includes('<script>'))
  assert.ok(html.includes('<ul><li>Item 1</li><li>Item 2</li></ul>'))
  assert.ok(html.includes('<blockquote>Important quote</blockquote>'))
  assert.ok(html.includes('<pre><code>const x = &quot;&lt;b&gt;raw&lt;/b&gt;&quot;</code></pre>'))
})

test('orca-plugin.json conforms to Orca manifest v2 requirements, settings, and image assets', () => {
  const manifestPath = join(ROOT_DIR, 'orca-plugin.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))

  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.version, pkg.version, 'orca-plugin.json version must match package.json')
  assert.match(manifest.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.ok(!manifest.id.startsWith('orca-'), 'Plugin id must not use reserved orca- prefix')
  assert.equal(manifest.publisher, undefined, 'Deprecated publisher field should be omitted')
  assert.equal(manifest.pluginApi, 1)
  const engineMatch = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(manifest.engines.orca)
  assert.ok(engineMatch, 'engines.orca must be a valid >=X.Y.Z semver floor')

  const hasWorkspaceWrite = (manifest.capabilities ?? []).some(
    (cap: { kind?: string }) => cap.kind === 'workspace:write'
  )
  if (hasWorkspaceWrite) {
    const [major, minor, patch] = engineMatch.slice(1).map(Number)
    const meetsWorkspaceWriteFloor =
      major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 248)))
    assert.ok(
      meetsWorkspaceWriteFloor,
      'engines.orca must be at least >=1.4.248 when using workspace:write capability'
    )
  }

  // Settings must NOT expose repoUrl or repoBranch
  const settingKeys = (manifest.contributes.settings ?? []).map((s: { key: string }) => s.key)
  assert.deepEqual(settingKeys, ['defaultAgent'])

  // Detailed description mentions both repositories
  assert.ok(manifest.description.includes('msitarzewski/agency-agents'))
  assert.ok(manifest.description.includes('jnMetaCode/agency-agents-zh'))

  // Entry files exist
  assert.ok(existsSync(join(ROOT_DIR, manifest.main)), `Missing worker entry: ${manifest.main}`)
  assert.ok(Array.isArray(manifest.contributes.panels) && manifest.contributes.panels.length === 1)
  for (const panel of manifest.contributes.panels) {
    assert.ok(existsSync(join(ROOT_DIR, panel.entry)), `Missing panel entry: ${panel.entry}`)
  }

  // Icon, cover, and screenshots exist and fit Orca manifest size limits
  const iconPath = join(ROOT_DIR, manifest.icon)
  assert.ok(existsSync(iconPath), `Missing icon: ${manifest.icon}`)
  assert.ok(statSync(iconPath).size <= 256 * 1024, 'Icon exceeds 256 KB limit')

  const coverPath = join(ROOT_DIR, manifest.cover.path)
  assert.ok(existsSync(coverPath), `Missing cover: ${manifest.cover.path}`)
  assert.ok(statSync(coverPath).size <= 1024 * 1024, 'Cover exceeds 1024 KB limit')
  assert.ok(manifest.cover.alt.length > 0 && manifest.cover.alt.length <= 160)

  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length === 3)
  let totalImageBytes = statSync(iconPath).size + statSync(coverPath).size
  for (const shot of manifest.screenshots) {
    const shotPath = join(ROOT_DIR, shot.path)
    assert.ok(existsSync(shotPath), `Missing screenshot: ${shot.path}`)
    const size = statSync(shotPath).size
    assert.ok(size <= 1536 * 1024, `Screenshot ${shot.path} exceeds 1536 KB limit`)
    assert.ok(shot.alt.length > 0 && shot.alt.length <= 160)
    totalImageBytes += size
  }
  assert.ok(totalImageBytes <= 8 * 1024 * 1024, 'Total images exceed 8 MB limit')
})

function collectSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath))
    } else if (entry.isFile()) {
      results.push(fullPath)
    }
  }
  return results
}

test('src/ does not reference private Orca runtime metadata, authToken, or node:net', () => {
  const srcFiles = collectSourceFiles(join(ROOT_DIR, 'src'))
  const forbiddenPatterns = [
    { name: 'orca-runtime.json', regex: /orca-runtime\.json/u },
    { name: 'authToken', regex: /\bauthToken\b/u },
    { name: 'node:net', regex: /node:net/u }
  ]

  assert.ok(srcFiles.length > 0, 'Expected source files under src/')
  for (const filePath of srcFiles) {
    const content = readFileSync(filePath, 'utf8')
    for (const pattern of forbiddenPatterns) {
      assert.ok(
        !pattern.regex.test(content),
        `Forbidden reference "${pattern.name}" found in ${filePath}`
      )
    }
  }
})
