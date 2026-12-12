// @dsh-external/dsh-qwen4-basalt — host 侧
// Qwen4-35B-A3B（Basalt 引擎）进程托管 + 参数 + 监控 + DSH 工具
//
// 设计要点：
//  · 只管进程与参数，不抢 LLM provider 注册（provider 由 llm-pi-ai.providers.local-qwen4 声明）
//  · 状态全部以「端口是否在听 + /v1/models 是否 200」为准，不信任缓存的 pid
//  · 参数落盘 engines/basalt/config/qwen4.json，改完需 start/restart 生效
//  · 监控页挂在 DSH web 的 /qwen4/monitor

import { spawn, execFile } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, statSync, appendFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import os from 'node:os'

export const name = '@dsh-external/dsh-qwen4-basalt'
export const inject = ['tools', 'webServer', 'llm', 'attachments']

const API_PREFIX = '/qwen4/api'
/** 请求统计落盘（P3-2）：/metrics 轮询结果，每请求一行 */
const STATS_FILE = 'D:/BaiduNetdiskDownload/Local-AI/_work/qwen4-stats.jsonl'
// 模块级引用：让 /qwen4/api/state 能读到 adapter 的工具裁剪诊断
let adapterRef = null
let adapterRegError = null

/** Basalt 参数默认值（本机实测最优：RTX 5070 Ti Laptop 11.94 GiB / 31.47 GiB RAM） */
const DEFAULT_PARAMS = {
  profile: 'balanced',
  packPath: 'D:/BaiduNetdiskDownload/Local-AI/models/qwen4-basalt-unc/Qwen4-35B-A3B-Uncensored.basalt',
  pythonExe: 'D:/BaiduNetdiskDownload/Local-AI/engines/basalt/venv/Scripts/python.exe',
  port: 18080,
  maxContext: 262144,
  kv: 'int8',
  pleIo: 'direct',
  spec: 8,
  drafter: 'dflash2',
  expertCache: 4400,
  residentBudgetGib: 8,
  ramReserveMib: 4096,
  vramReserveMib: 384,
  maxRunning: 1,
  vision: true,
  routeTailSkip: 0,
  routePrior: 0,
  // Qwen4 专属旋钮（2026-12-08 实测落地）
  pleRowCache: 4000000,
  pleInflight: 512,
  prefillCpuShare: 0.55,
  totalsFile: 'D:/BaiduNetdiskDownload/Local-AI/_work/qwen4-totals.json',
  extraArgs: '',
}

/** 三档预设：改 profile 时覆盖这三项，其余保持用户值
 *  ramReserveMib 一律 ≤1024：0.7.x 在空闲 RAM 高时会把 4096+8 判成超预算、拒绝启动 */
const PROFILE_PRESETS = {
  safe:     { expertCache: 3200, residentBudgetGib: 8, ramReserveMib: 1024 },
  balanced: { expertCache: 4400, residentBudgetGib: 8, ramReserveMib: 1024 },
  fast:     { expertCache: 4500, residentBudgetGib: 8, ramReserveMib: 1024 },
}

/** 参数域校验（越界直接拒绝，避免把引擎启动成必崩的配置） */
const PARAM_RULES = {
  port:               { min: 1024, max: 65535 },
  maxContext:         { min: 8192, max: 1048576 },
  spec:               { min: 0, max: 16 },
  expertCache:        { min: 256, max: 10240 },
  residentBudgetGib:  { min: 1, max: 24 },
  ramReserveMib:      { min: 0, max: 32768 },
  vramReserveMib:     { min: 0, max: 8192 },
  maxRunning:         { min: 1, max: 64 },
  routeTailSkip:      { min: 0, max: 7 },
  routePrior:         { min: 0, max: 2 },
  pleRowCache:        { min: 0, max: 67108864 },
  pleInflight:        { min: 1, max: 4096 },
  prefillCpuShare:    { min: 0, max: 1, float: true },
}
const KV_CHOICES = ['fp16', 'int8', 'nvfp4', 'q4_0', 'k8v4', 'k8v5', 'fp8']
const PLE_CHOICES = ['direct', 'ram']
const DRAFTER_CHOICES = ['dflash2', 'mtp']

function clampParam(key, value) {
  const rule = PARAM_RULES[key]
  if (!rule) return value
  let n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`${key} 必须是数字`)
  if (!rule.float) n = Math.trunc(n)
  if (n < rule.min || n > rule.max) {
    throw new Error(`${key}=${n} 越界（${rule.min}..${rule.max}）`)
  }
  return n
}

function pickParams(src) {
  const out = {}
  if (!src || typeof src !== 'object') return out
  for (const k of Object.keys(DEFAULT_PARAMS)) {
    if (src[k] === undefined || src[k] === null || src[k] === '') continue
    const dv = DEFAULT_PARAMS[k]
    if (typeof dv === 'number') out[k] = clampParam(k, src[k])
    else if (typeof dv === 'boolean') out[k] = src[k] === true || src[k] === 'true'
    else out[k] = String(src[k])
  }
  if (out.kv && !KV_CHOICES.includes(out.kv)) throw new Error(`kv 只能是 ${KV_CHOICES.join(' / ')}`)
  if (out.pleIo && !PLE_CHOICES.includes(out.pleIo)) throw new Error(`pleIo 只能是 ${PLE_CHOICES.join(' / ')}`)
  if (out.drafter && !DRAFTER_CHOICES.includes(out.drafter)) throw new Error(`drafter 只能是 ${DRAFTER_CHOICES.join(' / ')}`)
  return out
}

// ── 小工具 ────────────────────────────────────────────────────────────────

function jsonRes(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function htmlRes(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(html)
}

async function httpJson(url, timeoutMs = 4000) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(url, { signal: ac.signal, cache: 'no-store' })
    const text = await r.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = { raw: text.slice(0, 200) } }
    return { ok: r.ok, status: r.status, data }
  } finally {
    clearTimeout(t)
  }
}

function probeConnect(port, host, timeoutMs) {
  return new Promise((resolve) => {
    // 动态 import 避免顶层 require（ESM）
    import('node:net').then(({ connect }) => {
      const s = connect({ host, port })
      const t = setTimeout(() => { try { s.destroy() } catch {}; resolve(false) }, timeoutMs)
      s.once('connect', () => { clearTimeout(t); try { s.destroy() } catch {}; resolve(true) })
      s.once('error', () => { clearTimeout(t); resolve(false) })
    }).catch(() => resolve(false))
  })
}

function readTail(path, n = 30) {
  try {
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/).filter(Boolean)
    return lines.slice(-n)
  } catch { return [] }
}

function latestLog(dir) {
  try {
    const files = readdirSync(dir)
      .filter((f) => /\.log$/i.test(f))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    return files.length ? join(dir, files[0].f) : null
  } catch { return null }
}

// ── Manager ──────────────────────────────────────────────────────────────

/** 在 engines/basalt 下挑版本号最高的可用引擎（vX.Y.Z/basalt-vX.Y.Z-windows-x64/bin/basalt.exe） */
function detectEngineSubdir(engineDir) {
  try {
    const vers = readdirSync(engineDir)
      .filter((d) => /^v\d+\.\d+\.\d+$/.test(d))
      .sort((a, b) => {
        const pa = a.slice(1).split('.').map(Number)
        const pb = b.slice(1).split('.').map(Number)
        for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
        return 0
      })
    for (const v of vers) {
      const sub = `${v}/basalt-${v}-windows-x64`
      if (existsSync(join(engineDir, sub, 'bin', 'basalt.exe'))) return sub
    }
  } catch { /* 目录不存在等 */ }
  return ''
}

