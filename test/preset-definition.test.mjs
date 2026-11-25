/**
 * Unit tests for lib/index.js: the preset declaration this plugin registers.
 *
 * The composition is asserted here rather than in a live session: these are the
 * facts a broken declaration would get wrong (row names, realms, the platform
 * gate, and the executor module reference), and every one of them is visible
 * without mounting anything.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EXECUTOR_MODULE,
  PRESET_ID,
  apply,
  inject,
  name,
  presetDefinition,
  warnOnLegacyDirectory,
} from '../lib/index.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))

/** The Candidate-registry rule this test mirrors: a row must name a plugin, and a group must hold rows. */
function rowProblem(rows, at = '') {
  if (!Array.isArray(rows)) return at === '' ? 'not a list' : `group ${at} holds no list`
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return 'row is not a map'
    if (typeof row.name !== 'string' || row.name === '') return 'row names no plugin'
    if (row.group === true) {
      const nested = rowProblem(row.config, `row ${row.name}`)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

test('the plugin declares itself as the preset registry consumer', () => {
  assert.equal(name, 'dsh-gitbash-preset')
  assert.deepEqual(inject, ['agentPresets'])
  assert.equal(PRESET_ID, 'minimal-gitbash')
})

test('the declared composition is a valid Cordis row list', () => {
  const definition = presetDefinition({ platform: 'win32', cwd: 'C:\\work' })
  assert.equal(rowProblem(definition.plugins), undefined)
  assert.equal(definition.id, 'minimal-gitbash')
  assert.equal(definition.order, 6)
  assert.match(definition.name, /Git Bash/)
  assert.match(definition.description, /Windows/)
})

test('the persona is the complete system prompt', () => {
  const persona = presetDefinition().plugins.find(row => row.id === 'persona')
  assert.equal(persona.name, '@deepseek-ai/dsh-persona')
  assert.equal(persona.config.complete, true)
  assert.equal(persona.config.includeRuntimeContext, false)
  assert.equal(typeof persona.config.prefix, 'string')
  assert.ok(persona.config.prefix.length > 0)
  // `prefix` is the current field name; `text` was removed and fails the mount.
  assert.equal(persona.config.text, undefined)
})

test('the shell provider and its consumer share one isolated realm', () => {
  const shell = presetDefinition({ platform: 'win32' }).plugins.find(row => row.id === 'gitbash-shell')
  assert.equal(shell.group, true)
  assert.deepEqual(shell.isolate, { shell: true })
  const executor = shell.config.find(row => row.id === 'gitbash-executor')
  const tool = shell.config.find(row => row.id === 'tool-bash')
  assert.equal(executor.name, EXECUTOR_MODULE)
  assert.equal(tool.name, '@deepseek-ai/dsh-tool-bash')
  assert.equal(tool.config.enableRunInBackground, false)
  // The executor consumes the host subprocess/sandbox services, so it must not
  // carry a realm of its own.
  assert.equal(executor.isolate, undefined)
})

test('the Git Bash group is gated to Windows', () => {
  const win = presetDefinition({ platform: 'win32' }).plugins.find(row => row.id === 'gitbash-shell')
  const posix = presetDefinition({ platform: 'linux' }).plugins.find(row => row.id === 'gitbash-shell')
  assert.equal(win.disabled, false)
  assert.equal(posix.disabled, true)
})

test('the filesystem realm carries the editor and honours the session workspace', () => {
  const filesystem = presetDefinition({ platform: 'win32', cwd: 'C:\\host', workspace: 'D:\\ws' })
    .plugins.find(row => row.id === 'filesystem')
  assert.deepEqual(filesystem.isolate, { fs: true })
  const local = filesystem.config.find(row => row.id === 'fs-local')
  const editor = filesystem.config.find(row => row.id === 'str-replace-editor')
  assert.equal(local.name, '@deepseek-ai/dsh-fs-local')
  assert.equal(local.config.cwd, 'D:\\ws')
  assert.equal(editor.name, '@deepseek-ai/dsh-tool-str-replace-editor')
  assert.equal(editor.config.maxOutputChars, 16000)
  // Without a session workspace the host working directory is used.
  assert.equal(presetDefinition({ cwd: 'C:\\host' }).plugins.at(-1).config[0].config.cwd, 'C:\\host')
})

test('the executor module is exported by this package', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  const subpath = `.${EXECUTOR_MODULE.slice('@icelily/dsh-gitbash-preset'.length)}`
  assert.equal(typeof manifest.exports[subpath], 'string')
  assert.match(manifest.exports[subpath], /gitbash-executor\.mjs$/)
  assert.match(manifest.engines.dsh, /^>=0\.2\./)
})

test('apply registers the definition once and disposes it with the effect', async () => {
  const registered = []
  const disposers = []
  const cleanups = []
  const ctx = {
    effect(callback, label) {
      assert.equal(label, 'agentPresets.register()')
      cleanups.push(callback())
      return () => {}
    },
    agentPresets: {
      register(definition) {
        registered.push(definition)
        return Promise.resolve(async () => { disposers.push(definition.id) })
      },
    },
  }
  apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'minimal-gitbash')
  assert.equal(rowProblem(registered[0].plugins), undefined)
  for (const cleanup of cleanups) await cleanup()
  assert.deepEqual(disposers, ['minimal-gitbash'])
})

test('a legacy directory preset is reported, an absent one is not', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-gitbash-preset-'))
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = home
    const seen = []
    assert.equal(warnOnLegacyDirectory({ warn: message => seen.push(message) }), false)
    assert.deepEqual(seen, [])
    await mkdir(join(home, '.agent-presets', 'minimal-gitbash'), { recursive: true })
    assert.equal(warnOnLegacyDirectory({ warn: message => seen.push(message) }), true)
    assert.equal(seen.length, 1)
    assert.match(seen[0], /\.agent-presets/)
    assert.match(seen[0], /ignored/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
