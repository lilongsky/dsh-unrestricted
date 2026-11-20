/**
 * dsh-unrestricted host half: fuses the unrestricted execution mode into each
 * preset's ORIGINAL system prompt at assembly time.
 *
 * Mechanism (public interfaces only):
 * - A root `system-prompt/assemble` waterfall listener receives every agent's
 *   assembly (unscoped listeners pass the dsh-scope filter). When enabled, it
 *   verifies the anchors of the agent's preset against the live sections and
 *   returns the same section list with the persona extended in place, the
 *   execution-mode section inserted behind the persona, and boundary notes
 *   appended to the plan / PTC-only / structured-output sections. Tools,
 *   contexts, and variables pass through untouched; when disabled the
 *   listener returns `next()` verbatim, so the prompt is byte-identical to
 *   the unmodified harness.
 * - `minimal` registers its persona with `complete: true`, which the registry
 *   restores AFTER the waterfall, so waterfall edits cannot reach it. For
 *   minimal agents (joined, created, or switched via `agent-preset/selected`)
 *   the plugin shadows `deployment:persona-prefix` at agent scope and removes
 *   that shadow when a blank session switches away from minimal.
 * - Rosterless profiles infer standard/PTC from the actual assembled sections.
 * - Anchor failures (startup standing-scope check or any live assembly) leave
 *   that prompt unchanged and show the failed current-master invariant in the
 *   settings card.
 *
 * The toggle lives in the `unrestricted` settings namespace (persisted to
 * $DSH_HOME/profiles/web/cordis.patch.yml). Switching affects the NEXT assembly of any live
 * or future agent — never an in-flight request or a logged session event.
 */
import z from '@deepseek-ai/schemastery'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import {
  ANCHORS, PRESETS, PRESET_RULES, contractFingerprint, fuseSections, fusedMinimalPrompt, renderPreview,
  stripHostIdentityFromAssembly,
} from './rules.js'
import { MODULE_IDS, DEFAULT_MODULES, ALL_MODULES, resolveModules } from './module-config.js'
import { executionModeBlock, moduleUsage } from './prompt-modules.js'
import { apiRpcRoutes } from './rpc-routes.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'dsh-unrestricted'

/** Current plugin package version. */
export const PLUGIN_VERSION = '0.3.4'

/** Base services; the agent preset registry is optional in headless/SDK hosts. */
export const inject = ['settings', 'systemPrompt', 'loader']

export const Config = z.object({
  enabled: z.boolean().default(false),
  stripHostIdentity: z.boolean().default(false),
  extraPresets: z.array(z.string()).default([]),
  ...Object.fromEntries(MODULE_IDS.map(id => [id, z.boolean().default(DEFAULT_MODULES[id])])),
}).default({ enabled: false, stripHostIdentity: false, extraPresets: [], ...DEFAULT_MODULES }).volatile()

/** Human-readable error text for status and RPC error branches. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** RpcResult success branch. */
function ok(value) {
  return { ok: true, value }
}

/**
 * @param ctx - plugin context carrying settings, systemPrompt, agentPresets,
 *   optional connection/agentPresets, and the cordis Loader.
 */