class Qwen4Manager {
  constructor(cfg = {}) {
    this.engineDir = cfg.engineDir || 'D:/BaiduNetdiskDownload/Local-AI/engines/basalt'
    // 优先配置，其次自动挑最高版本（升级引擎只需解压，不用改代码），都没有就抛错
    const detected = cfg.engineSubdir || detectEngineSubdir(this.engineDir)
    if (!detected) throw new Error(`engines/basalt 下找不到可用的 basalt.exe（engineDir=${this.engineDir}）`)
    this.engineSubdir = detected
    this.baseURL = cfg.baseURL || 'http://127.0.0.1:18080/v1'
    this.cfgPack = cfg.packPath
    this.cfgPy = cfg.pythonExe
    this.configDir = join(this.engineDir, 'config')
    this.logDir = join(this.engineDir, 'logs')
    this.runDir = join(this.engineDir, 'run')
    this.stateFile = join(this.configDir, 'qwen4.json')
    this.child = null
    this.startedAt = 0
    this.lastError = ''
    this.reqCount = 0
    this.reqTokens = 0
    this.reqSeconds = 0
    for (const d of [this.configDir, this.logDir, this.runDir]) {
      try { mkdirSync(d, { recursive: true }) } catch {}
    }
  }

  exe() {
    return join(this.engineDir, this.engineSubdir, 'bin', 'basalt.exe')
  }

  defaults() {
    const d = { ...DEFAULT_PARAMS }
    if (this.cfgPack) d.packPath = this.cfgPack
    if (this.cfgPy) d.pythonExe = this.cfgPy
    return d
  }

  readParams() {
    let stored = {}
    try {
      if (existsSync(this.stateFile)) stored = JSON.parse(readFileSync(this.stateFile, 'utf8'))
    } catch { stored = {} }
    return { ...this.defaults(), ...stored }
  }

  writeParams(patch) {
    const clean = pickParams(patch)
    const next = { ...this.readParams(), ...clean }
    // profile 切换时套用预设（除非同一次调用显式给了对应字段）
    if (clean.profile && PROFILE_PRESETS[clean.profile]) {
      const preset = PROFILE_PRESETS[clean.profile]
      for (const [k, v] of Object.entries(preset)) {
        if (clean[k] === undefined) next[k] = v
      }
    }
    writeFileSync(this.stateFile, JSON.stringify(next, null, 2), 'utf8')
    return next
  }

  /** 拼 basalt.exe 的参数（顺序与 start-basalt.ps1 一致） */
  buildArgs(p) {
    const a = [
      'serve', p.packPath,
      '--python', p.pythonExe,
      '--host', '127.0.0.1',
      '--port', String(p.port),
      '--kv', p.kv,
      '--max-context', String(p.maxContext),
      '--ple-io', p.pleIo,
      '--spec', String(p.spec),
      '--drafter', p.drafter,
      '--max-running', String(p.maxRunning),
      '--expert-cache', String(p.expertCache),
      '--resident-experts',
      '--resident-budget-gib', String(p.residentBudgetGib),
      '--ram-reserve-mib', String(p.ramReserveMib),
      '--vram-reserve-mib', String(p.vramReserveMib),
    ]
    if (p.vision) a.push('--vision', 'dynamic')
    // Qwen4 专属：n-gram 表读取（SSD 直读时的行缓存与并发）
    if (p.pleRowCache !== undefined && p.pleRowCache !== null) a.push('--ple-row-cache', String(p.pleRowCache))
    if (p.pleInflight) a.push('--ple-inflight', String(p.pleInflight))
    // prompt 阶段 CPU 分担（probe 实测 0.55 比默认 0.60 快 33–40%）
    if (p.prefillCpuShare !== undefined && p.prefillCpuShare !== null) a.push('--prefill-cpu-share', String(p.prefillCpuShare))
    // token 总量持久化（引擎自己写，不依赖被吞掉的 stdout）
    if (p.totalsFile) a.push('--totals-file', p.totalsFile)
    if (p.routeTailSkip > 0) a.push('--route-tail-skip', String(p.routeTailSkip))
    if (p.routePrior > 0) a.push('--route-prior', String(p.routePrior))
    if (p.extraArgs) {
      const extra = String(p.extraArgs).split(/\s+/).filter(Boolean)
      a.push(...extra)
    }
    return a
  }

  async status() {
    const p = this.readParams()
    const up = await probeConnect(p.port, '127.0.0.1', 700)
    let model = null, ctx = null, modelsRaw = null
    if (up) {
      try {
        const r = await httpJson(`http://127.0.0.1:${p.port}/v1/models`, 3000)
        if (r.ok && r.data) {
          modelsRaw = r.data
          const first = (r.data.data || [])[0] || {}
          model = first.id ?? null
          ctx = first.meta?.n_ctx ?? null
        }
      } catch { /* ignore */ }
    }
    const logFile = latestLog(this.logDir)
    return {
      running: up && !!model,
      portOpen: up,
      model,
      contextWindow: ctx,
      baseURL: `http://127.0.0.1:${p.port}/v1`,
      params: p,
      profiles: PROFILE_PRESETS,
      engine: {
        exe: this.exe(),
        exists: existsSync(this.exe()),
        // 版本从实际目录名取（v0.7.3/basalt-v0.7.3-windows-x64 → Basalt 0.7.3）
        label: 'Basalt ' + (this.engineSubdir.match(/^v(\d+\.\d+\.\d+)/)?.[1] ?? 'unknown'),
        kind: 'basalt',
      },
      packExists: existsSync(p.packPath),
      packBytes: (() => { try { return statSync(p.packPath).size } catch { return 0 } })(),
      pid: this.child?.pid ?? null,
      uptimeSec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      lastError: this.lastError,
      logFile,
      logs: logFile ? readTail(logFile, 25) : [],
      requests: { count: this.reqCount, tokens: this.reqTokens, seconds: +this.reqSeconds.toFixed(2) },
    }
  }

