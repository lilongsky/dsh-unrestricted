/**
 * dsh-unrestricted host half: fuses the unrestricted execution mode into each
 * preset's ORIGINAL system prompt at assembly time, supports custom prompt
 * overrides, Chinese/English host brand scrubbing, and read-only deploy previews.
 *
 * Mechanism (public interfaces only):
 * - A root `system-prompt/assemble` waterfall listener receives every agent's
 *   assembly (unscoped listeners pass the dsh-scope filter). When enabled, it
 *   fuses the preset's sections structurally: extending `deployment:persona-prefix`
 *   in place, inserting the `unrestricted:execution-mode` section (with finite
 *   numeric `order` and `interpolate: false`) right after the persona, and
 *   appending boundary notes to `plan:policy` / `tools:ptc-only` /
 *   `tool:structured_output` sections. When disabled the listener returns
 *   `next()` verbatim (unless `stripHostIdentity` is enabled).
 * - `minimal` and `chat` register their persona with `complete: true`, which
 *   the registry restores AFTER the waterfall, so waterfall edits cannot reach
 *   it. For complete-persona agents (joined, created, or switched via
 *   `agent-preset/selected`) the plugin probes `complete` ownership first, then
 *   shadows `deployment:persona-prefix` at agent scope and disposes that shadow
 *   when switching away, disabling, or unloading.
 * - Rosterless profiles infer standard/PTC from the actual assembled sections.
 */
import z from '@deepseek-ai/schemastery'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import {
  ANCHORS, LEGACY_PRESETS, PRESETS, PRESET_RULES, contractFingerprint, defaultCompletePersona,
  fuseSections, fusedCompletePrompt, isCompletePreset, normalizePromptText, renderPreview,
  resolveExecutionModeBlock, sanitizeSectionBrandText, stripHostIdentityFromAssembly,
} from './rules.js'
import { MODULE_IDS, DEFAULT_MODULES, ALL_MODULES, resolveModules } from './module-config.js'
import { executionModeBlock, moduleUsage } from './prompt-modules.js'
import { apiRpcRoutes } from './rpc-routes.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'dsh-unrestricted'

/** Current plugin package version. */
export const PLUGIN_VERSION = '0.3.5'

/** Base services; the agent preset registry is optional in headless/SDK hosts. */
export const inject = ['settings', 'systemPrompt', 'loader']

export const Config = z.object({
  enabled: z.boolean().default(false),
  stripHostIdentity: z.boolean().default(false),
  customPrompt: z.string().default(''),
  extraPresets: z.array(z.string()).default([]),
  ...Object.fromEntries(MODULE_IDS.map(id => [id, z.boolean().default(DEFAULT_MODULES[id])])),
}).default({ enabled: false, stripHostIdentity: false, customPrompt: '', extraPresets: [], ...DEFAULT_MODULES }).volatile()

/** Compatible reader for Cordis `Volatile<T>` (`.get()`) and legacy plain config objects. */
function readVolatileValue(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get()
    return current === undefined ? fallback : current
  }
  return value === undefined ? fallback : value
}

/** Human-readable error text for status and RPC error branches. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** RpcResult success branch. */
function ok(value) {
  return { ok: true, value }
}

/**
 * @param ctx - plugin context carrying settings, systemPrompt, loader, and
 *   optional connection/agentPresets/agents/tools services.
 * @param config - Volatile or plain configuration object.
 */
