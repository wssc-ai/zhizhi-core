/**
 * 上下文优化插件：
 * 1) 工具按需加载：默认只保留核心工具，其余用 tool_search 搜并按需放开；
 * 2) 输入特殊标记转义：在 agent/pre-step 把用户新消息里的 <|...|> 插入零宽字符；
 * 3) 输出通道提示：正文只写给用户的结论/必要的一句进度，内部推理和工具调用别复述进正文。
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-ctx-optimizer'
export const inject = ['tools', 'systemPrompt', 'agents']

const LOG_DIR = process.env.DSH_CTX_OPT_LOG_DIR || join(tmpdir(), 'ctx-observe')
const LOG_FILE = join(LOG_DIR, 'optimizer.log')
const LOG_MAX_BYTES = 2 * 1024 * 1024
// 默认开启诊断日志；DSH_CTX_OPT_LOG=0 时完全不落盘。
const LOG_ENABLED = !['0', 'off', 'false'].includes(String(process.env.DSH_CTX_OPT_LOG ?? '').toLowerCase())

const CORE = [
  'read', 'write', 'edit', 'apply_patch',
  'glob', 'grep',
  'pwsh', 'bash',
  'job_list', 'job_output', 'job_kill',
  'skill', 'tool_search',
]

// 排除零宽字符：已转义的标记不会再次匹配，保证幂等
const MARKER_RE = /<\|([^|<>\n\u200b]{1,80})\|>/g

const ALIASES = [
  ['子代理', ['subagent', 'agent', 'delegate', 'send_message', 'wait_agent']],
  ['委派', ['subagent', 'delegate', 'send_message', 'workflow']],
  ['代理', ['subagent', 'agent', 'delegate']],
  ['定时', ['schedule', 'task']],
  ['提醒', ['schedule', 'notify']],
  ['计划', ['schedule', 'plan', 'goal']],
  ['记忆', ['memory', 'remember', 'recall', 'forget', 'journal', 'search_context', 'self_anchor', 'context']],
  ['回忆', ['recall', 'memory', 'search_context', 'session_search']],
  ['消息', ['qq_', 'send_message', 'message']],
  ['qq', ['qq_', 'qq']],
  ['截图', ['cua', 'screenshot', 'screen']],
  ['桌面', ['cua']],
  ['电脑', ['cua']],
  ['操作', ['cua', 'click', 'type', 'browser']],
  ['浏览器', ['browser_', 'web_']],
  ['网页', ['web_', 'browser_']],
  ['搜索', ['search', 'web_search', 'argo_search']],
  ['邮件', ['mail', 'email']],
  ['目标', ['goal', 'intent']],
  ['任务', ['task', 'schedule', 'todo', 'working_', 'goal']],
  ['待办', ['dtodo', 'todo', 'task']],
  ['时间线', ['timeline']],
  ['技能', ['skill']],
  ['权限', ['claude_code', 'codex', 'delegate']],
  ['工具', ['tool']],
  ['插件', ['plugin_manager', 'plugin_market']],
  ['图片', ['image', 'read_image', 'meme']],
  ['视频', ['video']],
]

function log(...args) {
  if (!LOG_ENABLED) return
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    try {
      if (statSync(LOG_FILE).size > LOG_MAX_BYTES) {
        rmSync(LOG_FILE + '.old', { force: true })
        renameSync(LOG_FILE, LOG_FILE + '.old')
      }
    } catch {
      // 日志还没建，或者轮转竞争；不影响写日志
    }
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.join(' ')}\n`, 'utf8')
  } catch {
    // 日志写不了不影响功能
  }
}

function escapeMarkers(text) {
  let count = 0
  const out = String(text).replace(MARKER_RE, (_m, inner) => {
    count += 1
    return `<|\u200b${inner}\u200b|>`
  })
  return { text: out, count }
}

export function apply(ctx) {
  const states = new Map()

  // 插件卸载/热重载时，把每个 agent 上的工具限制一起撤掉。
  // 旧版本遗留的 restriction 没有 disposer，activate() 里另有一次性清理。
  ctx.effect(() => () => {
    for (const st of states.values()) {
      try { st.dispose?.() } catch {}
      st.dispose = null
    }
    states.clear()
  }, 'dsh-ctx-optimizer: cleanup')

  function refreshCatalog(agent, st) {
    try {
      const cur = agent?.ctx?.tools?.getAll?.(agent)
      if (Array.isArray(cur)) {
        for (const t of cur) if (t?.name) st.catalog.set(t.name, t)
      }
      // 加了限制后，scoped 视图可能只返回当前可见的工具；把插件层注册的
      // 工具也并进来，保证目录只增不减，搜索仍然能找到尚未加载的工具。
      const extra = ctx.tools.getAll?.()
      if (Array.isArray(extra)) {
        for (const t of extra) if (t?.name && !st.catalog.has(t.name)) st.catalog.set(t.name, t)
      }
    } catch (e) {
      log('catalog refresh err', agent?.id ?? '?', e?.message ?? String(e))
    }
  }

  // Existing agents may carry a restriction from an earlier version of this
  // plugin. Restrictions are stored in the scoped layers; remove only ones
  // that mention our tool_search marker so a reload starts from a clean state.
  function clearOurRestrictions(agent) {
    try {
      const layers = agent?.ctx?.tools?.layers
      const scoped = layers?.scoped
      if (!scoped || typeof scoped.values !== 'function') return
      let changed = false
      for (const layer of scoped.values()) {
        const entries = layer?.restrictions?.data
        if (!entries || typeof entries.forEach !== 'function') continue
        for (const [k, v] of [...entries.entries()]) {
          if (v && v.allow && v.allow.has('tool_search')) {
            entries.delete(k)
            changed = true
          }
        }
      }
      if (changed) {
        try { layers.onChange?.() } catch {}
        log('cleared old restrictions', agent.id)
      }
    } catch (e) {
      log('clear restrictions err', e?.message ?? String(e))
    }
  }

  function ensureState(agent) {
    if (!agent?.id) return null
    let st = states.get(agent.id)
    if (!st) {
      st = { allowed: new Set(), dispose: null, catalog: new Map(), needsRetry: false, skipped: false }
      states.set(agent.id, st)
    }
    return st
  }

  function reapply(agent, st) {
    try {
      if (!agent?.ctx?.tools?.restrict) return
      st.dispose?.()
      st.dispose = null
      st.dispose = agent.ctx.tools.restrict({ allow: [...st.allowed] })
      st.needsRetry = false
    } catch (e) {
      st.dispose = null
      st.needsRetry = true
      log('restrict failed; will retry on next search', agent?.id ?? '?', e?.message ?? String(e))
    }
  }

  function activate(agent) {
    try {
      const st = ensureState(agent)
      if (!st) return
      if (st.dispose || st.skipped) return
      clearOurRestrictions(agent)
      const visible = agent.ctx.tools.getAll(agent)
      st.catalog = new Map(visible.map(t => [t.name, t]))
      const known = new Set(st.catalog.keys())
      for (const n of CORE) {
        if (known.has(n)) st.allowed.add(n)
      }
      if (!st.allowed.has('tool_search')) st.allowed.add('tool_search')
      log('catalog', agent.id, 'tools', known.size, 'core', [...st.allowed].join(','))
      if (!st.allowed.has('read') || !(st.allowed.has('pwsh') || st.allowed.has('bash'))) {
        log('skip restriction: core missing', agent.id)
        st.allowed.clear()
        st.skipped = true
        return
      }
      st.dispose = agent.ctx.tools.restrict({ allow: [...st.allowed] })
      log('activate', agent.id, 'allowed', [...st.allowed].join(','))
    } catch (e) {
      log('activate failed', agent?.id ?? '?', e?.message ?? String(e))
    }
  }

  function loadIntoAgent(agent, names) {
    try {
      const st = ensureState(agent)
      if (!st) return []
      refreshCatalog(agent, st)
      const known = new Set(st.catalog.keys())
      const newly = []
      for (const n of names) {
        if (known.has(n) && !st.allowed.has(n)) {
          st.allowed.add(n)
          newly.push(n)
        }
      }
      if (newly.length) reapply(agent, st)
      return newly
    } catch (e) {
      log('load failed', agent?.id ?? '?', e?.message ?? String(e))
      return []
    }
  }

  const searchTool = {
    name: 'tool_search',
    description: '按关键词搜索并加载工具。默认只开放核心工具；要使用子代理、定时任务、记忆、桌面/浏览器、QQ、邮件等其它工具时，先用这个搜（如 "子代理 委派"、"定时任务"、"记忆"、"QQ 消息"、"截图 桌面"）。搜到后它们会加入后续请求，可直接调用。query 留空可列出全部工具名。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '关键词（中文或英文），留空列出全部工具名' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: { type: 'string' },
          loaded: { type: 'array', items: { type: 'string' } },
        },
        required: ['message', 'loaded'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const query = String(args?.query ?? '').trim()
      let st = ensureState(exec?.agent)
      if (!st) { activate(exec?.agent); st = ensureState(exec?.agent) }
      if (!st) return { message: '工具目录还没准备好，等这个 agent 激活后再搜一次。', loaded: [] }
      // 创建 agent 时目录万一还没就绪，第一次搜工具时再试一次激活。
      if (st.allowed.size === 0 && !st.dispose && !st.skipped) activate(exec?.agent)
      refreshCatalog(exec?.agent, st)
      if (st.needsRetry) reapply(exec?.agent, st)
      const map = new Map(st.catalog)
      const all = [...map.values()].filter(t => t.name !== 'tool_search')
      const q = query.toLowerCase()
      if (!q) {
        const names = all.map(t => t.name).sort()
        return {
          message: `可用工具共 ${names.length} 个：${names.join(', ')}。给个关键词再搜，会更准。`,
          loaded: [],
        }
      }
      const tokens = q.split(/\s+/).filter(Boolean)
      const expanded = []
      for (const tok of tokens) {
        expanded.push(tok)
        for (const [zh, ens] of ALIASES) {
          if (tok.includes(zh) || (tok.length >= 2 && zh.includes(tok))) for (const en of ens) expanded.push(en)
        }
      }
      const uniqTerms = [...new Set(expanded)]
      const scored = all.map(t => {
        const name = t.name.toLowerCase()
        const desc = String(t.description ?? '').toLowerCase()
        const hay = name + ' ' + desc
        let score = 0
        for (const tok of tokens) {
          if (name === tok) score += 100
          else if (name.includes(tok)) score += 30
          if (name.split(/[_-]/).includes(tok)) score += 10
          if (desc.includes(tok)) score += 8
        }
        for (const term of uniqTerms) {
          if (!tokens.includes(term)) {
            if (name.includes(term)) score += 12
            else if (hay.includes(term)) score += 6
          }
        }
        return { t, score }
      }).filter(x => x.score > 0).sort((a, b) => b.score - a.score)

      if (!scored.length) {
        return {
          message: `没有工具匹配「${query}」。换短一点的关键词再试，或者 query 留空列出全部工具名。`,
          loaded: [],
        }
      }
      const best = scored[0].score
      const top = scored.slice(0, 8).map(x => x.t)
      // 只加载得分不低于最高分一半的前 4 个，避免低相关工具撑大上下文
      const chosen = scored.slice(0, 4).filter(x => x.score >= best / 2).map(x => x.t.name)
      const newly = loadIntoAgent(exec?.agent, chosen)
      const lines = top.map(t => `- ${t.name}: ${String(t.description ?? '').replace(/\s+/g, ' ').slice(0, 160)}`)
      return {
        message: `匹配到 ${top.length} 个工具（已加载 ${newly.length} 个：${newly.join(', ') || '无新工具'}）：\n${lines.join('\n')}`,
        loaded: chosen,
      }
    },
  }

  ctx.effect(() => ctx.tools.register(searchTool), 'dsh-ctx-optimizer: tool_search')
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'ctxopt:guide',
    order: 4600,
    text: () => '【工具按需加载】本轮默认只开放核心工具（读写文件、搜索、命令、后台任务、技能等）。其它工具要先用 tool_search 按关键词搜，例如 "子代理 委派"、"定时任务 提醒"、"记忆"、"QQ 消息"、"截图 桌面"、"浏览器"、"邮件"。搜到后它们会加入后续请求，下一次回应可直接调用；不要凭空猜未展示的工具名。\n【输出】正文只写给用户的结论或必要的一句进度；内部推理、工具调用过程不要复述进正文。',
  }), 'dsh-ctx-optimizer: prompt guide')

  ctx.on('agent/created', (payload) => {
    try { activate(payload?.agent) } catch (e) { log('agent/created err', e?.message ?? String(e)) }
  })

  ctx.on('agent/disposed', (payload) => {
    try {
      const id = payload?.agent?.id
      const st = id ? states.get(id) : null
      if (!st) return
      try { st.dispose?.() } catch {}
      states.delete(id)
    } catch (e) {
      log('agent/disposed err', e?.message ?? String(e))
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      let total = 0
      const messages = decision.messages.map(msg => {
        if (!msg || msg.role !== 'user') return msg
        const content = msg.content
        if (Array.isArray(content)) {
          let changed = false
          const nextContent = content.map(block => {
            if (block && block.type === 'text' && typeof block.text === 'string') {
              const { text, count } = escapeMarkers(block.text)
              if (count) {
                changed = true
                total += count
                return { ...block, text }
              }
            }
            return block
          })
          return changed ? { ...msg, content: nextContent } : msg
        }
        if (typeof content === 'string') {
          const { text, count } = escapeMarkers(content)
          if (count) {
            total += count
            return { ...msg, content: text }
          }
        }
        return msg
      })
      if (total) {
        log('escaped markers', total, 'agent', payload?.agent?.id ?? '?')
        return { ...decision, messages }
      }
      return decision
    } catch (e) {
      log('pre-step err', e?.message ?? String(e))
      return decision
    }
  })

  try {
    for (const agent of ctx.agents.list()) activate(agent)
  } catch (e) {
    log('initial activation err', e?.message ?? String(e))
  }
}