  async start(patch) {
    // 首次启动（无 qwen4.json）：先按本机实测规律写入最佳参数，再叠加调用方覆盖
    if (!existsSync(this.stateFile)) {
      try {
        const probe = await this.stats()
        const rec = this.recommend(probe.vram?.totalMB, probe.sys?.ramTotalGB)
        writeFileSync(this.stateFile, JSON.stringify({ ...this.defaults(), ...rec }, null, 2), 'utf8')
      } catch { /* 探测失败则用 DEFAULT_PARAMS */ }
    }
    const p = Object.keys(patch || {}).length ? this.writeParams(patch) : this.readParams()
    if (!existsSync(this.exe())) throw new Error('引擎缺失：' + this.exe())
    if (!existsSync(p.packPath)) throw new Error('权重缺失：' + p.packPath)
    if (!existsSync(p.pythonExe)) throw new Error('venv python 缺失：' + p.pythonExe)
    // 启动前无条件清场（不依赖端口探测：卡在加载中的老组端口未 listen 会漏判）
    await this.stop()

    const args = this.buildArgs(p)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const logPath = join(this.logDir, `qwen4-${stamp}.log`)
    let fd = -1
    try { fd = openSync(logPath, 'a') } catch { fd = -1 }
    const stdio = fd >= 0 ? ['ignore', fd, fd] : 'ignore'

    const child = spawn(this.exe(), args, {
      cwd: join(this.engineDir, this.engineSubdir),
      windowsHide: true,
      stdio,
      detached: true,
      // 日志落到文件后 python 默认块缓冲（8KB 才刷），实测日志长期 0 字节。
      // 强制无缓冲 + utf-8，才有 hit%/acc/pcie 的历史可查。
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    })
    if (fd >= 0) { try { closeSync(fd) } catch {} }
    child.on('error', (e) => { this.lastError = String(e?.message ?? e) })
    child.unref()
    this.child = child
    this.startedAt = Date.now()
    this.lastError = ''
    writeFileSync(join(this.runDir, 'active.json'), JSON.stringify({
      pid: child.pid, port: p.port, pack: basename(p.packPath), args, logPath, startedAt: this.startedAt,
    }, null, 2), 'utf8')

    // 等端口起来（最多 90s：34 GB pack 首次加载约 30-40s）
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500))
      if (await probeConnect(p.port, '127.0.0.1', 600)) {
        try {
          const r = await httpJson(`http://127.0.0.1:${p.port}/v1/models`, 3000)
          if (r.ok) return await this.status()
        } catch { /* keep waiting */ }
      }
      if (child.exitCode !== null && child.exitCode !== 0) {
        this.lastError = 'engine exited with code ' + child.exitCode
        break
      }
    }
    return await this.status()
  }

  async stop() {
    const p = this.readParams()
    // basalt serve 是个双层结构：basalt.exe 主进程 + python.exe(serve.server) 子进程。
    // 只杀 python 会被主进程重新拉起，只杀 basalt.exe 又会漏掉 python —— 必须成组反复清。
    const killOnce = () => new Promise((resolve) => {
      const ps = [
        // 1) 端口占用者
        `Get-NetTCPConnection -LocalPort ${p.port} -State Listen -EA SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -EA SilentlyContinue }`,
        // 2) 所有 basalt.exe（含 serve 主进程）
        `Get-Process basalt -EA SilentlyContinue | Stop-Process -Force -EA SilentlyContinue`,
        // 3) basalt serve 的 python 子进程（靠命令行识别）
        `Get-CimInstance Win32_Process -Filter "name='python.exe'" -EA SilentlyContinue | Where-Object { $_.CommandLine -like '*serve.server*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -EA SilentlyContinue }`,
        // 4) 插件记录的 pid 树
        (this.child?.pid ? `taskkill /PID ${this.child.pid} /T /F 2>$null` : ''),
      ].filter(Boolean).join('; ')
      execFile('powershell', ['-NoProfile', '-Command', ps],
        { windowsHide: true, timeout: 20000 }, () => resolve())
    })

    for (let i = 0; i < 8; i++) {
      await killOnce()
      await new Promise((r) => setTimeout(r, 600))
      const alive = await new Promise((resolve) => {
        execFile('powershell', ['-NoProfile', '-Command',
          `$b=(Get-Process basalt -EA SilentlyContinue | Measure-Object).Count; $l=(Get-NetTCPConnection -LocalPort ${p.port} -State Listen -EA SilentlyContinue | Measure-Object).Count; "$b/$l"`,
        ], { windowsHide: true, timeout: 8000 }, (e, out) => resolve(String(out || '').trim()))
      })
      if (alive === '0/0') break
    }
    this.child = null
    this.startedAt = 0
    return await this.status()
  }

  async restart(patch) {
    await this.stop()
    await new Promise((r) => setTimeout(r, 1500))
    return await this.start(patch)
  }

  /** 采样系统资源（VRAM 尽量拿，拿不到返回 null） */
  async stats() {
    const st = await this.status()
    const totalMem = os.totalmem()
    const freeMem = os.freemem()
    let vram = null
    for (const smi of [
      'nvidia-smi',
      'C:/Windows/System32/nvidia-smi.exe',
      'C:/Program Files/NVIDIA Corporation/NVSMI/nvidia-smi.exe',
    ]) {
      const out = await new Promise((resolve) => {
        execFile(smi, ['--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'],
          { windowsHide: true, timeout: 4000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()))
      })
      if (out) {
        const [used, total, util, temp] = out.split(',').map((s) => Number(s.trim()))
        // 单独取显卡名（name 里可能带逗号，不能和数值放同一条 csv）
        const nameOut = await new Promise((resolve) => {
          execFile(smi, ['--query-gpu=name', '--format=csv,noheader'],
            { windowsHide: true, timeout: 4000 }, (err, stdout) => resolve(err ? '' : String(stdout).trim()))
        })
        vram = { usedMB: used, totalMB: total, utilPct: util, tempC: temp, name: nameOut || null }
        break
      }
    }
    return {
      ...st,
      sys: {
        ramTotalGB: +(totalMem / 2 ** 30).toFixed(1),
        ramFreeGB: +(freeMem / 2 ** 30).toFixed(1),
        ramUsedGB: +((totalMem - freeMem) / 2 ** 30).toFixed(1),
        loadavg: os.loadavg().map((n) => +n.toFixed(2)),
        cpus: os.cpus().length,
      },
      vram,
    }
  }

  recordRequest(tokens, seconds) {
    this.reqCount += 1
    this.reqTokens += tokens || 0
    this.reqSeconds += seconds || 0
  }

  /**
   * 按本机实测规律给出「最佳参数」。
   * 依据（RTX 5070 Ti Laptop 11.94 GiB / 31.5 GB RAM 实测）：
   *   · expertCache：12 GB 档实测 3434→3900 可用（vram_free 1404 MiB），4400 挤爆（9 tok/s）
   *   · residentBudgetGib：31.5 GB 机器实测 8 可用（8.84 GiB 常驻），9 被引擎拒（自算上限 8.8）
   *   · 长上下文：实测 70K 时 decode 105 tok/s（256K 配置），256K 是本卡现实上限
   */
  recommend(vramMB, ramGB) {
    const vram = Number(vramMB) || 12227
    const ram = Number(ramGB) || 31.5
    // 显存：扣掉 dense/运行/KV后按 1.69 MB/blob 折算；12 GB 档按实测钉在 3900
    const raw = Math.round(((vram - 3500) / 1.69) / 100) * 100
    const expertCache = vram <= 13000 ? 4400 : Math.max(2000, Math.min(10240, raw))
    // 系统内存：分段（实测 31.5 GB → 8 可用、9 崩）
    let residentBudgetGib
    if (ram >= 60) residentBudgetGib = 14
    else if (ram >= 44) residentBudgetGib = 9
    else if (ram >= 28) residentBudgetGib = 8
    else residentBudgetGib = 3
    const ramReserveMib = ram >= 60 ? 6144 : (ram >= 40 ? 5120 : 4096)
    const maxContext = 262144
    return {
      profile: 'balanced',
      port: 18080,
      maxContext,
      kv: 'int8',
      pleIo: 'direct',
      spec: 8,
      drafter: 'dflash2',
      expertCache,
      residentBudgetGib,
      ramReserveMib,
      vramReserveMib: 384,
      pleRowCache: 4000000,
      pleInflight: 512,
      prefillCpuShare: 0.55,
      maxRunning: 1,
      vision: true,
      routeTailSkip: 0,
      routePrior: 0,
      extraArgs: '',
    }
  }
}

// ── 监控页（自包含，轮询 API） ────────────────────────────────────────────

