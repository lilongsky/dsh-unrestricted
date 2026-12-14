/**
 * Host runtime unit tests (`src/node.js`):
 * - Verifies PLUGIN_VERSION matches package.json and Config supports Volatile<T> & plain objects.
 * - Verifies legacy hosts (no `chat` preset, simulating Desktop 0.2.2-rc.5) prune `chat` from status & preview.
 * - Verifies DSH 0.3.0+ hosts (with `chat`, Volatile personaPrefix, tools.get) handle complete-persona
 *   shadowing, Chinese host brand scrubbing, customPrompt, modular switches, numeric section order, and disposal.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { ANCHORS, EXECUTION_MODE_BLOCK, fusedChatPrompt } from '../src/rules.js'

const { PLUGIN_VERSION, apply } = await import('../src/node.js')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function createHostHarness({ presets, initialConfig, volatileConfig = true, modernTools = true }) {
  let currentConfig = {
    enabled: false,
    stripHostIdentity: false,
    customPrompt: '',
    extraPresets: [],
    ...initialConfig,
  }
  const listeners = new Map()
  const effects = []
  const routes = new Map()
  const agents = new Map()
  const scopeSections = new Map()
  const presetMeta = new Map(presets.map(item => [item.id, item]))

  function on(event, fn) {
    const list = listeners.get(event) ?? []
    list.push(fn)
    listeners.set(event, list)
    return () => {
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    }
  }

  function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
  }

  async function runWaterfall(event, initial, context) {
    const fns = [...(listeners.get(event) ?? [])]
    const invoke = async (index) => {
      if (index >= fns.length) return initial
      return fns[index](initial, context, () => invoke(index + 1))
    }
    return invoke(0)
  }

  function registerSectionFor(scopeKey, def) {
    const list = scopeSections.get(scopeKey) ?? []
    list.push(def)
    scopeSections.set(scopeKey, list)
    return () => {
      const idx = list.indexOf(def)
      if (idx >= 0) list.splice(idx, 1)
    }
  }

  const systemPrompt = {
    section(def) {
      return registerSectionFor('root', def)
    },
    async assemble(context = {}) {
      const scope = context.scope
      const basePresetId = scope?.__presetId
      const preset = presetMeta.get(basePresetId)
      const byName = new Map()
      if (preset !== undefined) {
        for (const section of preset.sections) {
          const text = typeof section.text === 'function' ? section.text(context) : section.text
          byName.set(section.name, { ...section, text })
        }
      }
      const extra = scopeSections.get(scope) ?? []
      for (const def of extra) {
        const text = typeof def.text === 'function' ? def.text(context) : def.text
        byName.set(def.name, { ...def, text })
      }
      const sections = [...byName.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      const completeSection = sections.find(section => section.complete === true)
      const initial = {
        sections,
        contexts: [...(preset?.contexts ?? [])],
        variables: { model: 'deepseek-chat', cwd: '/workspace/demo' },
      }
      const transformed = await runWaterfall('system-prompt/assemble', initial, context)
      return {
        ...transformed,
        sections: completeSection !== undefined ? [{ ...completeSection }] : transformed.sections,
      }
    },
  }

  const agentPresets = {
    async list() {
      return [...presetMeta.values()].map(({ id }) => ({ id }))
    },
    composedPreset(agentCtx) {
      return agentCtx.__agent.__presetId
    },
    async acquireScope(presetId) {
      if (!presetMeta.has(presetId)) {
        const error = new Error(`Unknown agent preset: ${presetId}`)
        error.code = 'agent-preset/not-found'
        throw error
      }
      const key = { __presetId: presetId }
      return {
        key,
        async [Symbol.asyncDispose]() {},
      }
    },
  }

  const agentsService = {
    list() {
      return [...agents.values()]
    },
    get(id) {
      return agents.get(id)
    },
  }

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return async () => { routes.delete(route.path) }
      },
    },
  }

  const services = {
    agentPresets,
    agents: agentsService,
    connection,
    systemPrompt,
  }

  const ctx = {
    fiber: {},
    settings: { configure: () => () => {} },
    systemPrompt,
    loader: { await: () => Promise.resolve() },
    get: key => services[key],
    on,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    inject(deps, cb) {
      const child = { ...ctx }
      for (const dep of deps) child[dep] = services[dep]
      const dispose = cb(child)
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }

  const configArg = volatileConfig ? { get: () => currentConfig } : currentConfig
  apply(ctx, configArg)

  async function callRpc(endpoint, payload = {}) {
    const route = routes.get(`/api/dsh-unrestricted/${endpoint}`)
    assert.ok(route, `missing route /api/dsh-unrestricted/${endpoint}`)
    const response = await route.fetch(new Request(`http://dsh.internal${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `test-${endpoint}`,
        method: `dsh-unrestricted/${endpoint}`,
        payload,
      }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    return body.result
  }

  function createAgent(id, presetId, { customTools = [], customSections = [] } = {}) {
    const agent = {
      id,
      __presetId: presetId,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { header: { cwd: '/workspace/demo' } },
      ctx: null,
    }
    const tools = modernTools
      ? {
          getAll: () => customTools,
          get: name => customTools.find(t => t.name === name),
        }
      : {
          schemas: () => customTools,
        }
    agent.ctx = {
      __agent: agent,
      tools,
      systemPrompt: {
        section: def => registerSectionFor(agent, def),
      },
    }
    for (const section of customSections) registerSectionFor(agent, section)
    agents.set(id, agent)
    emit('agent/created', { agent })
    return agent
  }

  function updateConfig(patch) {
    currentConfig = { ...currentConfig, ...patch }
    if (!volatileConfig) Object.assign(configArg, patch)
    emit('loader/volatile-update')
  }

  async function dispose() {
    for (const fn of effects.splice(0)) await fn()
  }

  return { ctx, systemPrompt, callRpc, createAgent, updateConfig, dispose }
}

test('PLUGIN_VERSION matches package.json version', () => {
  assert.equal(PLUGIN_VERSION, manifest.version)
})

test('legacy host without chat preset prunes chat from status and rejects chat preview cleanly', async (t) => {
  const host = createHostHarness({
    presets: [
      {
        id: 'standard',
        sections: [
          { name: 'harness:identity', order: -1000, text: ANCHORS.identity },
          { name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard },
        ],
      },
      { id: 'ptc', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'cordis', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'minimal', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaMinimal }] },
    ],
    initialConfig: { enabled: true },
    volatileConfig: false,
  })
  t.after(() => host.dispose())

  const statusRes = await host.callRpc('status')
  assert.equal(statusRes.ok, true)
  assert.deepEqual(Object.keys(statusRes.value.modes), ['standard', 'ptc', 'cordis', 'minimal'])
  assert.equal(statusRes.value.modes.chat, undefined)

  const chatPreview = await host.callRpc('preview', { presetId: 'chat' })
  assert.equal(chatPreview.ok, true)
  assert.equal(chatPreview.value.available, false)
  assert.equal(chatPreview.value.errorCode, 'unsupported-preset')
})

test('DSH 0.3.x host supports chat shadow, Chinese brand scrubbing, numeric order, modular usage, and customPrompt', async (t) => {
  let volatilePersonaPrefix = ANCHORS.personaStandard
  const host = createHostHarness({
    presets: [
      {
        id: 'standard',
        sections: [
          { name: 'harness:identity', order: -1000, text: ANCHORS.identity },
          { name: 'deployment:persona-prefix', order: 0, text: () => volatilePersonaPrefix },
        ],
      },
      {
        id: 'chat',
        sections: [
          { name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaChat },
        ],
      },
      { id: 'ptc', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'cordis', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'minimal', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaMinimal }] },
    ],
    initialConfig: { enabled: false, stripHostIdentity: false },
    volatileConfig: true,
  })
  t.after(() => host.dispose())

  const statusRes = await host.callRpc('status')
  assert.equal(statusRes.ok, true)
  assert.deepEqual(Object.keys(statusRes.value.modes), ['standard', 'chat', 'ptc', 'cordis', 'minimal'])
  assert.equal(statusRes.value.isCustomPrompt, false)
  assert.equal(statusRes.value.defaultPrompt, EXECUTION_MODE_BLOCK)
  assert.ok(Array.isArray(statusRes.value.modules) && statusRes.value.modules.length === 10)

  const chatAgent = host.createAgent('s-chat', 'chat')
  const stdAgent = host.createAgent('s-std', 'standard')
  await settle()

  // 1) Off: stock Chinese persona preserved
  const baseChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(baseChat.sections[0].text, ANCHORS.personaChat)

  // 2) Standalone stripHostIdentity on chat scrubs Chinese DeepSeek brand without injecting unrestricted block
  host.updateConfig({ enabled: false, stripHostIdentity: true })
  await settle()
  const strippedOnlyChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(strippedOnlyChat.sections[0].text, ANCHORS.neutralChatPersona)
  assert.ok(!/DeepSeek/i.test(strippedOnlyChat.sections[0].text))
  assert.ok(!strippedOnlyChat.sections[0].text.includes('深度求索'))
  assert.ok(!strippedOnlyChat.sections[0].text.includes(EXECUTION_MODE_BLOCK))

  // 3) Enable unrestricted + stripHostIdentity + volatile standard persona
  volatilePersonaPrefix = 'You are an updated volatile coding agent.'
  host.updateConfig({ enabled: true, stripHostIdentity: true })
  await settle()
  const fusedStrippedChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.ok(fusedStrippedChat.sections[0].text.startsWith(ANCHORS.neutralChatPersona))
  assert.ok(fusedStrippedChat.sections[0].text.includes(EXECUTION_MODE_BLOCK))

  const fusedStd = await host.systemPrompt.assemble({ agent: stdAgent, scope: stdAgent })
  const blockSection = fusedStd.sections.find(s => s.name === 'unrestricted:execution-mode')
  assert.ok(blockSection)
  assert.equal(typeof blockSection.order, 'number')
  assert.ok(Number.isFinite(blockSection.order))
  assert.equal(blockSection.interpolate, false)

  // 4) Custom prompt overrides block on both standard and chat; structured_output tool works via modern tools.get()
  const structuredMin = host.createAgent('s-min-struct', 'minimal', {
    customTools: [{ name: 'structured_output' }],
  })
  host.updateConfig({ enabled: true, stripHostIdentity: false, customPrompt: 'Custom minimal rule' })
  await settle()
  const customChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(customChat.sections[0].text, fusedChatPrompt(undefined, '', 'Custom minimal rule'))
  const customMin = await host.systemPrompt.assemble({ agent: structuredMin, scope: structuredMin })
  assert.ok(customMin.sections[0].text.includes('Custom minimal rule'))
  assert.ok(customMin.sections[0].text.includes(ANCHORS.structuredOutputFull))

  // 5) Delegated non-complete subagent under minimal keeps its custom persona and fuses via waterfall
  const subMin = host.createAgent('s-min-sub', 'minimal', {
    customSections: [
      { name: 'deployment:persona-prefix', order: 0, complete: false, text: 'Custom subagent persona.' },
    ],
  })
  await settle()
  const subMinAssembly = await host.systemPrompt.assemble({ agent: subMin, scope: subMin })
  assert.ok(subMinAssembly.sections.some(s => s.name === 'deployment:persona-prefix' && s.text.startsWith('Custom subagent persona.')))
  assert.ok(subMinAssembly.sections.some(s => s.name === 'unrestricted:execution-mode' && s.text === 'Custom minimal rule'))

  // 6) Reset customPrompt and turn everything off -> stock persona restored
  host.updateConfig({ enabled: false, stripHostIdentity: false, customPrompt: '' })
  await settle()
  const restoredChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(restoredChat.sections[0].text, ANCHORS.personaChat)
})