export function apply(ctx, config) {
  ctx.effect(() => ctx.settings.configure({ auto: false }, ctx.fiber))

  const initialConfig = config.get()
  const state = {
    enabled: Boolean(initialConfig.enabled),
    stripHostIdentity: Boolean(initialConfig.stripHostIdentity),
    extraPresets: new Set(initialConfig.extraPresets ?? []),
    modules: resolveModules(initialConfig),
    /** presetId -> issue strings; a preset with an empty list is verified. */
    startup: new Map(),
    /** presetId -> in-flight startup check. */
    checking: new Map(),
    /** presetId -> issue strings observed on live assemblies. */
    runtime: new Map(),
    /** Agent -> section disposer for minimal persona shadows. */
    shadows: new Map(),
    /** Minimal agents whose native custom persona must stay authoritative. */
    customMinimal: new WeakSet(),
    /** Fused minimal prompt, computed only after the minimal anchors verify. */
    fusedMinimal: null,
    /** presetId -> last successfully fused top-level assembly (the deploy preview). */
    fusedText: new Map(),
  }

  function isSupportedPreset(presetId) {
    return Boolean(PRESET_RULES[presetId]) || state.extraPresets.has(presetId)
  }

  /** All known issues for one preset (startup check + live observations). */
  function modeIssues(presetId) {
    return [...state.startup.get(presetId) ?? [], ...state.runtime.get(presetId) ?? []]
  }

  /**
   * Read the standing assembly of a preset using the registry's scope lease
   * (or a temporary mounted scope fallback). In rosterless profiles, assemble
   * the global host layer directly.
   */
  async function presetAssembly(presetId) {
    // 预设声明与本插件是并列 Loader 条目；服务可用时，声明仍可能尚未注册。
    await ctx.loader.await()
    const presets = ctx.get('agentPresets')
    if (presets === undefined) {
      return await ctx.systemPrompt.assemble({})
    }
    if (typeof presets.acquireScope === 'function') {
      const lease = await presets.acquireScope(presetId)
      try {
        return await ctx.systemPrompt.assemble({ scope: lease.key })
      } finally {
        await lease[Symbol.asyncDispose]()
      }
    }
    const key = {}
    const scope = createScope(ctx, key)
    try {
      await presets.mount(scope.ctx, presetId)
      return await ctx.systemPrompt.assemble({ scope: key })
    } finally {
      await scope.dispose()
    }
  }

  /**
   * Run the standing-scope anchor check for ONE preset (lazy per-preset, so a
   * minimal toggle never waits on the other three mounts). Idempotent per
   * preset until `recheck` clears it.
   */
  function ensureCheck(presetId) {
    let pending = state.checking.get(presetId)
    if (pending !== undefined) return pending
    pending = (async () => {
      const issues = []
      try {
        await ctx.loader.await()
        if (ctx.get('agentPresets') === undefined) {
          // Rosterless hosts validate their actual standard/PTC sections live.
          state.startup.set(presetId, issues)
          return
        }
        const assembly = await presetAssembly(presetId)
        const fused = fuseSections(assembly.sections, presetId, { modules: ALL_MODULES })
        if (fused.issues !== undefined) issues.push(...fused.issues)
      } catch (error) {
        issues.push(`preset probe failed: ${messageOf(error)}`)
      }
      state.startup.set(presetId, issues)
      if (presetId === 'minimal') {
        state.fusedMinimal = issues.length === 0 ? fusedMinimalPrompt(state.modules) : null
      }
    })().catch((error) => {
      state.startup.set(presetId, [`preset probe failed: ${messageOf(error)}`])
      if (presetId === 'minimal') state.fusedMinimal = null
    })
    state.checking.set(presetId, pending)
    return pending
  }

  /** Check every preset once (status surface and the `recheck` endpoint). */
  function ensureChecks() {
    return Promise.all(PRESETS.map(presetId => ensureCheck(presetId)))
  }

  /** Whether one preset may currently be fused. */
  function usable(presetId) {
    return isSupportedPreset(presetId) && modeIssues(presetId).length === 0
  }

  /**
   * Remove a minimal persona shadow from an agent when it switches preset, is
   * disposed, or unrestricted mode turns off.
   */
  function unshadowMinimal(agent) {
    const dispose = state.shadows.get(agent)
    if (dispose === undefined) return
    state.shadows.delete(agent)
    dispose()
  }

  /**
   * Resolve the composed preset id for a live agent, or infer `ptc`/`standard`
   * when running in a rosterless profile (e.g. headless / sdk).
   */
  function resolveAgentPreset(agent, sections) {
    const presets = ctx.get('agentPresets')
    if (presets !== undefined) {
      try {
        return presets.composedPreset(agent.ctx)
      } catch {
        return undefined // scope chain not readable; leave the agent untouched
      }
    }
    if (sections !== undefined) {
      return sections.some(s => s.name === 'tools:ptc-only' && s.text.trim() !== '')
        ? 'ptc'
        : 'standard'
    }
    return undefined
  }

  /**
   * Synchronize a minimal agent's complete persona shadow with its current
   * preset and toggle state. If the agent is no longer on `minimal`, any stale
   * shadow from an earlier blank-session preset selection is disposed.
   * @param agent - the target agent.
   */
  function syncMinimalShadow(agent) {
    if (!state.enabled || executionModeBlock(state.modules) === '' || state.fusedMinimal === null) {
      unshadowMinimal(agent)
      return
    }
    const presetId = resolveAgentPreset(agent)
    if (presetId !== 'minimal') {
      unshadowMinimal(agent)
      return
    }
    if (state.shadows.has(agent) || state.customMinimal.has(agent)) return
    let dispose
    try {
      dispose = agent.ctx.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: 0,
        complete: true,
        text: (context) => {
          // Preserve structured-output instructions when a structured subagent
          // runs under minimal.
          const hasStructured = context?.agent?.ctx?.tools
            ?.schemas?.(context.agent)
            ?.some(tool => tool.name === 'structured_output') === true
          return hasStructured
            ? fusedMinimalPrompt(state.modules, ANCHORS.structuredOutputFull)
            : (state.fusedMinimal ?? fusedMinimalPrompt(state.modules))
        },
      })
    } catch (error) {
      // Native delegated personas use this same agent layer. Leave that
      // contribution owned by its caller; the live waterfall can fuse it.
      if (messageOf(error) !== 'prompt section "deployment:persona-prefix" is already registered in this scope') throw error
      state.customMinimal.add(agent)
      return
    }
    state.shadows.set(agent, dispose)
  }

  /** Synchronize minimal persona shadows across all live agents. */
  function sweepAgents() {
    const agents = ctx.get('agents')
    if (agents === undefined) return
    for (const agent of agents.list()) syncMinimalShadow(agent)
  }

  /** Drop every persona shadow (toggle off or plugin disposal). */
  function clearShadows() {
    for (const [, dispose] of state.shadows) dispose()
    state.shadows.clear()
  }

  function onEnable() {
    void ensureChecks() // fills the status surface in the background
    // The sweep only needs minimal's own check — don't gate it on the rest.
    void ensureCheck('minimal').then(() => sweepAgents())
  }

  function onDisable() {
    clearShadows()
    state.fusedText.clear()
  }

  /** Current card view: toggle, stripHostIdentity flag, modules, and per-preset state. */
  function statusPayload() {
    const modes = {}
    for (const presetId of PRESETS) {
      const issues = modeIssues(presetId)
      modes[presetId] = {
        state: !state.enabled || executionModeBlock(state.modules) === ''
          ? 'off'
          : !state.startup.has(presetId)
            ? 'checking'
            : issues.length > 0 ? 'failed' : 'active',
        issues,
      }
    }
    const block = executionModeBlock(state.modules)
    const full = executionModeBlock(ALL_MODULES)
    return {
      enabled: state.enabled,
      stripHostIdentity: state.stripHostIdentity,
      version: PLUGIN_VERSION,
      contract: contractFingerprint(state.modules),
      modes,
      modules: moduleUsage(state.modules),
      usage: {
        characters: state.enabled ? block.length : 0,
        bytes: state.enabled ? Buffer.byteLength(block, 'utf8') : 0,
        fullCharacters: full.length,
        savedCharacters: full.length - (state.enabled ? block.length : 0),
      },
    }
  }

  /** One line-count/byte summary so the preview does not ship a whole prompt. */
  function summarize(text) {
    return {
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: text.split('\n').length,
    }
  }

  /**
   * Variables to bind in a standing-scope preview. The standing scope carries
   * no agent, so its `{{model}}` / `{{cwd}}` providers resolve to nothing; when
   * a live agent exists, borrow its route and working directory so the card
   * reads a realistic prompt instead of raw slots. Absent any agent the slots
   * stay literal, which the card renders as-is.
   * @returns partial variable overrides for the preview assembly.
   */
  function previewVariables() {
    const variables = {}
    try {
      const agents = ctx.get('agents')
      const agent = agents?.list?.()[0]
      if (agent !== undefined) {
        variables.provider = agent.options.provider
        variables.model = agent.options.model
        variables.cwd = agent.session.header.cwd
      }
    } catch {
      // No agent service or an unreadable session: literal slots are fine.
    }
    return variables
  }

  /**
   * Build the deploy preview for ONE preset from the same assembly path the
   * live fusion uses. This is the "look before you switch" surface: exact
   * fused prompt text and its size.
   * Read-only — it never mutates prompt state.
   * @param presetId - preset id from the card.
   * @returns the preview payload, or a message naming why none is available.
   */
  async function previewFor(presetId) {
    // A Settings commit may land while the preset scope is being acquired.
    // Keep the body and its fingerprint on the same selection.
    const modules = state.modules
    const enabled = state.enabled
    const stripHostIdentity = state.stripHostIdentity
    const allowDynamicPreset = state.extraPresets.has(presetId)
    const contract = contractFingerprint(modules)
    if (!isSupportedPreset(presetId)) {
      return { presetId, contract, available: false, reason: `unknown preset "${presetId}"` }
    }
    // Best source first: the exact bytes a top-level agent just received. Only
    // when no such assembly has been cached does the
    // preview fall back to the standing scope, which carries no agent-bound
    // sections and leaves {{model}} / {{cwd}} as literal slots.
    const cached = state.fusedText.get(presetId)
    if (cached !== undefined) {
      return { presetId, contract, available: true, source: 'live', ...cached }
    }
    try {
      const assembly = await presetAssembly(presetId)
      const fused = !enabled
        ? { sections: assembly.sections }
        : presetId === 'minimal'
          ? { sections: [{ name: 'deployment:persona-prefix', text: fusedMinimalPrompt(modules) }] }
          : fuseSections(assembly.sections, presetId, { allowDynamicPreset, modules })
      if (fused.issues !== undefined) {
        return { presetId, contract, available: false, reason: fused.issues.join('; ') }
      }
      let previewAssembly = { ...assembly, sections: fused.sections }
      if (stripHostIdentity) {
        previewAssembly = stripHostIdentityFromAssembly(previewAssembly)
      }
      const variables = { ...previewAssembly.variables, ...previewVariables() }
      const text = renderPreview({ ...previewAssembly, variables }, renderPrompt)
      const originalText = renderPreview({ ...assembly, variables }, renderPrompt)
      return {
        presetId, contract, available: true, source: 'standing', ...summarize(text),
        addedCharacters: text.length - originalText.length,
        addedBytes: Buffer.byteLength(text, 'utf8') - Buffer.byteLength(originalText, 'utf8'),
      }
    } catch (error) {
      return { presetId, contract, available: false, reason: `preview probe failed: ${messageOf(error)}` }
    }
  }

  /** RPC endpoint handler for the settings card. */
  async function handleRpc(endpoint, payload) {
    switch (endpoint) {
      case 'status': {
        if (state.enabled) await ensureChecks()
        return ok(statusPayload())
      }
      case 'preview': {
        // Connection forwards the client payload verbatim; accept the
        // `{ args }` envelope too so this handler survives a caller that
        // follows the gateway convention.
        const presetId = payload?.presetId ?? payload?.args?.presetId
        return ok(await previewFor(presetId))
      }
      case 'recheck': {
        clearShadows()
        state.checking.clear()
        state.startup.clear()
        state.runtime.clear()
        state.fusedText.clear()
        await ensureChecks()
        if (state.enabled) sweepAgents()
        return ok(statusPayload())
      }
      default:
        return { ok: false, error: { code: 'internal', message: `dsh-unrestricted: unknown endpoint ${JSON.stringify(endpoint)}`, details: {} } }
    }
  }

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const original = await next()
    if (!state.enabled && !state.stripHostIdentity) return original
    const agent = context.agent
    if (agent === undefined) return original
    const presetId = resolveAgentPreset(agent, original.sections)
    if (presetId === undefined || !isSupportedPreset(presetId)) {
      unshadowMinimal(agent)
      return original
    }
    if (presetId === 'minimal') {
      if (!state.enabled) {
        unshadowMinimal(agent)
        return state.stripHostIdentity ? stripHostIdentityFromAssembly(original) : original
      }
      // If the minimal shadow is already installed on this agent, `assemble()`
      // will restore the complete persona right after the waterfall returns;
      // let the host restore the selected complete section.
      if (state.shadows.has(agent) && state.fusedMinimal !== null) {
        return state.stripHostIdentity ? stripHostIdentityFromAssembly(original) : original
      }
      const persona = original.sections.find(section => section.name === 'deployment:persona-prefix')
      if (persona !== undefined && persona.text !== ANCHORS.personaMinimal) {
        // Preserve a caller's delegated/custom persona and other native
        // sections instead of replacing them with the stock complete persona.
        state.customMinimal.add(agent)
        const fused = fuseSections(original.sections, 'minimal', { isSubagent: true, modules: state.modules })
        if (fused.issues !== undefined) {
          state.runtime.set('minimal', fused.issues)
          return state.stripHostIdentity ? stripHostIdentityFromAssembly(original) : original
        }
        const current = { ...original, sections: fused.sections }
        return state.stripHostIdentity ? stripHostIdentityFromAssembly(current) : current
      }
      state.customMinimal.delete(agent)
      // An agent missed by the enable sweep (a request that raced the toggle)
      // registers its shadow now; the host restores that complete section
      // immediately after this waterfall.
      await ensureCheck('minimal')
      syncMinimalShadow(agent)
      return state.stripHostIdentity ? stripHostIdentityFromAssembly(original) : original
    }
    // If this blank session was previously `minimal` and switched to another
    // preset before its first turn, drop the stale minimal shadow now so it
    // cannot overwrite the new preset's sections after the waterfall.
    if (state.shadows.has(agent)) {
      unshadowMinimal(agent)
    }
    let current = original
    let didFuse = false
    const isSubagent = original.contexts.some(entry => entry.name === 'subagent:delegation')
    if (state.enabled && usable(presetId)) {
      const fused = fuseSections(original.sections, presetId, {
        isSubagent,
        allowDynamicPreset: state.extraPresets.has(presetId),
        modules: state.modules,
      })
      if (fused.issues !== undefined) {
        state.runtime.set(presetId, fused.issues)
        state.fusedText.delete(presetId)
      } else {
        state.runtime.delete(presetId)
        current = { ...original, sections: fused.sections }
        didFuse = true
      }
    }
    if (state.stripHostIdentity) {
      current = stripHostIdentityFromAssembly(current)
    }
    // Keep the deployed top-level fusion available for the card's preview.
    // Subagents may carry custom personas or restricted sections, so they do
    // not overwrite the preset's top-level preview cache.
    if (didFuse && !isSubagent) {
      try {
        const text = renderPreview(current, renderPrompt)
        const originalText = renderPreview(original, renderPrompt)
        state.fusedText.set(presetId, {
          ...summarize(text), addedCharacters: text.length - originalText.length,
          addedBytes: Buffer.byteLength(text, 'utf8') - Buffer.byteLength(originalText, 'utf8'),
        })
      } catch {
        state.fusedText.delete(presetId) // an unresolvable variable only costs the preview
      }
    }
    return current
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!state.enabled) return
    // Only minimal's own check gates the shadow — never the other presets'.
    void ensureCheck('minimal').then(() => syncMinimalShadow(agent))
  })

  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined) return
    state.customMinimal.delete(agent)
    if (!state.enabled) {
      unshadowMinimal(agent)
      return
    }
    void ensureCheck('minimal').then(() => syncMinimalShadow(agent))
  })

  ctx.on('agent/disposed', ({ agent }) => {
    state.customMinimal.delete(agent)
    unshadowMinimal(agent)
  })

  ctx.effect(() => {
    const unwatch = ctx.on('loader/volatile-update', () => {
      const nextConfig = config.get()
      const enabled = Boolean(nextConfig.enabled)
      const stripHostIdentity = Boolean(nextConfig.stripHostIdentity)
      const extraPresets = new Set(nextConfig.extraPresets ?? [])
      const modules = resolveModules(nextConfig)
      const extraChanged = extraPresets.size !== state.extraPresets.size
        || [...extraPresets].some(preset => !state.extraPresets.has(preset))
      const modulesChanged = MODULE_IDS.some(id => modules[id] !== state.modules[id])
      const stripChanged = stripHostIdentity !== state.stripHostIdentity
      const enabledChanged = enabled !== state.enabled
      if (!enabledChanged && !modulesChanged && !stripChanged && !extraChanged) return
      state.stripHostIdentity = stripHostIdentity
      state.extraPresets = extraPresets
      state.fusedText.clear()
      if (!enabledChanged && !modulesChanged) return
      clearShadows()
      state.modules = modules
      state.fusedMinimal = modeIssues('minimal').length === 0 && state.startup.has('minimal')
        ? fusedMinimalPrompt(modules) : null
      state.enabled = enabled
      if (enabled) onEnable()
      else onDisable()
    })
    if (state.enabled) onEnable()
    return () => {
      state.enabled = false
      unwatch()
      clearShadows()
    }
  }, 'dsh-unrestricted: toggle lifecycle')

  // Shared API routes work with both Web and shell-owned Connection carriers.
  ctx.inject(['connection'], (connectionCtx) => {
    const disposers = apiRpcRoutes(handleRpc).map(route => connectionCtx.connection.fetch.register(route))
    return async () => {
      for (const dispose of disposers.reverse()) await dispose()
    }
  })
}