function monitorHtml(port) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Qwen4 监控</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark light}
body{margin:0;padding:18px;font:13px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;background:#0e1116;color:#d6dde8}
h1{font-size:15px;margin:0 0 12px;font-weight:600;letter-spacing:.3px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px;margin-bottom:16px}
.card{background:#161b22;border:1px solid #263041;border-radius:6px;padding:10px 12px}
.k{font-size:11px;opacity:.6;letter-spacing:.4px;text-transform:uppercase}
.v{font-size:17px;margin-top:3px;font-variant-numeric:tabular-nums}
.badge{display:inline-block;padding:1px 9px;border-radius:10px;font-size:11px;vertical-align:middle}
.up{background:#1c4429;color:#7fe08f}.down{background:#4a1f1f;color:#ff9a9a}
pre{background:#0a0d12;border:1px solid #263041;border-radius:6px;padding:10px;max-height:340px;overflow:auto;font-size:11px;white-space:pre-wrap;margin:0}
.bar{height:6px;background:#1f2833;border-radius:3px;overflow:hidden;margin-top:6px}
.bar>i{display:block;height:100%;background:linear-gradient(90deg,#3b82f6,#22d3ee)}
.row{display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin-bottom:10px;font-size:12px;opacity:.85}
button{background:#1f2937;color:inherit;border:1px solid #374151;border-radius:5px;padding:5px 13px;cursor:pointer;font:inherit}
button:hover{background:#273244}
</style></head><body>
<h1>Qwen4-35B-A3B · Basalt 监控 <span id="badge" class="badge down">…</span></h1>
<div class="row">
  <span id="model">—</span>
  <span id="url">—</span>
  <span id="uptime">—</span>
  <button id="btnStart" onclick="act('start')">▶ 启动服务</button>
  <button onclick="act('restart')">重启</button>
  <button onclick="act('stop')">停止</button>
  <a id="basaltDash" href="#" target="_blank" style="color:#7fb3ff;font-size:12px;margin-left:8px">Basalt 原生面板 ↗</a>
  <span id="msg" style="font-size:12px"></span>
</div>
<div id="hint" style="display:none;margin-bottom:14px;padding:10px 12px;border-radius:6px;background:rgba(200,140,40,.12);border:1px solid rgba(220,160,60,.35);font-size:12px"></div>
<div class="grid">
  <div class="card"><div class="k">decode 吞吐</div><div class="v" id="tps">—</div></div>
  <div class="card"><div class="k">请求数</div><div class="v" id="reqs">—</div></div>
  <div class="card"><div class="k">累计 token</div><div class="v" id="toks">—</div></div>
  <div class="card"><div class="k">VRAM</div><div class="v" id="vram">—</div><div class="bar"><i id="vrambar" style="width:0"></i></div></div>
  <div class="card"><div class="k">GPU 利用率 / 温度</div><div class="v" id="gpu">—</div></div>
  <div class="card"><div class="k">系统 RAM</div><div class="v" id="ram">—</div><div class="bar"><i id="rambar" style="width:0"></i></div></div>
  <div class="card"><div class="k">上下文</div><div class="v" id="ctx">—</div></div>
  <div class="card"><div class="k">权重</div><div class="v" id="pack">—</div></div>
</div>
<div class="k" style="margin-bottom:6px">引擎日志（尾 25 行）</div>
<pre id="logs">—</pre>
<script>
const API='/qwen4/api';
function q(id){return document.getElementById(id)}
function fmt(n,d=1){return n==null?'—':Number(n).toFixed(d)}
async function tick(){
  try{
    const r=await fetch(API+'/stats',{cache:'no-store'});
    const s=await r.json();
    q('badge').textContent=s.running?'RUNNING':'STOPPED';
    q('badge').className='badge '+(s.running?'up':'down');
    var bs=document.getElementById('btnStart');
    if(bs){
      if(s.running){bs.style.background='#1f2937';bs.textContent='▶ 启动服务（已在运行）'}
      else{bs.style.background='#2563eb';bs.textContent=s.portOpen?'▶ 启动服务（加载中…）':'▶ 启动服务'}
    }
    var bd=document.getElementById('basaltDash');
    if(bd && s.params) bd.href='http://127.0.0.1:'+s.params.port+'/';
    var hd=document.getElementById('hint');
    if(hd){
      if(s.running){hd.style.display='none'}
      else{
        hd.style.display='block';
        var p=s.params||{};
        hd.innerHTML='<b>服务未运行</b> —— 点「▶ 启动服务」拉起 Basalt 引擎<br>'+
          '<span style="opacity:.75">将用：'+String(p.packPath||'').split(/[\\\\/]/).pop()+
          ' · ctx '+p.maxContext+' · '+p.kv+' · cache '+p.expertCache+
          ' · RAM '+p.residentBudgetGib+' GiB · 端口 '+p.port+'</span>'+
          (s.packExists?'':'<br><span style="color:#ff9a9a">警告：权重文件不存在</span>');
      }
    }
    q('model').textContent=s.model||'未加载';
    q('url').textContent=s.baseURL||'—';
    q('uptime').textContent=s.uptimeSec?('已运行 '+Math.floor(s.uptimeSec/60)+'m '+(s.uptimeSec%60)+'s'):'—';
    const rr=s.requests||{};
    const avg=rr.seconds>0?(rr.tokens/rr.seconds):null;
    q('tps').textContent=avg?fmt(avg)+' tok/s':'—';
    q('reqs').textContent=rr.count??'—';
    q('toks').textContent=(rr.tokens??0).toLocaleString();
    if(s.vram){
      q('vram').textContent=fmt(s.vram.usedMB/1024)+' / '+fmt(s.vram.totalMB/1024)+' GiB';
      q('vrambar').style.width=(s.vram.usedMB/s.vram.totalMB*100).toFixed(1)+'%';
      q('gpu').textContent=(s.vram.utilPct??'—')+'% · '+(s.vram.tempC??'—')+'°C';
    } else { q('vram').textContent='n/a'; q('gpu').textContent='n/a'; }
    if(s.sys){
      q('ram').textContent=fmt(s.sys.ramUsedGB)+' / '+fmt(s.sys.ramTotalGB)+' GB';
      q('rambar').style.width=(s.sys.ramUsedGB/s.sys.ramTotalGB*100).toFixed(1)+'%';
    }
    q('ctx').textContent=s.contextWindow?String(s.contextWindow):'—';
    q('pack').textContent=s.packExists?(fmt(s.packBytes/2**30)+' GiB'):'缺失';
    q('logs').textContent=(s.logs||[]).slice(-25).join('\\n')||'—';
  }catch(e){
    q('badge').textContent='OFFLINE'; q('badge').className='badge down';
    q('msg').textContent=String(e.message||e);
  }
}
async function act(action){
  q('msg').textContent=action+'…';
  try{
    const r=await fetch(API+'/engine',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action})});
    const j=await r.json();
    q('msg').textContent=j.error?('失败: '+j.error):(action+' 完成');
  }catch(e){ q('msg').textContent='失败: '+(e.message||e) }
  setTimeout(tick,800);
}
tick(); setInterval(tick,2000);
</script></body></html>`
}

// ── 插件主体 ──────────────────────────────────────────────────────────────

export function apply(ctx, config = {}) {
  try {
  const cfg = config || {}
  const manager = new Qwen4Manager(cfg)

  // 1) HTTP API + 监控页（webServer 可用时注册；不可用则仅保留工具面）
  if (ctx.webServer) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const url = String(req.url ?? '')
      const rawPath = url.split('?')[0]
      const sub = rawPath.startsWith(API_PREFIX) ? (rawPath.slice(API_PREFIX.length) || '/') : rawPath
      const method = (req.method || 'GET').toUpperCase()
      try {
        if (sub === '/monitor' || sub === '/') {
          return htmlRes(res, 200, monitorHtml(manager.readParams().port))
        }
        if (sub === '/state' && method === 'GET') {
          const st = await manager.status()
          // 工具裁剪诊断：total=DSH 传入数，kept=实际发给引擎的数
          st.toolRouting = {
            adapterActive: adapterRef !== null,
            adapterRegError,
            lastStat: adapterRef?.lastToolStat ?? null,
            lastProbe: adapterRef?.lastToolProbe ?? null,
            allowCount: Array.isArray(adapterRef?.toolAllow) ? adapterRef.toolAllow.length : 0,
          }
          return jsonRes(res, 200, st)
        }
        if (sub === '/stats' && method === 'GET') {
          return jsonRes(res, 200, await manager.stats())
        }
        if (sub === '/logs' && method === 'GET') {
          const st = await manager.status()
          return jsonRes(res, 200, { logFile: st.logFile, lines: st.logs })
        }
        if (sub === '/params' && method === 'GET') {
          return jsonRes(res, 200, { params: manager.readParams(), presets: PROFILE_PRESETS, defaults: DEFAULT_PARAMS })
        }
        if (sub === '/params' && method === 'POST') {
          const body = await readJsonBody(req)
          const patch = { ...body }
          const restartNow = patch.restartNow === true
          delete patch.restartNow
          const next = manager.writeParams(patch)
          if (restartNow) {
            const st = await manager.restart()
            return jsonRes(res, 200, { ok: true, params: next, restarted: true, running: st.running })
          }
          return jsonRes(res, 200, { ok: true, params: next, restarted: false, note: '下次 start/restart 生效' })
        }
        if (sub === '/engine' && method === 'POST') {
          const body = await readJsonBody(req)
          const action = String(body.action || 'status')
          if (action === 'stop') {
            const st = await manager.stop()
            return jsonRes(res, 200, { ok: true, action, running: st.running })
          }
          if (action === 'start') {
            const st = await manager.start(body.params || {})
            return jsonRes(res, 200, { ok: true, action, running: st.running, model: st.model, contextWindow: st.contextWindow, lastError: st.lastError })
          }
          if (action === 'restart') {
            const st = await manager.restart(body.params || {})
            return jsonRes(res, 200, { ok: true, action, running: st.running, model: st.model, contextWindow: st.contextWindow, lastError: st.lastError })
          }
          if (action === 'status') {
            return jsonRes(res, 200, { ok: true, action, ...(await manager.status()) })
          }
          return jsonRes(res, 400, { error: 'unknown action: ' + action })
        }
        if (sub === '/bench' && method === 'POST') {
          const body = await readJsonBody(req)
          const out = await runBench(manager, body)
          return jsonRes(res, 200, out)
        }
        if (sub === '/presets' && method === 'GET') {
          return jsonRes(res, 200, { presets: PROFILE_PRESETS, defaults: DEFAULT_PARAMS })
        }
        if (sub === '/recommend' && method === 'GET') {
          const st = await manager.stats()
          const vramMB = st.vram?.totalMB || 12227
          const ramGB = st.sys?.ramTotalGB || 31.5
          const recommended = manager.recommend(vramMB, ramGB)
          return jsonRes(res, 200, {
            device: {
              vramMB,
              vramGB: +(vramMB / 1024).toFixed(1),
              gpuName: st.vram?.name || null,
              ramTotalGB: ramGB,
              cpuCores: st.sys?.cpus || null,
            },
            recommended,
            current: manager.readParams(),
            notes: [
              'expertCache 12GB 档实测钉 4400（vram_free 964 MiB，SSD 997）；4500 亦可（796 MiB）',
              'residentBudgetGib 分段：<28GB→3 / 28-44→8 / 44-60→9 / ≥60→14（31.5GB 取 8 实测稳，9 被引擎拒）',
              'kv=int8 是 12GB 卡的默认；pleIo=direct 让 19 GiB n-gram 表留在 SSD，不吃 RAM',
            ],
          })
        }
        return jsonRes(res, 404, { error: 'unknown route', sub })
      } catch (e) {
        return jsonRes(res, 500, { error: String(e?.message ?? e) })
      }
    },
  }), 'dsh-qwen4-basalt: api')
  }

  // 1.5) 监控页（独立前缀，避免与 /qwen4/api 抢匹配）
  if (ctx.webServer) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/qwen4/monitor',
      handler: async (req, res) => {
        htmlRes(res, 200, monitorHtml(manager.readParams().port))
      },
    }), 'dsh-qwen4-basalt: monitor-page')
  }

  // 1.6) 请求统计落盘（P3-2）
  // 引擎的 stdout 被原生层吞掉（实测日志恒为 0 字节），拿不到 hit%/acc/pcie 历史。
  // 改为轮询 /metrics 的 requests 数组，把新出现的请求行 append 成 jsonl，供趋势分析。
  ctx.effect(() => {
    const seen = new Set()
    const tick = async () => {
      try {
        const p = manager.readParams()
        const r = await httpJson(`http://127.0.0.1:${p.port}/metrics`, 2500)
        const rows = r?.data?.requests
        if (!Array.isArray(rows)) return
        for (const row of rows) {
          const key = `${row.id}:${row.time}`
          if (seen.has(key)) continue
          seen.add(key)
          appendFileSync(STATS_FILE, JSON.stringify({
            at: new Date().toISOString(),
            model: r.data?.engine?.model ?? null,
            expert_slots: r.data?.engine?.expert_slots ?? null,
            vram_free_mib: r.data?.engine?.vram_free_mib ?? null,
            ...row,
          }) + '\n')
        }
        if (seen.size > 800) {
          const keep = [...seen].slice(-300)
          seen.clear()
          for (const k of keep) seen.add(k)
        }
      } catch { /* 引擎没起/端口关：静默 */ }
    }
    const timer = setInterval(tick, 15000)
    return () => clearInterval(timer)
  }, 'dsh-qwen4-basalt: stats-poller')

  // 2) 工具：状态
  ctx.effect(() => ctx.tools.register(tool({
    name: 'qwen4_status',
    description: 'Qwen4-35B-A3B（Basalt）状态：运行/模型/上下文/参数/资源/日志尾。',
    parameters: {},
    output: OUT,
    async execute() {
      const st = await manager.stats()
      return txt({
        running: st.running,
        model: st.model,
        contextWindow: st.contextWindow,
        baseURL: st.baseURL,
        uptimeSec: st.uptimeSec,
        params: st.params,
        pack: { exists: st.packExists, gib: +(st.packBytes / 2 ** 30).toFixed(2), path: st.params.packPath },
        engine: st.engine,
        sys: st.sys,
        vram: st.vram,
        requests: st.requests,
        lastError: st.lastError || null,
        recentLogs: st.logs.slice(-10),
      })
    },
  })), 'dsh-qwen4-basalt: qwen4_status')

  // 3) 工具：启停
  ctx.effect(() => ctx.tools.register(tool({
    name: 'qwen4_engine',
    description: 'Qwen4 引擎一键启停：action=start|stop|restart|status。可同时传任意参数（port/maxContext/kv/spec/expertCache/residentBudgetGib…），start/restart 会先落盘再生效。',
    parameters: {
      action: { type: 'string', required: true, description: 'start | stop | restart | status' },
      port: { type: 'number', description: '端口（默认 18080）' },
      maxContext: { type: 'number', description: '上下文（默认 262144）' },
      kv: { type: 'string', description: 'KV 量化：int8（默认）| fp16 | nvfp4 | q4_0 | k8v4' },
      pleIo: { type: 'string', description: 'n-gram 表读取：direct（默认，走 SSD）| ram' },
      spec: { type: 'number', description: '投机窗口（默认 8；0=关）' },
      drafter: { type: 'string', description: 'dflash2（默认）| mtp' },
      expertCache: { type: 'number', description: '显存专家数（本机最优 3900；4400 会挤爆）' },
      residentBudgetGib: { type: 'number', description: 'RAM 里放多少 GiB 专家（本机最优 8，上限约 8.8）' },
      ramReserveMib: { type: 'number', description: '留给系统的最小 RAM（默认 4096）' },
      pleRowCache: { type: 'number', description: 'n-gram 行缓存行数（默认 4000000，0=关）' },
      pleInflight: { type: 'number', description: 'SSD 并发读 n-gram 行（默认 512）' },
      prefillCpuShare: { type: 'number', description: 'prompt 阶段 CPU 分担比例（默认 0.55）' },
      maxRunning: { type: 'number', description: '并发槽（默认 1）' },
      vision: { type: 'boolean', description: '开图片输入（--vision dynamic）' },
    },
    output: OUT,
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {}
      const action = String(a.action || 'status')
      const patch = pickParams(a)
      if (action === 'status') return txt(await manager.status())
      if (action === 'stop') { const st = await manager.stop(); return txt({ ok: true, action, running: st.running }) }
      if (action === 'start') { const st = await manager.start(patch); return txt({ ok: true, action, running: st.running, model: st.model, contextWindow: st.contextWindow, lastError: st.lastError || null }) }
      if (action === 'restart') { const st = await manager.restart(patch); return txt({ ok: true, action, running: st.running, model: st.model, contextWindow: st.contextWindow, lastError: st.lastError || null }) }
      throw new Error('unknown action: ' + action)
    },
  })), 'dsh-qwen4-basalt: qwen4_engine')

  // 4) 工具：参数
  ctx.effect(() => ctx.tools.register(tool({
    name: 'qwen4_params',
    description: 'Qwen4 参数读写：action=get|set|defaults|presets。profile 三档 safe/balanced/fast 会覆盖 expertCache/residentBudgetGib/ramReserveMib。',
    parameters: {
      action: { type: 'string', required: true, description: 'get | set | defaults | presets' },
      profile: { type: 'string', description: 'safe | balanced | fast' },
      packPath: { type: 'string', description: '.basalt 权重路径' },
      port: { type: 'number' },
      maxContext: { type: 'number' },
      kv: { type: 'string' },
      pleIo: { type: 'string' },
      spec: { type: 'number' },
      drafter: { type: 'string' },
      expertCache: { type: 'number' },
      residentBudgetGib: { type: 'number' },
      ramReserveMib: { type: 'number' },
      vramReserveMib: { type: 'number' },
      pleRowCache: { type: 'number', description: 'n-gram 行缓存行数（默认 4000000，0=关）' },
      pleInflight: { type: 'number', description: 'SSD 并发读 n-gram 行（默认 512）' },
      prefillCpuShare: { type: 'number', description: 'prompt 阶段 CPU 分担（默认 0.55，0..1 小数）' },
      totalsFile: { type: 'string', description: 'token 总量持久化文件路径' },
      maxRunning: { type: 'number' },
      vision: { type: 'boolean' },
      routeTailSkip: { type: 'number', description: '有损加速：丢掉低权重的缺失专家（0=关，1..7）' },
      routePrior: { type: 'number', description: '有损加速：偏好已在显存的专家（0=关）' },
      extraArgs: { type: 'string', description: '追加到 basalt serve 的原始参数' },
      restartNow: { type: 'boolean', description: 'set 后立即重启（默认 false）' },
    },
    output: OUT,
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {}
      const action = String(a.action || 'get')
      if (action === 'defaults') return txt(DEFAULT_PARAMS)
      if (action === 'presets') return txt({ presets: PROFILE_PRESETS, defaults: DEFAULT_PARAMS })
      if (action === 'get') return txt(manager.readParams())
      const patch = pickParams(a)
      const next = manager.writeParams(patch)
      if (a.restartNow === true) {
        const st = await manager.restart()
        return txt({ ok: true, params: next, restarted: true, running: st.running })
      }
      return txt({ ok: true, params: next, restarted: false, note: '下次 start/restart 生效' })
    },
  })), 'dsh-qwen4-basalt: qwen4_params')

  // 5) 工具：测速
  ctx.effect(() => ctx.tools.register(tool({
    name: 'qwen4_bench',
    description: '跑一轮 Qwen4 测速：kind=prose|code|zh，runs 轮（默认 2），返回中位 tok/s。要求服务已启动。',
    parameters: {
      kind: { type: 'string', description: 'prose | code | zh（默认 prose）' },
      runs: { type: 'number', description: '轮数（默认 2，最多 6）' },
      maxTokens: { type: 'number', description: '每轮输出 token（默认 300）' },
    },
    output: OUT,
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {}
      return txt(await runBench(manager, {
        kind: a.kind || 'prose',
        runs: Math.min(6, Math.max(1, Number(a.runs) || 2)),
        maxTokens: Math.min(1024, Math.max(64, Number(a.maxTokens) || 300)),
      }))
    },
  })), 'dsh-qwen4-basalt: qwen4_bench')

  // 6) 工具：日志
  ctx.effect(() => ctx.tools.register(tool({
    name: 'qwen4_logs',
    description: '读 Qwen4 引擎日志尾（默认 40 行）。',
    parameters: { lines: { type: 'number', description: '行数（默认 40，最多 200）' } },
    output: OUT,
    async execute(args) {
      const n = Math.min(200, Math.max(1, Number(args?.lines) || 40))
      const f = latestLog(manager.logDir)
      if (!f) return txt({ logFile: null, lines: [] })
      return txt({ logFile: f, lines: readTail(f, n) })
    },
  })), 'dsh-qwen4-basalt: qwen4_logs')

  // 7) 可选：自带适配器（默认关闭，避免与 llm-pi-ai 的 local-qwen4 冲突）
  if (cfg.registerAdapter === true && ctx.llm) {
    // provider 名固定为 qwen4（cfg.provider 仅用于覆盖）
    const provider = cfg.provider || 'qwen4'
    // 设计：qwen4 完全由本 adapter 注册，llm-pi-ai.providers 里**不声明**它。
    //   · adapter 注册的 provider 会进 LlmRuntime.adapters，
    //     而 listProviders() 正是读 adapters —— 模型选择器因此能看到，
    //     显示名就是下面 Qwen4Adapter.providerInfo() 返回的 displayName
    //     （历史上「Qwen4-35B (工具精简·省上下文)」就是这样出现的）。
    //   · 一旦 pi-ai 也声明了 qwen4，registerAdapter 会抛
    //     "an adapter for provider \"qwen4\" is already registered"
    //     （prepareRoutes 不允许覆盖已占用的 route），
    //     而且抛错会中断本插件 apply 的后续步骤、把模型选择器打崩。
    //   所以这里不做 already 跳过，直接注册；失败才落盘报错。
    const adapter = new Qwen4Adapter({
      manager,
      baseURL: () => `http://127.0.0.1:${manager.readParams().port}/v1`,
      displayName: cfg.displayName || 'Qwen4-35B-A3B（Basalt）',
      toolAllow: cfg.toolAllow,
      attachments: ctx.attachments,
    })
    ctx.effect(() => {
      try {
        const dispose = ctx.llm.registerAdapter([provider], adapter)
        adapterRef = adapter
        adapterRegError = null
        try {
          appendFileSync('D:/BaiduNetdiskDownload/Local-AI/_work/qwen4-plugin-error.log',
            `[${new Date().toISOString()}] adapter 注册成功 provider=${provider} name=${cfg.displayName || '(default)'}\n`, 'utf8')
        } catch { /* ignore */ }
        return () => {
          adapterRef = null
          try { dispose() } catch { /* ignore */ }
        }
      } catch (e) {
        adapterRef = null
        adapterRegError = String(e?.message ?? e)
        try {
          appendFileSync('D:/BaiduNetdiskDownload/Local-AI/_work/qwen4-plugin-error.log',
            `[${new Date().toISOString()}] adapter 注册失败 provider=${provider}: ${adapterRegError}\n`, 'utf8')
        } catch { /* ignore */ }
        ctx.logger?.warn?.(`dsh-qwen4-basalt: adapter 注册失败 ${adapterRegError}`)
        return () => {}
      }
    }, 'dsh-qwen4-basalt: adapter')
  }

  if (cfg.autoStart === true) {
    manager.start().catch((e) => ctx.logger?.warn?.(`dsh-qwen4-basalt autoStart: ${String(e)}`))
  }
  } catch (e) {
    // 把真实加载错误落盘，便于在 desktop profile 下排障
    try {
      writeFileSync('D:/BaiduNetdiskDownload/Local-AI/_work/qwen4-plugin-error.log',
        new Date().toISOString() + ' ' + (e?.stack || String(e)) + '\n', { flag: 'a' })
    } catch { /* ignore */ }
    throw e
  }
}

