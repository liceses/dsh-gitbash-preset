/**
 * dsh-gitbash-preset: installs the `minimal-gitbash` agent preset on DSH 0.2.x.
 *
 * Why this plugin exists:
 *  - the shipped `minimal` preset's persistent PTY shell cannot start on
 *    Windows (`@deepseek-ai/dsh-subprocess-local` refuses win32 terminal
 *    inspection), and
 *  - `@deepseek-ai/dsh-bash-local` hardcodes `bash` from PATH, which a
 *    Windows machine does not provide.
 *
 * How it installs (0.2.x): a user preset is no longer a directory under
 * `${DSH_HOME}/.agent-presets/<id>/` — nothing reads that any more. A preset is
 * an `agentPresets.register()` declaration, which is what this plugin does from
 * its own Loader row (`cordis.patch.yml` inserts `@icelily/dsh-gitbash-preset`).
 * The declaration's child rows resolve against the *profile* base URL, so the
 * shell executor is referenced by this package's subpath export
 * (`@icelily/dsh-gitbash-preset/executor`) rather than a file path.
 *
 * Sandbox note: the MSYS runtime cannot initialize inside the Windows restricted-
 * token sandbox, so the executor gates every command on the danger-full-access
 * policy — switch the session to full access, or let the model retry a single
 * command with `sandbox_permissions: "danger-full-access"` + justification.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-gitbash-preset'

/** The preset registry this row declares into. */
export const inject = ['agentPresets']

/** Preset identity, also the roster id. */
export const PRESET_ID = 'minimal-gitbash'

/** Package subpath of the shell executor row (resolved from the profile base). */
export const EXECUTOR_MODULE = '@icelily/dsh-gitbash-preset/executor'

/**
 * The declaration registered for `minimal-gitbash`.
 *
 * Pure in its inputs so the composition can be asserted without a runtime: the
 * only environmental decisions are the platform gate on the Git Bash group and
 * the workspace directory handed to the filesystem.
 *
 * @param options - platform, working directory, and session workspace override.
 * @returns an `agentPresets.register()` definition.
 */
export function presetDefinition(options = {}) {
  const platform = options.platform ?? process.platform
  const cwd = options.cwd ?? process.cwd()
  const workspace = options.workspace ?? undefined
  return {
    id: PRESET_ID,
    name: '极简模式 (Git Bash)',
    description: '极简模式的 Windows 变体：bash 调用映射到 Git for Windows 的 bash（MSYS），需在"完全访问"沙箱模式或经 sandbox_permissions 单次升级后使用。',
    order: 6,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          // The persona is the complete system prompt: global identity, tool
          // guidance, and later assembly listeners cannot add prompt text.
          prefix: 'You are a helpful software engineer assistant.',
          complete: true,
          includeRuntimeContext: false,
        },
      },
      {
        id: 'gitbash-shell',
        name: 'cordis:group',
        group: true,
        // The executor publishes `shell`, so provider and consumer share one
        // entry-local realm; a preset service outside a realm fails the mount.
        isolate: { shell: true },
        disabled: platform !== 'win32',
        config: [
          {
            id: 'gitbash-executor',
            name: EXECUTOR_MODULE,
            config: {
              // shellPath omitted: the executor probes GIT_BASH, the standard
              // install roots, then every real bash.exe on PATH.
              timeoutMs: 120000,
              maxTimeoutMs: 600000,
              maxOutputBytes: 64000,
              maxSpillBytes: 67108864,
              graceMs: 3000,
            },
          },
          {
            id: 'tool-bash',
            name: '@deepseek-ai/dsh-tool-bash',
            config: { enableRunInBackground: false },
          },
        ],
      },
      {
        id: 'filesystem',
        name: 'cordis:group',
        group: true,
        // `fs-local` publishes `fs` for the editor in the same realm.
        isolate: { fs: true },
        config: [
          {
            id: 'fs-local',
            name: '@deepseek-ai/dsh-fs-local',
            config: { cwd: workspace ?? cwd },
          },
          {
            id: 'str-replace-editor',
            name: '@deepseek-ai/dsh-tool-str-replace-editor',
            config: { maxOutputChars: 16000 },
          },
        ],
      },
    ],
  }
}

/** `${DSH_HOME:-~/.dsh}` without assuming a resolved home. */
function dshHome() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/**
 * Warn once about a legacy directory preset.
 *
 * Before declaration rows the plugin copied its files into
 * `${DSH_HOME}/.agent-presets/<id>/`; that directory is ignored now, so an
 * upgraded install silently keeps dead files next to a working declaration.
 * @param logger - the sink used for the notice.
 */
export function warnOnLegacyDirectory(logger = console) {
  const legacy = join(dshHome(), '.agent-presets', PRESET_ID)
  if (!existsSync(legacy)) return false
  logger.warn?.(
    `[${name}] ${legacy} is a pre-0.2.0 directory preset and is ignored by this DSH version; `
    + 'the preset is declared by the plugin row instead. Delete that directory.',
  )
  return true
}

/**
 * Declare the preset for this session's registry.
 * @param ctx - an agent-scope context; an unscoped one has no preset registry.
 */
export function apply(ctx) {
  ctx.effect(() => {
    let disposed = false
    let unregister
    ctx.agentPresets.register(presetDefinition({
      cwd: process.cwd(),
      workspace: process.env.DSH_CWD,
    })).then((dispose) => {
      if (disposed) {
        void dispose().catch(() => {})
        return
      }
      unregister = dispose
    }, (error) => {
      console.error(`[${name}] failed to declare ${PRESET_ID}: ${error?.message ?? String(error)}`)
    })
    warnOnLegacyDirectory()
    return async () => {
      disposed = true
      if (unregister !== undefined) await unregister()
    }
  }, 'agentPresets.register()')
}
