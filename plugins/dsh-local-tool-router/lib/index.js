/**
 * dsh-local-tool-router — 精简模式的工具集裁剪 + 按需检索
 *
 * 目标：首次请求即只带 50 个工具，其余按需（tool_search / tool_call）。
 * 硬上限：可见工具数超过 MAX_VISIBLE 时强制收窄。
 *
 * 机制：restrict({ allow }) 白名单
 *   · allow 的 admits() 是**运行时**求值，一旦挂上，之后注册的工具
 *     只要不在白名单里也会被挡 —— 所以白名单能一次覆盖全部。
 *   · 但 restrict 会校验「名字必须已存在于 restrictableNames」，
 *     提前挂载会因名字缺失抛错。因此监听 tools/change，等 50 个核心
 *     名字全部注册完毕后再挂。
 *   · 被挡掉的工具仍留在 registrations 里，tool_call 通过
 *     ctx.tools.execute() 照样能调用它们。
 */

import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

export const name = '@dsh-external/dsh-local-tool-router'
// 只 inject tools —— skills 用 ctx.get('skills') 惰性获取。
// 若把 'skills' 写进 inject，一旦该服务在当前 realm 不可用，
// 整个插件的 apply 会被跳过（deny 也跟着不执行），代价太大。
export const inject = ['tools']

// 诊断落盘：DSH 的 ctx.logger 不进日志文件，单独写一份便于核查
const LOG_PATH = process.env.QWEN4_ROUTER_LOG
  || (process.env.QWEN4_LOG_DIR ? process.env.QWEN4_LOG_DIR + '/router.log' : '')
  || (tmpdir() + '/dsh-local-tool-router.log')
function flog(msg) {
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch { /* ignore */ }
}

/** 可见工具硬上限：超过就强制收窄（安全网） */
const MAX_VISIBLE = 100

/**
 * 重型宿主工具：在 preset scope 用 deny 挡掉。
 *
 * 为什么用 deny 而不是 allow：
 *   实测 agent scope 的 restrictableNames 里**只有宿主层工具**（约 24 个），
 *   preset 插件注册的 read/write/edit/pwsh/web/job/goal 等虽然可见、却不可裁。
 *   用 allow 白名单会把白名单外的宿主工具全挡掉、而 preset 工具因为不在
 *   restrictableNames 里也进不了白名单 → 结果是文件工具全部消失
 *   （实测 session-e3225867 掉到 24 个工具）。
 *   改用 deny 则只针对明确列出的宿主重型工具，preset 工具完全不受影响。
 */
const HEAVY_PATTERNS = [
  /^kitty_/,
  /^mcp__(godot-ai|js-reverse|agentlimb)__/,
  /^dev_/,
  /^agent_teams_/,
  /^reverse_/,
  /^qwen4_/,
  /^ninfer_/,
  /^schedule_/,
  /^rph_/,
  /^evolve_/,
  /^subagent(_fork)?$/,
  /^workflow$/,
  /^ralph$/,
  /^plugin_manager$/,
  /^prompt_inject$/,
  // ops_* 一并挡掉：精简模式里用 write / edit / pwsh 替代
  /^ops_/,
  // skill：dsh-tool-skill 的 <available_skills> catalog 只在 agent 能解析到
  // skill 工具注册时才注入；deny 掉它会同时移除 schema 和整份清单
  // （253 条 / 75.8K 字符 / 约 22K tokens），实现真正的按需加载。
  // 需要技能时改走 skill_search → tool_call("skill", {name})。
  /^skill$/,
  /^(cursor_run|fujiang_profile|generate_image|llama_engine|evolve_write|evolve_read)$/,
]

const OUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
}

function viewOf(ctx, exec) {
  try {
    return ctx.tools.view(exec?.agent) ?? null
  } catch {
    return null
  }
}