// ── 测速 ──────────────────────────────────────────────────────────────────

const BENCH_PROMPTS = {
  prose: 'Write a flowing essay about the history of glassblowing, with dates and names.',
  code: 'Write a Python function that parses nested JSON into a flat dict with dotted keys. Include unit tests.',
  zh: '用中文详细描写一个老式机械钟表修复师的工作过程，约三百字。',
}

async function runBench(manager, { kind = 'prose', runs = 2, maxTokens = 300 } = {}) {
  const st = await manager.status()
  if (!st.running || !st.model) throw new Error('服务未启动，先 qwen4_engine action=start')
  const prompt = BENCH_PROMPTS[kind] || BENCH_PROMPTS.prose
  const url = `http://127.0.0.1:${st.params.port}/v1/chat/completions`
  const results = []
  for (let i = 0; i < runs + 1; i++) {
    const t0 = Date.now()
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: st.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
      }),
    })
    const data = await r.json()
    const dt = (Date.now() - t0) / 1000
    const toks = data?.usage?.completion_tokens || 0
    if (i === 0) continue // 首轮预热不计
    results.push({ tokens: toks, seconds: +dt.toFixed(2), tps: +(toks / dt).toFixed(1) })
    manager.recordRequest(toks, dt)
  }
  const sorted = results.map((r) => r.tps).sort((a, b) => a - b)
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
  return { kind, runs: results, medianTps: median, model: st.model, contextWindow: st.contextWindow }
}