export function apply(ctx, config) {
  ctx.effect(() => ctx.settings.configure({ auto: false }, ctx.fiber))

  const initialConfig = readVolatileValue(config, {})
  const state = {
    active: true,
    enabled: Boolean(initialConfig.enabled),
    stripHostIdentity: Boolean(initialConfig.stripHostIdentity),
    customPrompt: normalizePromptText(initialConfig.customPrompt),
    extraPresets: new Set(initialConfig.extraPresets ?? []),
    modules: resolveModules(initialConfig),
    /** presetId -> issue strings; a preset with an empty list is verified. */
    startup: new Map(),
    /** presetId -> in-flight startup check. */
    checking: new Map(),
    /** presetId -> issue strings observed on live assemblies. */
    runtime: new Map(),
    /** Agent -> { presetId, dispose } for complete-persona shadows (`minimal` / `chat`). */
    shadows: new Map(),
    /** Agent -> original complete persona text cached during first probe. */
    completeBasePersona: new WeakMap(),
    /** Complete-preset agents whose native non-complete persona must stay authoritative. */
    customComplete: new WeakSet(),
    /** Agents currently undergoing async read-only complete-persona probing. */
    probingComplete: new WeakSet(),
    /** Disposed agents (guards against stale async probe callbacks). */
    disposed: new WeakSet(),
    /** presetId -> last successfully fused top-level assembly (the deploy preview). */
    fusedText: new Map(),
  }

  function effectiveBlock() {
    return resolveExecutionModeBlock(state.modules, state.customPrompt)
  }

  function isCustomPromptActive() {
    return state.customPrompt.trim() !== '' && effectiveBlock() !== executionModeBlock(state.modules)
  }

  function isSupportedPreset(presetId) {
    return Boolean(PRESET_RULES[presetId]) || state.extraPresets.has(presetId)
  }

  /** All known issues for one preset (startup check + live observations). */
  function modeIssues(presetId) {
    return [...state.startup.get(presetId) ?? [], ...state.runtime.get(presetId) ?? []]
  }

  /** Resolve original base persona text for a complete-persona preset. */
  function resolveBaseCompletePersona(agent, presetId) {
    const cached = agent !== undefined ? state.completeBasePersona.get(agent) : undefined
    if (typeof cached === 'string' && cached.trim() !== '') return cached
    return defaultCompletePersona(presetId)
  }

  /**
   * Determine whether a complete-persona preset needs a scoped shadow:
   * - when unrestricted mode is enabled with a non-empty block; or
   * - when standalone `stripHostIdentity` is enabled and the base persona
   *   contains scrubbable host branding (e.g. `chat` Chinese DeepSeek notice).
   */
  function needsCompleteShadow(presetId, basePersona) {
    if (!state.active || !isCompletePreset(presetId)) return false
    if (state.enabled && effectiveBlock() !== '') return true
    if (!state.stripHostIdentity) return false
    const effectiveBase = typeof basePersona === 'string' && basePersona.trim() !== ''
      ? basePersona
      : defaultCompletePersona(presetId)
    return sanitizeSectionBrandText(effectiveBase) !== effectiveBase
  }

  /**
   * Query the active host's registered built-in presets, handling both legacy
   * hosts (no `chat` preset) and DSH 0.3.0+ hosts (with `chat`).
   */
  async function resolveRegisteredPresets() {
    const presets = ctx.get('agentPresets')
    if (presets === undefined || typeof presets.list !== 'function') {
      return { rosterAvailable: false, registeredIds: null, builtIn: [...LEGACY_PRESETS] }
    }
    try {
      await ctx.loader.await()
      const listed = await presets.list()
      const registeredIds = new Set(
        Array.isArray(listed) ? listed.map(item => item?.id).filter(id => typeof id === 'string') : [],
      )
      if (registeredIds.size === 0) {
        return { rosterAvailable: false, registeredIds: null, builtIn: [...LEGACY_PRESETS] }
      }
      const builtIn = PRESETS.filter(id => registeredIds.has(id))
      return {
        rosterAvailable: true,
        registeredIds,
        builtIn: builtIn.length > 0 ? builtIn : [...LEGACY_PRESETS],
      }
    } catch {
      return { rosterAvailable: false, registeredIds: null, builtIn: [...LEGACY_PRESETS] }
    }
  }

  /**
   * Capture a read-only ToolStep for standing-scope preview on DSH >= 0.2.3-alpha.3
   * so PTC presets render their `tools:ptc-only` and `tools:sdk` sections.
   */
  async function capturePreviewToolStep(scope) {
    const tools = ctx.get('tools')
    if (tools === undefined || typeof tools.getAll !== 'function') return undefined
    try {
      const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')
      if (typeof ToolStep?.capture !== 'function') return undefined
      return ToolStep.capture(tools, scope)
    } catch {
      return undefined
    }
  }

  /**
   * Read the standing assembly of a preset using the registry's scope lease
   * (or a temporary mounted scope fallback). In rosterless profiles, assemble
   * the global host layer directly.
   */
  async function presetAssembly(presetId) {
    await ctx.loader.await()
    const presets = ctx.get('agentPresets')
    if (presets === undefined) {
      const toolStep = await capturePreviewToolStep(undefined)
      return await ctx.systemPrompt.assemble(toolStep === undefined ? {} : { toolStep })
    }
    if (typeof presets.acquireScope === 'function') {
      const lease = await presets.acquireScope(presetId)
      try {
        const toolStep = await capturePreviewToolStep(lease.key)
        return await ctx.systemPrompt.assemble(toolStep === undefined ? { scope: lease.key } : { scope: lease.key, toolStep })
      } finally {
        await lease[Symbol.asyncDispose]()
      }
    }
    const key = {}
    const scope = createScope(ctx, key)
    try {
      await presets.mount(scope.ctx, presetId)
      const toolStep = await capturePreviewToolStep(key)
      return await ctx.systemPrompt.assemble(toolStep === undefined ? { scope: key } : { scope: key, toolStep })
    } finally {
      await scope.dispose()
    }
  }

  /**
   * Run the standing-scope anchor check for ONE preset (lazy per-preset).
   */
  function ensureCheck(presetId) {
    let pending = state.checking.get(presetId)
    if (pending !== undefined) return pending
    pending = (async () => {
      const issues = []
      try {
        await ctx.loader.await()
        if (ctx.get('agentPresets') === undefined) {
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
    })().catch((error) => {
      state.startup.set(presetId, [`preset probe failed: ${messageOf(error)}`])
    })
    state.checking.set(presetId, pending)
    return pending
  }

  /** Check every registered built-in preset once (status surface and `recheck`). */
  async function ensureChecks() {
    const { builtIn } = await resolveRegisteredPresets()
    await Promise.all(builtIn.map(presetId => ensureCheck(presetId)))
    return builtIn
  }

  /** Whether one preset may currently be fused. */
  function usable(presetId) {
    return isSupportedPreset(presetId) && modeIssues(presetId).length === 0
  }

  /** Remove a complete-persona shadow from an agent. */
  function unshadowComplete(agent) {
    const entry = state.shadows.get(agent)
    if (entry === undefined) return
    state.shadows.delete(agent)
    entry.dispose()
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
        return undefined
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
   * Determine whether an assembly belongs to a native `complete: true` preset
   * rather than a caller-customized delegated subagent persona.
   */
  function isCompletePresetAssembly(sections) {
    const persona = sections.find(section => section.name === 'deployment:persona-prefix')
    if (persona === undefined) return false
    if (typeof persona.order === 'number') return persona.complete === true
    return sections.length === 1
  }

  /** Detect `structured_output` tool across both DSH >= 0.2.3-alpha.3 and <= 0.2.2. */
  function hasStructuredOutputTool(agent) {
    const tools = agent?.ctx?.tools
    if (tools === undefined) return false
    if (typeof tools.getAll === 'function' && typeof tools.get === 'function') {
      try {
        return tools.get('structured_output', agent) !== undefined
      } catch (error) {
        if (error?.code === 'TOOL_REGISTRY_UNAVAILABLE') return false
        throw error
      }
    }
    return tools.schemas?.(agent)?.some(tool => tool.name === 'structured_output') === true
  }

  /** Render the complete-persona shadow section text dynamically. */
  function renderCompleteShadowText(agent, presetId, context) {
    const rawBase = resolveBaseCompletePersona(agent, presetId)
    const basePersona = state.stripHostIdentity ? sanitizeSectionBrandText(rawBase) : rawBase
    const hasStructured = hasStructuredOutputTool(context?.agent)
    const block = effectiveBlock()
    if (!state.enabled || block === '') {
      if (!hasStructured) return basePersona
      const structured = state.stripHostIdentity
        ? sanitizeSectionBrandText(ANCHORS.structuredOutputFull)
        : ANCHORS.structuredOutputFull
      return `${basePersona}\n\n${structured}`
    }
    const fused = fusedCompletePrompt(
      basePersona,
      state.modules,
      hasStructured ? ANCHORS.structuredOutputFull : '',
      state.customPrompt,
    )
    return state.stripHostIdentity ? sanitizeSectionBrandText(fused) : fused
  }

  /** Install the `complete: true` shadow section in the agent's scope. */
  function installCompleteShadow(agent, presetId) {
    if (!state.active || state.disposed.has(agent)) return
    if (resolveAgentPreset(agent) !== presetId) return
    if (!needsCompleteShadow(presetId, resolveBaseCompletePersona(agent, presetId))) return
    const existing = state.shadows.get(agent)
    if (existing !== undefined) {
      if (existing.presetId === presetId) return
      unshadowComplete(agent)
    }
    if (state.customComplete.has(agent)) return
    let dispose
    try {
      dispose = agent.ctx.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: 0,
        complete: true,
        interpolate: false,
        text: context => renderCompleteShadowText(agent, presetId, context),
      })
    } catch (error) {
      if (messageOf(error) !== 'prompt section "deployment:persona-prefix" is already registered in this scope') throw error
      state.customComplete.add(agent)
      return
    }
    state.shadows.set(agent, { presetId, dispose })
  }

  /**
   * Synchronize complete-persona shadows (`minimal` / `chat`) with current
   * preset and toggle state after confirming ownership via read-only probe.
   */
  function syncCompleteShadow(agent) {
    if (!state.active || state.disposed.has(agent)) {
      unshadowComplete(agent)
      return
    }
    const presetId = resolveAgentPreset(agent)
    if (!isCompletePreset(presetId)) {
      unshadowComplete(agent)
      return
    }
    const existing = state.shadows.get(agent)
    if (existing !== undefined) {
      if (existing.presetId !== presetId) {
        unshadowComplete(agent)
        state.completeBasePersona.delete(agent)
      } else {
        if (!needsCompleteShadow(presetId, resolveBaseCompletePersona(agent, presetId))) {
          unshadowComplete(agent)
        }
        return
      }
    }
    if (!state.enabled && !state.stripHostIdentity) {
      unshadowComplete(agent)
      return
    }
    if (state.customComplete.has(agent) || state.probingComplete.has(agent)) return
    state.probingComplete.add(agent)
    void ctx.systemPrompt.assemble({ scope: agent }).then((assembly) => {
      if (!state.active || state.disposed.has(agent)) return
      if (resolveAgentPreset(agent) !== presetId) return
      if (isCompletePresetAssembly(assembly.sections)) {
        const persona = assembly.sections.find(section => section.name === 'deployment:persona-prefix')
        if (typeof persona?.text === 'string' && persona.text.trim() !== '') {
          state.completeBasePersona.set(agent, persona.text)
        }
        if (needsCompleteShadow(presetId, persona?.text)) {
          installCompleteShadow(agent, presetId)
        }
      } else {
        state.customComplete.add(agent)
      }
    }).catch(() => {
      // Agent or scope disposed while probe was in flight.
    }).finally(() => {
      state.probingComplete.delete(agent)
    })
  }

  /** Synchronize complete-persona shadows across all live agents. */
  function sweepAgents() {
    const agents = ctx.get('agents')
    if (agents === undefined) return
    for (const agent of agents.list()) syncCompleteShadow(agent)
  }

  /** Drop every persona shadow (toggle off or plugin disposal). */
  function clearShadows() {
    for (const [, entry] of state.shadows) entry.dispose()
    state.shadows.clear()
  }

  function syncActiveShadows() {
    if (!state.enabled && !state.stripHostIdentity) {
      clearShadows()
      state.fusedText.clear()
      state.runtime.clear()
      return
    }
    if (state.enabled) state.runtime.clear()
    sweepAgents()
    void ctx.loader.await().then(() => {
      if (state.active && (state.enabled || state.stripHostIdentity)) sweepAgents()
    })
  }

  /** Current card view: toggle, stripHostIdentity, customPrompt, modules, and per-preset state. */
  async function statusPayload() {
    const { builtIn } = await resolveRegisteredPresets()
    const block = effectiveBlock()
    const defaultBlock = executionModeBlock(state.modules)
    const full = executionModeBlock(ALL_MODULES)
    const modes = {}
    for (const presetId of builtIn) {
      const issues = modeIssues(presetId)
      modes[presetId] = {
        state: !state.enabled || block === ''
          ? 'off'
          : !state.startup.has(presetId)
            ? 'checking'
            : issues.length > 0 ? 'failed' : 'active',
        issues,
      }
    }
    return {
      enabled: state.enabled,
      stripHostIdentity: state.stripHostIdentity,
      customPrompt: state.customPrompt,
      defaultPrompt: defaultBlock,
      isCustomPrompt: isCustomPromptActive(),
      version: PLUGIN_VERSION,
      contract: contractFingerprint(state.modules, state.customPrompt),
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

  /** Variables to bind in a standing-scope preview when a live agent exists. */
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
   * live fusion uses. Read-only — never mutates prompt state.
   */
  async function previewFor(presetId) {
    const modules = state.modules
    const enabled = state.enabled
    const stripHostIdentity = state.stripHostIdentity
    const customPrompt = state.customPrompt
    const allowDynamicPreset = state.extraPresets.has(presetId)
    const contract = contractFingerprint(modules, customPrompt)
    if (!isSupportedPreset(presetId)) {
      return { presetId, contract, available: false, errorCode: 'unsupported-preset', reason: `unknown preset "${presetId}"` }
    }
    const { rosterAvailable, registeredIds } = await resolveRegisteredPresets()
    if (rosterAvailable && registeredIds !== null && !registeredIds.has(presetId)) {
      return {
        presetId,
        contract,
        available: false,
        errorCode: 'unsupported-preset',
        reason: `preset "${presetId}" is not registered in active host`,
      }
    }
    const cached = state.fusedText.get(presetId)
    if (cached !== undefined) {
      return { presetId, contract, available: true, source: 'live', ...cached }
    }
    try {
      const assembly = await presetAssembly(presetId)
      let previewAssembly
      if (isCompletePreset(presetId)) {
        const rawPersona = assembly.sections.find(section => section.name === 'deployment:persona-prefix')?.text
        const basePersona = typeof rawPersona === 'string' && rawPersona.trim() !== ''
          ? rawPersona
          : defaultCompletePersona(presetId)
        previewAssembly = {
          ...assembly,
          sections: [{
            name: 'deployment:persona-prefix',
            order: 0,
            interpolate: false,
            text: enabled ? fusedCompletePrompt(basePersona, modules, '', customPrompt) : basePersona,
          }],
        }
      } else {
        const fused = !enabled
          ? { sections: assembly.sections }
          : fuseSections(assembly.sections, presetId, { allowDynamicPreset, modules, customPrompt })
        if (fused.issues !== undefined) {
          return { presetId, contract, available: false, reason: fused.issues.join('; ') }
        }
        previewAssembly = { ...assembly, sections: fused.sections }
      }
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
      const isNotFound = error?.code === 'agent-preset/not-found'
      return {
        presetId,
        contract,
        available: false,
        ...(isNotFound ? { errorCode: 'unsupported-preset' } : {}),
        reason: `preview probe failed: ${messageOf(error)}`,
      }
    }
  }

  /** RPC endpoint handler for the settings card. */
  async function handleRpc(endpoint, payload) {
    switch (endpoint) {
      case 'status': {
        if (state.enabled) await ensureChecks()
        return ok(await statusPayload())
      }
      case 'preview': {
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
        if (state.enabled || state.stripHostIdentity) sweepAgents()
        return ok(await statusPayload())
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
      unshadowComplete(agent)
      return original
    }

    let current = original

    if (isCompletePreset(presetId)) {
      const persona = current.sections.find(section => section.name === 'deployment:persona-prefix')
      const existingShadow = state.shadows.get(agent)
      if (existingShadow !== undefined && existingShadow.presetId !== presetId) {
        unshadowComplete(agent)
        state.completeBasePersona.delete(agent)
      }
      if (!state.shadows.has(agent) && !state.customComplete.has(agent)) {
        if (isCompletePresetAssembly(current.sections)) {
          if (typeof persona?.text === 'string' && persona.text.trim() !== '') {
            state.completeBasePersona.set(agent, persona.text)
          }
          if (needsCompleteShadow(presetId, persona?.text)) {
            installCompleteShadow(agent, presetId)
          }
        } else {
          state.customComplete.add(agent)
        }
      } else if (state.shadows.has(agent) && !needsCompleteShadow(presetId, resolveBaseCompletePersona(agent, presetId))) {
        unshadowComplete(agent)
      }
      if (state.customComplete.has(agent) && state.enabled) {
        const fused = fuseSections(current.sections, presetId, {
          isSubagent: true,
          modules: state.modules,
          customPrompt: state.customPrompt,
        })
        if (fused.issues !== undefined) {
          state.runtime.set(presetId, fused.issues)
          return state.stripHostIdentity ? stripHostIdentityFromAssembly(current) : current
        }
        state.runtime.delete(presetId)
        current = { ...current, sections: fused.sections }
      }
      return state.stripHostIdentity ? stripHostIdentityFromAssembly(current) : current
    }

    if (state.shadows.has(agent)) {
      unshadowComplete(agent)
    }

    let didFuse = false
    const isSubagent = current.contexts.some(entry => entry.name === 'subagent:delegation')
    if (state.enabled && usable(presetId)) {
      const fused = fuseSections(current.sections, presetId, {
        isSubagent,
        allowDynamicPreset: state.extraPresets.has(presetId),
        modules: state.modules,
        customPrompt: state.customPrompt,
      })
      if (fused.issues !== undefined) {
        state.runtime.set(presetId, fused.issues)
        state.fusedText.delete(presetId)
      } else {
        state.runtime.delete(presetId)
        current = { ...current, sections: fused.sections }
        didFuse = true
      }
    }
    if (state.stripHostIdentity) {
      current = stripHostIdentityFromAssembly(current)
    }
    if (didFuse && !isSubagent) {
      try {
        const text = renderPreview(current, renderPrompt)
        const originalText = renderPreview(original, renderPrompt)
        state.fusedText.set(presetId, {
          ...summarize(text), addedCharacters: text.length - originalText.length,
          addedBytes: Buffer.byteLength(text, 'utf8') - Buffer.byteLength(originalText, 'utf8'),
        })
      } catch {
        state.fusedText.delete(presetId)
      }
    }
    return current
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!state.enabled && !state.stripHostIdentity) return
    syncCompleteShadow(agent)
  })

  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined) return
    state.customComplete.delete(agent)
    state.completeBasePersona.delete(agent)
    unshadowComplete(agent)
    if (!state.enabled && !state.stripHostIdentity) return
    syncCompleteShadow(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    state.disposed.add(agent)
    state.customComplete.delete(agent)
    state.completeBasePersona.delete(agent)
    unshadowComplete(agent)
  })

  ctx.effect(() => {
    const unwatch = ctx.on('loader/volatile-update', () => {
      const nextConfig = readVolatileValue(config, {})
      const enabled = Boolean(nextConfig.enabled)
      const stripHostIdentity = Boolean(nextConfig.stripHostIdentity)
      const customPrompt = normalizePromptText(nextConfig.customPrompt)
      const extraPresets = new Set(nextConfig.extraPresets ?? [])
      const modules = resolveModules(nextConfig)
      const extraChanged = extraPresets.size !== state.extraPresets.size
        || [...extraPresets].some(preset => !state.extraPresets.has(preset))
      const modulesChanged = MODULE_IDS.some(id => modules[id] !== state.modules[id])
      const customPromptChanged = customPrompt !== state.customPrompt
      const stripChanged = stripHostIdentity !== state.stripHostIdentity
      const enabledChanged = enabled !== state.enabled
      if (!enabledChanged && !modulesChanged && !stripChanged && !extraChanged && !customPromptChanged) return
      state.stripHostIdentity = stripHostIdentity
      state.customPrompt = customPrompt
      state.extraPresets = extraPresets
      state.modules = modules
      state.enabled = enabled
      state.fusedText.clear()
      if (enabledChanged || stripChanged || modulesChanged || customPromptChanged) {
        if (enabled && (enabledChanged || modulesChanged)) {
          void ensureChecks()
        }
        syncActiveShadows()
      }
    })
    if (state.enabled) void ensureChecks()
    if (state.enabled || state.stripHostIdentity) syncActiveShadows()
    return () => {
      state.active = false
      state.enabled = false
      state.stripHostIdentity = false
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