/** 从工具定义里抽参数签名，形如 `(path*, at, bytes)` */
function signatureOf(def) {
  const params = def?.parameters
  if (!params || typeof params !== 'object') return '()'
  const required = new Set(Array.isArray(params.required) ? params.required : [])
  const props = params.properties && typeof params.properties === 'object' ? params.properties : null
  const keys = props
    ? Object.keys(props)
    : Object.keys(params).filter((k) => !['type', 'required', 'additionalProperties', 'properties'].includes(k))
  if (!keys.length) return '()'
  const shown = keys.slice(0, 6).map((k) => {
    const t = props?.[k]?.type
    const star = required.has(k) ? '*' : ''
    return t && t !== 'object' && t !== 'array' ? `${k}${star}:${t}` : `${k}${star}`
  })
  if (keys.length > 6) shown.push('…')
  return '(' + shown.join(', ') + ')'
}

export function apply(ctx, config = {}) {
  // ── 1) tool_search ────────────────────────────────────────────────
  ctx.effect(() => ctx.tools.register({
    name: 'tool_search',
    description: '搜索未直接暴露的工具（kitty_*、mcp__*、dev_*、agent_teams_* 等重型工具）。'
      + '核心工具（read/write/edit/pwsh/grep/glob）已直接可用，不需要搜索。'
      + '返回带参数签名：`工具名(参数*:类型, ...)`，*=必填。找到后调用 tool_call。',
    parameters: {
      query: { type: 'string', description: '关键词，匹配工具名或描述，不区分大小写。空字符串列出全部。' },
      limit: { type: 'number', description: '最多返回条数，默认 30，上限 100。' },
    },
    output: OUT,
    async execute(args, exec) {
      const q = String(args?.query ?? '').trim().toLowerCase()
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 30))
      const view = viewOf(ctx, exec)
      if (!view) return '无法读取工具视图。'
      const rows = []
      for (const nm of view.restrictableNames) {
        if (view.visible.has(nm)) continue          // 已直连的不重复列出
        const def = view.registrations.get(nm)?.definition
        const desc = String(def?.description ?? '').replace(/\s+/g, ' ').slice(0, 100)
        if (q && !nm.toLowerCase().includes(q) && !desc.toLowerCase().includes(q)) continue
        rows.push(`- ${nm}${signatureOf(def)}${desc ? ' — ' + desc : ''}`)
        if (rows.length >= limit) break
      }
      if (!rows.length) return q ? `没有匹配 "${args?.query}" 的工具。可用 bash 或放弃该操作。` : '没有额外工具。'
      return `找到 ${rows.length} 个（*=必填）：\n` + rows.join('\n')
        + '\n\n调用：tool_call({"name":"<工具名>","arguments":{...}})'
    },
  }), 'local-tool-router: tool_search')

  // ── 2) tool_call ──────────────────────────────────────────────────
  ctx.effect(() => ctx.tools.register({
    name: 'tool_call',
    description: '调用任意工具并返回结果。核心工具可直接调用；未直接暴露的工具必须经本工具调用。'
      + '参数：name=工具名，arguments=参数对象（无参传 {}）。',
    parameters: {
      name: { type: 'string', description: '目标工具名。' },
      arguments: { type: 'object', description: '目标工具的参数对象。' },
    },
    output: OUT,
    async execute(args, exec) {
      const target = String(args?.name ?? '').trim()
      if (!target) return '缺少 name 参数。'
      if (target === 'tool_call') return '不能递归调用自身。'
      const view = viewOf(ctx, exec)
      if (!view || !view.registrations.has(target)) {
        const near = view
          ? [...view.restrictableNames].filter((n) => n.includes(target.slice(0, 4))).slice(0, 6)
          : []
        return `工具 "${target}" 不存在。` + (near.length ? `相近：${near.join(', ')}` : '先用 tool_search 查找。')
      }
      let payload
      try {
        payload = typeof args?.arguments === 'string' ? args.arguments : JSON.stringify(args?.arguments ?? {})
      } catch {
        payload = '{}'
      }
      try {
        const res = await ctx.tools.execute({
          calls: [{ id: `r-${Date.now()}`, name: target, arguments: payload }],
          ...(exec?.agent === undefined ? {} : { agent: exec.agent }),
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
        })
        try { return JSON.stringify(res) } catch { return String(res) }
      } catch (e) {
        return `执行 ${target} 失败：${String(e?.message ?? e)}`
      }
    },
  }), 'local-tool-router: tool_call')

  // ── 3) skill_search：按需检索技能（精简模式不预载技能清单）──────────
  // 精简模式 deny 掉 skill 工具后，dsh-tool-skill 不会再注入
  // <available_skills> catalog（253 条 / 75.8K 字符 / 约 22K tokens）。
  // 模型需要技能时改用本工具搜索，再用 tool_call("skill", {name}) 加载。
  // 上限严格限制为 50 条，避免一次性把清单全吐回去。
  ctx.effect(() => ctx.tools.register({
    name: 'skill_search',
    description: '搜索可用技能（精简模式不预载技能清单）。'
      + '返回技能名与简短描述，随后用 tool_call({"name":"skill","arguments":{"name":"<技能名>"}}) 加载完整内容。',
    parameters: {
      query: { type: 'string', description: '关键词，匹配技能名或描述，不区分大小写。空字符串列出全部。' },
      limit: { type: 'number', description: '最多返回条数，默认 15，上限 50。' },
    },
    output: OUT,
    async execute(args) {
      const q = String(args?.query ?? '').trim().toLowerCase()
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 15))
      let list
      try {
        const skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
        if (!skills || typeof skills.list !== 'function') {
          return '技能服务不可用（ctx.skills 未挂载）。'
        }
        list = await skills.list()
      } catch (e) {
        return `无法读取技能列表：${String(e?.message ?? e)}`
      }
      if (!Array.isArray(list) || list.length === 0) return '当前没有可用技能。'
      const rows = []
      for (const s of list) {
        const nm = String(s?.name ?? '')
        if (!nm) continue
        const desc = String(s?.description ?? '').replace(/\s+/g, ' ')
        if (q && !nm.toLowerCase().includes(q) && !desc.toLowerCase().includes(q)) continue
        rows.push('- ' + nm + (desc ? '：' + desc.slice(0, 120) : ''))
        if (rows.length >= limit) break
      }
      if (!rows.length) return q ? `没有匹配 "${args?.query}" 的技能。` : '没有可用技能。'
      return `找到 ${rows.length} 个（共 ${list.length} 个，已截断到 ${limit} 上限）：\n`
        + rows.join('\n')
        + '\n\n加载：tool_call({"name":"skill","arguments":{"name":"<技能名>"}})'
    },
  }), 'local-tool-router: skill_search')


  // ── 3) 工具使用指引 ────────────────────────────────────────────────
  ctx.effect(() => {
    try {
      return ctx.systemPrompt.section({
        name: 'tools:lite-router',
        order: 60,
        text: [
          '## 工具使用规则（精简模式）',
          '',
          '**直接可用的核心工具**（这些由 preset 自己提供，永远可见）：',
          'read / write / edit / glob / grep / pwsh / todo_write /',
          'ask_user_question / present / web_search / web_fetch / job_* /',
          'create_goal / get_goal / update_goal / working_directory / list_agents /',
          'send_message / wait_agent / read_image / tool_search / tool_call / skill_search。',
          '',
          '**写文件用 `write`，改文件用 `edit`，跑命令用 `pwsh`。**',
          '',
          '## 禁用工具（调用必失败，别浪费轮次）',
          '',
          '- `ops_bash` —— 本环境的 Git-bash 运行时是低完整性级别，**写文件一律 Permission denied**，',
          '  只能读；要执行命令请用 `pwsh`，要写文件请用 `write` / `edit`。',
          '- `ops_discover_tools` —— 本会话没有已禁用但可激活的能力，**每次调用都只会返回',
          '  "No allowed, implemented capability matched"**。要搜工具请用 `tool_search`。',
          '',
          '这两个工具是 DSH 的宿主级组件（`dsh-ops/shell` 与 `dsh-ops/discovery`），',
          '无法在 preset 层裁剪，但对你当前的任务毫无用处 —— 见到它们直接跳过。',
          '',
          '**技能（skill）不预载**，需要时两步：',
          '1. `skill_search({query:"关键词"})` —— 返回技能名与简短描述（最多 50 条）',
          '2. `tool_call({name:"skill",arguments:{name:"<技能名>"}})` —— 加载完整内容',
          '',
          '**其余重型工具也需要两步**（kitty_*、mcp__*、dev_*、agent_teams_* 等）：',
          '1. `tool_search({query:"关键词"})` —— 返回 `工具名(参数*:类型)`',
          '2. `tool_call({name:"工具名",arguments:{...}})` —— 执行',
          '',
          '**不要臆造工具名/技能名**：不确定就先搜索，返回空说明不存在，改用 pwsh 或放弃。',
        ].join('\n'),
      })
    } catch (e) {
      ctx.logger?.warn?.(`local-tool-router: prompt section 失败 ${String(e?.message ?? e)}`)
      return () => {}
    }
  }, 'local-tool-router: prompt guide')

  // ── 4) 用 deny 挡掉重型宿主工具 ────────────────────────────────────
  // 为什么是 deny 而不是 allow：
  //   · allow 白名单要求每个名字都出现在 restrictableNames 里，
  //     但 preset 插件注册的 read/write/edit/pwsh 等虽然可见、却不在其中，
  //     于是白名单只命中约 24 个宿主工具，文件工具全被挡 —— 模型无法落盘
  //     （实测 session-e3225867 掉到 24 个工具）。
  //   · deny 只针对明确列出的重型宿主工具，preset 工具完全不受影响，
  //     结果是「核心工具全在 + 重型工具全挡」。
  //   · 在 preset scope 调用即可：那里能看到宿主层全部工具，
  //     且 deny 的名字都存在于 restrictableNames，不会报 unknown。
  const disposers = []
  const denied = new Set()      // 累计已挡的工具名（max-visible 兜底复用）

  ctx.effect(() => {
    flog('=== apply 开始（agent scope deny）===')

    // 为什么在 agent scope 而不是 preset scope：
    //   实测 preset scope 的 restrict({deny}) 对自己完全无效 ——
    //   日志出现「挡前 103 / 可裁 103 / 挡后 103」三者相等的状态。
    //   agent scope 的 restrictableNames 明显更大（历史日志见过 230），
    //   且 restrict 在那个 scope 才真正影响 agent 的可见工具集。
    //
    // 为什么用 deny 而不是 allow：
    //   allow 白名单要求每个名字都出现在 restrictableNames 里，
    //   而 preset 插件注册的 read/write/edit/pwsh 等不在其中，
    //   于是白名单只命中约 22 个宿主工具，文件工具全被挡、模型无法落盘
    //   （实测 session-e3225867 掉到 24 个工具）。
    //   deny 只针对明确列出的重型工具，preset 工具完全不受影响。
    const agentsDone = new WeakSet()

    const off = ctx.on('agent/pre-step', (payload, next) => {
      try {
        const agent = payload?.agent
        const agentCtx = agent?.ctx
        if (!agentCtx) return next()
        if (agentsDone.has(agentCtx)) return next()
        if (typeof agentCtx.tools?.restrict !== 'function') return next()

        // 关键：view 必须传 agent —— 无参的 view() 返回的是 **global view**，
        // 它不受任何 scope restriction 影响，会让人误判「restrict 没生效」
        // （实测日志出现过挡前 103 / 可裁 103 / 挡后 103 三者相等）。
        let v
        try {
          v = agentCtx.tools.view(agent)
        } catch (e) {
          flog(`pre-step: view(agent) 抛错 ${String(e?.message ?? e)}，尝试无参`)
          v = agentCtx.tools.view()
        }
        const all = v?.restrictableNames
        if (!all || all.size === 0) {
          flog(`pre-step: restrictableNames 为空（agent=${typeof agent} keys=${(() => { try { return Object.keys(agent || {}).join(',') } catch { return '?' } })()}）`)
          return next()
        }

        const deny = []
        for (const nm of all) {
          if (HEAVY_PATTERNS.some((re) => re.test(nm))) deny.push(nm)
        }
        if (deny.length === 0) {
          agentsDone.add(agentCtx)
          flog(`pre-step: 可裁 ${all.size}，无重型工具可挡`)
          return next()
        }
        try {
          const d = agentCtx.tools.restrict({ deny })
          disposers.push(d)
          // 同样传 agent 复查，才能看到 restriction 的真实效果
          const after = (() => {
            try { return agentCtx.tools.view(agent)?.visible?.size ?? -1 } catch { return -1 }
          })()
          flog(`pre-step: 可裁 ${all.size} | 挡 ${deny.length} | 挡前可见 ${v.visible.size} → 挡后可见 ${after}`)
          if (after >= 0 && after >= v.visible.size) {
            flog(`pre-step: ⚠ deny 未减少可见数（view 传 agent 后仍无效）`)
          }
          agentsDone.add(agentCtx)
        } catch (e) {
          flog(`pre-step: restrict 抛错 ${String(e?.message ?? e)}`)
        }
      } catch (e) {
        flog(`pre-step 异常: ${String(e?.message ?? e)}`)
      }
      return next()
    })

    return () => {
      off()
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
      disposers.length = 0
      flog('=== apply 清理 ===')
    }
  }, 'local-tool-router: agent deny')

  // ── 5) 硬上限兜底：可见工具超过 MAX_VISIBLE 就再挡一轮 ────────────
  // agent scope 的 restrictableNames 只有宿主工具，这里再用 deny 补一刀。
  // 加 guardApplied 防止每个 step 重复挂 restrict（deny 是并集，重复无害但会
  // 累积大量 filter，拖慢每次 view 计算）。
  let guardApplied = false
  ctx.effect(() => {
    const off = ctx.on('agent/pre-step', (payload, next) => {
      try {
        if (guardApplied) return next()
        const agent = payload?.agent
        const agentCtx = agent?.ctx
        if (!agentCtx) return next()
        // 必须传 agent，无参 view() 是 global view（见主 deny 处的说明）
        const v = agentCtx.tools.view(agent)
        const n = v?.visible?.size ?? 0
        if (n <= MAX_VISIBLE) return next()
        flog(`max-visible: agent scope 可见 ${n} > ${MAX_VISIBLE}，补挡一轮`)
        const all = v?.restrictableNames ?? new Set()
        const fresh = []
        for (const nm of all) {
          if (denied.has(nm)) continue
          if (HEAVY_PATTERNS.some((re) => re.test(nm))) fresh.push(nm)
        }
        if (fresh.length) {
          for (const nm of fresh) denied.add(nm)
          try {
            const d = agentCtx.tools.restrict({ deny: fresh })
            disposers.push(d)
            const after = (() => { try { return agentCtx.tools.view(agent)?.visible?.size ?? -1 } catch { return -1 } })()
            flog(`max-visible: 补挡 ${fresh.length} → 累计 ${denied.size} | 挡前 ${n} → 挡后 ${after}`)
          } catch (e) {
            flog(`max-visible: restrict 抛错 ${String(e?.message ?? e)}`)
          }
        }
        guardApplied = true
      } catch (e) { flog(`max-visible 异常: ${String(e?.message ?? e)}`) }
      return next()
    })
    return () => { off() }
  }, 'local-tool-router: max-visible guard')
}