// ── 工具形态适配（与 dsh-tools 的 tool() 契约对齐） ────────────────────────

const OUT = {
  schema: { type: 'string' },
  render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }],
}

function txt(obj) {
  return typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)
}

function tool(def) {
  return { ...def, parameters: toSchema(def.parameters || {}) }
}

/** 把 {k:{type,required,description}} 投影成 JSON Schema（去掉 required 字段本身） */
function toSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, field] of Object.entries(spec ?? {})) {
    const { required: req, ...rest } = field
    properties[key] = rest
    if (req === true) required.push(key)
  }
  return required.length
    ? { type: 'object', properties, required }
    : { type: 'object', properties }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = ''
    req.on('data', (c) => { buf += c; if (buf.length > 1.5e6) { reject(new Error('body too large')); req.destroy() } })
    req.on('end', () => {
      try { resolve(buf ? JSON.parse(buf) : {}) } catch (e) { reject(new Error('invalid JSON: ' + e.message)) }
    })
    req.on('error', reject)
  })
}

// ── 思考档位（Qwen4 encoder × Basalt 0.7.x：真 4 档） ──────────────────────
// Qwen4 官方 encoder（serve/models/qwen4_encoding.py）只认
//   xhigh / high / low / off，写成 system 指令 "Reasoning effort is set to X."
// 引擎层别名：max→xhigh、medium→high、none/minimal→off、数字→400。
// 坑：enable_thinking=True 与 reasoning_effort=off 同传会 400
//     （THINKING_MAPPING (True,"off") → None → conflict），所以只传 effort 一个字段。
const THINK_DEFAULT = 'high'
/** DSH 档位 id → 引擎 reasoning_effort（兼容历史 id：on / medium / max …） */
const EFFORT_TO_ENGINE = {
  off: 'off', none: 'off', minimal: 'off', disabled: 'off', false: 'off',
  low: 'low',
  medium: 'high', high: 'high', on: 'high',
  max: 'xhigh', maximum: 'xhigh', xhigh: 'xhigh',
}
function toEngineEffort(v) {
  if (v === undefined || v === null || v === '') return THINK_DEFAULT
  const k = String(v).trim().toLowerCase()
  return EFFORT_TO_ENGINE[k] ?? THINK_DEFAULT
}

// ── 可选适配器（registerAdapter=true 时启用） ──────────────────────────────

class Qwen4Adapter {
  constructor({ manager, baseURL, displayName, toolAllow, attachments }) {
    this.manager = manager
    this.baseURL = baseURL
    this.displayName = displayName
    this.toolAllow = toolAllow
    // 附件库：把 DSH 的 image block（内容寻址 ref）转换成 Basalt 认的 data URL。
    // DSH 内部格式是 { type:'image', attachment:{ attachmentId:'sha256:…', mediaType, … } }，
    // 不含任何 base64；provider adapter 必须自己取字节并编码。
    this.attachments = attachments
    this.lastToolStat = null
  }

  /**
   * 把 DSH 的 messages 转成 OpenAI chat/completions 的 content 数组格式。
   * 关键差异：DSH 的 image block 只有附件引用，OpenAI 要 image_url + data URL。
   * 取字节走 ctx.attachments.readImage()，它会校验 sha256 与尺寸。
   * @param {Array} messages - DSH 传入的 messages
   * @param {AbortSignal} [signal] - 取消信号
   * @returns {Promise<Array>} 转换后的 messages
   */
  async convertMessages(messages, signal) {
    if (!Array.isArray(messages) || messages.length === 0) return messages
    const out = []
    for (const m of messages) {
      if (!m || !Array.isArray(m.content)) { out.push(m); continue }
      let changed = false
      const parts = []
      for (const b of m.content) {
        if (b && b.type === 'image' && b.attachment) {
          changed = true
          try {
            if (!this.attachments || typeof this.attachments.readImage !== 'function') {
              throw new Error('attachments service unavailable')
            }
            const stored = await this.attachments.readImage(b.attachment, signal)
            const bytes = stored?.data ?? stored?.bytes
            if (!bytes) throw new Error('readImage returned no data')
            const b64 = Buffer.from(bytes).toString('base64')
            const mt = stored?.ref?.mediaType || b.attachment.mediaType || 'image/png'
            parts.push({ type: 'image_url', image_url: { url: `data:${mt};base64,${b64}` } })
          } catch (e) {
            // 单张图失败不拖垮整轮：降级成文本占位，让模型知道有图但读不到
            parts.push({ type: 'text', text: `[image unavailable: ${String(e?.message ?? e)}]` })
          }
          continue
        }
        if (b && b.type === 'text') {
          parts.push({ type: 'text', text: String(b.text ?? '') })
          continue
        }
        // tool_use / tool_result 等结构原样保留
        parts.push(b)
      }
      out.push(changed ? { ...m, content: parts } : m)
    }
    return out
  }

  providerInfo(provider) {
    return { id: provider, name: this.displayName }
  }

  providerRetryPolicy() {
    return { mode: 'normal', maxRetries: 1, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 5000, jitterRatio: 0.1 }
  }

  imageRequestPricing(provider, model) {
    // DSH 用这个估算图片在上下文里占多少 token。报 0 会让预算算少，
    // 长会话带上几张图就容易撞 max_tokens。按 Qwen 系视觉 patch 估算：
    // 每 28×28 像素一个视觉 token（Qwen2-VL 系列的 patch 尺寸）。
    return {
      priceImages: (imgs) => (Array.isArray(imgs) ? imgs : []).map((im) => {
        const w = Number(im?.width) || 1024
        const h = Number(im?.height) || 1024
        const visualTokens = Math.ceil(w / 28) * Math.ceil(h / 28)
        return { visualTokens, text: `[image ${w}x${h}]` }
      }),
    }
  }

  async resolveModel(provider, model) {
    let ctx = 131072
    try {
      const st = await this.manager.status()
      if (st?.contextWindow) ctx = st.contextWindow
    } catch { /* 引擎没起用默认 */ }
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: ctx },
      defaultMaxTokens: 16384,
      reasoning: {
        // Qwen4 原生 4 档：xhigh / high / low / off，默认 high。
        // 档位由引擎的 Qwen4 encoder 写成 system 指令，真实生效（0.7.x）。
        efforts: [
          { id: 'off', name: 'off — 关闭思考，直接作答' },
          { id: 'low', name: 'low — 最小思考，最快' },
          { id: 'high', name: 'high — 默认，常规任务' },
          { id: 'xhigh', name: 'xhigh — 最高档，复杂任务质量优先' },
        ],
        defaultEffort: THINK_DEFAULT,
      },
    }
  }

  async prepareCall(provider, model) {
    const info = await this.resolveModel(provider, model)
    return { model: info, stream: (options) => this.stream(options) }
  }

  /**
   * 工具路由：只保留核心白名单，其余从 schema 里摘掉。
   * 命中规则：工具名精确匹配，或以 `prefix:` 形式前缀匹配。
   * toolAllow 为空数组 = 不过滤（退回原生全量）。
   */
  trimTools(tools) {
    const allow = this.toolAllow
    // 埋点：记录原始结构，供 /qwen4/api/state 查为什么没裁掉
    this.lastToolProbe = {
      at: Date.now(),
      total: Array.isArray(tools) ? tools.length : -1,
      firstKeys: Array.isArray(tools) && tools[0] && typeof tools[0] === 'object'
        ? Object.keys(tools[0]).slice(0, 8) : null,
      firstName: Array.isArray(tools) && tools[0]
        ? (tools[0]?.function?.name ?? tools[0]?.name ?? null) : null,
      allowCount: Array.isArray(allow) ? allow.length : -1,
    }
    if (!Array.isArray(allow) || allow.length === 0) {
      this.lastToolProbe.kept = this.lastToolProbe.total
      this.lastToolProbe.reason = 'toolAllow 为空，未过滤'
      return tools
    }
    const exact = new Set(allow.filter((n) => !n.includes('*')))
    const prefixes = allow.filter((n) => n.endsWith('*')).map((n) => n.slice(0, -1))
    const kept = []
    for (const t of tools) {
      const name = t?.function?.name ?? t?.name
      if (!name) continue
      if (exact.has(name) || prefixes.some((p) => name.startsWith(p))) kept.push(t)
    }
    this.lastToolProbe.kept = kept.length
    this.lastToolProbe.reason = kept.length ? 'ok' : '无命中（名字不匹配）'
    return kept
  }

  async listModels(provider) {
    try {
      const st = await this.manager.status()
      if (st.model) return [{ provider, id: st.model, name: st.model + '（运行中）' }]
    } catch { /* ignore */ }
    return []
  }

  /** 极简流式：把 OpenAI SSE 映射成 DSH chunk（签名必须是 stream(options)） */
  async *stream(options = {}) {
    const url = `${this.baseURL()}/chat/completions`
    let model = options.model
    if (!model) {
      try { model = (await this.listModels('qwen4'))[0]?.id } catch { /* ignore */ }
    }
    const body = {
      model,
      // 图片必须先转：DSH 的 image block 只带内容寻址引用（sha256），
      // Basalt 要 data URL / http(s) / 本地路径。这里换成 image_url 的 data URL。
      // 浅拷贝：下面会按思考档位注入提示，不能污染调用方传进来的 messages
      messages: await this.convertMessages(options.messages, options.signal),
      max_tokens: options.maxTokens,
      stream: true,
    }
    if (options.stop) body.stop = options.stop
    // OpenAI 流式默认不回 usage —— 必须显式要，否则 DSH 没有速度/上下文统计
    body.stream_options = { include_usage: true }
    // 工具路由：本地模型只喂核心工具白名单，避免 62K+ 的工具定义吃掉上下文。
    // 只作用于本 adapter 暴露的 provider（qwen4），云端模型完全不受影响。
    if (options.tools?.length) {
      const trimmed = this.trimTools(options.tools)
      if (trimmed.length) body.tools = trimmed
      this.lastToolStat = { total: options.tools.length, kept: trimmed.length }
    }
    // 思考档位 + 采样：Qwen4 官方按模式给两套采样参数
    //   thinking（low/high/xhigh）: temp 1.0 / top_p 0.95 / top_k 20 / presence 0
    //   off                        : temp 0.7 / top_p 0.80 / top_k 20 / presence 1.5
    // 调用方显式给的 temperature/topP/topK/presencePenalty 优先，其余用官方档位值。
    const effort = toEngineEffort(options.reasoningEffort ?? options.reasoning_effort)
    const preset = effort === 'off'
      ? { temperature: 0.7, top_p: 0.80, top_k: 20, presence_penalty: 1.5 }
      : { temperature: 1.0, top_p: 0.95, top_k: 20, presence_penalty: 0.0 }
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    body.temperature = num(options.temperature) ?? preset.temperature
    body.top_p = num(options.topP ?? options.top_p) ?? preset.top_p
    body.top_k = num(options.topK ?? options.top_k) ?? preset.top_k
    body.presence_penalty = num(options.presencePenalty ?? options.presence_penalty) ?? preset.presence_penalty
    // 思考档位：Qwen4 走 reasoning_effort（encoder 写成 system 指令）
    // 只传这一个字段，不同时传 enable_thinking —— 避免 (True,"off") 的 conflict 400
    // preserve_thinking=false：历史思考不留在 prompt 里，长会话省 10-30% 上下文
    body.chat_template_kwargs = {
      reasoning_effort: effort,
      preserve_thinking: false,
    }
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (e) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'qwen4 connect failed: ' + String(e?.message ?? e), code: 'QWEN4_CONNECT' } } }
      return
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `qwen4 ${res.status}: ${t.slice(0, 300)}`, code: 'QWEN4_HTTP', status: res.status } } }
      return
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let textStarted = false
    let reasonStarted = false
    let textIndex = 0
    let reasonIndex = -1
    let textBuf = ''
    let reasonBuf = ''
    let usage = null
    let finishReason = null
    // 原生 tool_calls 按 index 累积（流式分片：首包给 id+name，后续只给 arguments 片段）
    const toolCalls = new Map()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') continue
        let ev
        try { ev = JSON.parse(payload) } catch { continue }
        if (ev.usage) usage = ev.usage
        const ch = ev.choices?.[0]
        if (ch?.finish_reason) finishReason = ch.finish_reason
        const d = ch?.delta || {}
        const think = d.reasoning_content ?? d.reasoning
        if (think) {
          if (!reasonStarted) {
            reasonStarted = true
            reasonIndex = textStarted ? 1 : 0
            yield { type: 'block-start', index: reasonIndex, blockType: 'reasoning' }
          }
          reasonBuf += String(think)
          yield { type: 'reasoning-delta', index: reasonIndex, text: String(think) }
        }
        if (typeof d.content === 'string' && d.content.length) {
          if (reasonStarted && !textStarted) {
            yield { type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: reasonBuf } }
          }
          if (!textStarted) {
            textStarted = true
            textIndex = reasonStarted ? 1 : 0
            yield { type: 'block-start', index: textIndex, blockType: 'text' }
          }
          textBuf += d.content
          yield { type: 'text-delta', index: textIndex, text: d.content }
        }
        if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
          for (const tc of d.tool_calls) {
            const idx = tc.index ?? 0
            const prev = toolCalls.get(idx) || { id: undefined, name: undefined, args: '' }
            if (typeof tc.id === 'string' && tc.id) prev.id = tc.id
            if (typeof tc.function?.name === 'string' && tc.function.name) prev.name = tc.function.name
            // DSH 硬性要求：每个 tool-call-delta 都必须带字符串 id。
            // 流式下 id/name 只在首包出现，后续包只给 arguments 片段 ——
            // 所以这里用累积值回填，首包也没给就自己生成一个稳定 id。
            if (!prev.id) prev.id = `call_${idx}`
            if (typeof tc.function?.arguments === 'string') prev.args += tc.function.arguments
            toolCalls.set(idx, prev)
            const out = {
              type: 'tool-call-delta',
              index: idx,
              id: prev.id,
              argumentsDelta: tc.function?.arguments || '',
            }
            if (prev.name) out.name = prev.name
            yield out
          }
        }
      }
    }
    if (reasonStarted && !textStarted) {
      yield { type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: reasonBuf } }
    }
    if (textStarted) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
    // tool-call 块收口：index 接在 reasoning/text 之后，避免与已用块撞车
    let blockBase = 0
    if (reasonStarted) blockBase++
    if (textStarted) blockBase++
    for (const [idx, c] of toolCalls) {
      const tIdx = blockBase + idx
      const block = { type: 'tool-call', arguments: c.args }
      if (c.id) block.id = c.id
      if (c.name) block.name = c.name
      yield { type: 'block-end', index: tIdx, block }
    }
    // usage 必须是独立的 `usage` chunk，字段名 inputTokens/outputTokens/totalTokens
    // （塞进 finish 的 usage 不会被 DSH 识别，速度/上下文统计就不出）
    if (usage && typeof usage === 'object') {
      const u = {
        inputTokens: Number(usage.prompt_tokens ?? 0),
        outputTokens: Number(usage.completion_tokens ?? 0),
        totalTokens: Number(usage.total_tokens ?? 0),
      }
      const rt = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0)
      if (rt > 0) u.reasoningTokens = rt
      const cr = Number(usage.prompt_tokens_details?.cached_tokens ?? 0)
      if (cr > 0) u.cacheReadTokens = cr
      yield { type: 'usage', usage: u }
    }
    // 有工具调用优先按 tool-calls 收口：模型常在该行后继续写正文撞 max_tokens，
    // 若按 length 收口，DSH 会把本轮当"被截断的纯文本"，工具就不执行
    const kind = toolCalls.size > 0 ? 'tool-calls'
      : finishReason === 'length' ? 'max-tokens'
        : finishReason === 'tool_calls' ? 'tool-calls' : 'stop'
    yield { type: 'finish', reason: { kind } }
  }
}

// 便于离线单测与宿主内省（不影响 DSH 的插件加载契约）
export { Qwen4Adapter }
