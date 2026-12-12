# Qwen4-35B-A3B 无审查版 · Basalt 256K 部署 + DSH 接入完整方案

> 一台 **12 GB 显存笔记本** 把 32 GB 的 35B MoE 模型跑起来，上下文 256K，
> decode 105-154 tok/s，并接进 DeepSeek Harness 作为日常主力模型。
>
> 本文所有数字都是**本机实测**，不是估算。踩过的四条死路也写在里面。

---

## 目录

- [1. 硬件与软件基线](#1-硬件与软件基线)
- [2. 为什么 12 GB 显存能跑 35B](#2-为什么-12-gb-显存能跑-35b)
- [3. 完整启动参数与逐项解释](#3-完整启动参数与逐项解释)
- [4. 实测数据](#4-实测数据)
- [5. 四条调参死路（实测踩出来的）](#5-四条调参死路实测踩出来的)
- [6. 上下文能到多少：256K 的边界](#6-上下文能到多少256k-的边界)
- [7. 接入 DeepSeek Harness](#7-接入-deepseek-harness)
- [8. DSH 工具裁剪：把 259 个工具压到 48 个](#8-dsh-工具裁剪把-259-个工具压到-48-个)
- [9. skills 清单按需加载](#9-skills-清单按需加载)
- [10. 故障排查速查表](#10-故障排查速查表)
- [11. 已知限制](#11-已知限制)

---

## 1. 硬件与软件基线

### 测试平台

| 项 | 规格 |
|---|---|
| CPU | Intel Core Ultra 7 270HX Plus · 20C/20T ·**无 AVX-512**（只有 AVX-2） |
| RAM | 32 GB（2 × 16 GB DDR5-5600），系统可用 **31.47 GiB** |
| GPU | NVIDIA RTX 5070 Ti **Laptop** ·**11.94 GiB** 可用显存 · driver 32.0.16.2124 |
| 存储 | NVMe SSD |
| OS | Windows 11 专业版 build 22631 |
| 引擎 | Basalt 0.7.3（CUDA 13 构建） |
| 模型 | Qwen4-35B-A3B **无审查版** · `.basalt` 单文件 **32.02 GB** |

### 关键约束

```
模型 32 GB  ≫  显存 12 GB
→ 权重必须分层：VRAM 放热专家 + 其余压 RAM + 少量留 SSD
```

**这台机器的实际挑战：**

- 显存只有 12 GB，模型是它的 2.7 倍
- **CPU 没有 AVX-512**，专家计算走 AVX-2 路径（引擎会警告，属正常）
- 系统 RAM 只有 32 GB，跑完引擎后留给系统的余量不多

---

## 2. 为什么 12 GB 显存能跑 35B

### MoE 的天然优势

Qwen4-35B-A3B 是 **256 专家 top-8** 架构：

```
总参数 35B，但每个 token 只激活 8 个专家
40 层 × 8 个活跃专家 = 320 个专家实例
256 × 40 = 10,240 个专家 blob
→ 单轮对话只用得到不到 5%
```

**所以专家缓存只需要装「热专家」，冷专家放 RAM 甚至 SSD，不影响大多数请求。**

### Basalt 的三级存储

| 层级 | 放什么 | 本机实测 |
|---|---|---|
| **VRAM** | 专家缓存 + dense 权重 + KV | `experts 5.93 GiB` + `other 3.83 GiB` + `kv 0.05 GiB` |
| **RAM** | 驻留专家（`residentBudgetGib` 控制） | `8.84 GiB` |
| **SSD** | 溢出专家 | **1797 / 10240 个（2.96 GiB）** |

**关键：`pcie=0.0%` —— SSD 上的专家实际不在关键路径上，所以 decode 不掉速。**

### 引擎自己打印的分配过程

```
[server] ram      floor 7.0 GiB (0.7 file cache) of 16.2 GiB free,
                  1.6 GiB experts on SSD, RAM copy <= 9.0 GiB
[server] placed   cuda0 8.5GiB 2.9s
[server] placed   ram 9.0GiB 5.7s
[server] loaded   17.2GiB 19.4s  cuda0=8.2GiB ram=8.5GiB
[server] kv       0.1/3.0GiB cuda0 elastic slots=1
[server] slots    slots 1 × up to 262144 ctx, others queue
```

---

## 3. 完整启动参数与逐项解释

### 最终配置

```json
{
  "maxContext": 262144,
  "kv": "int8",
  "pleIo": "direct",
  "spec": 8,
  "drafter": "dflash2",
  "expertCache": 4400,
  "residentBudgetGib": 8,
  "ramReserveMib": 1024,
  "vramReserveMib": 384,
  "pleRowCache": 4000000,
  "pleInflight": 512,
  "prefillCpuShare": 0.55,
  "totalsFile": "<WORK>\\_work\\qwen4-totals.json",
  "maxRunning": 1,
  "vision": true
}
```

### 对应命令行

```powershell
$ROOT = '<BASALT_HOME>'                       # 引擎解压目录
$PACK = '<MODEL_DIR>\Qwen4-35B-A3B-Uncensored.basalt'
$PY   = '<BASALT_HOME>\venv\Scripts\python.exe'

& "$ROOT\bin\basalt.exe" serve $PACK `
    --python $PY `
    --host 127.0.0.1 --port 18080 `
    --kv int8 `
    --max-context 262144 `
    --ple-io direct `
    --ple-row-cache 4000000 --ple-inflight 512 `
    --prefill-cpu-share 0.55 `
    --spec 8 --drafter dflash2 `
    --max-running 1 `
    --expert-cache 4400 `
    --resident-experts --resident-budget-gib 8 `
    --ram-reserve-mib 1024 --vram-reserve-mib 384 `
    --totals-file "$PWD\_work\qwen4-totals.json" `
    --vision dynamic
```

> ⚠️ **必须用 `serve <PACK>` 子命令形式。**
> 老语法 `--serve --model <PACK>` 在这版引擎里**不会监听端口**，
> 进程能起、`READY` 也能打印，但 `18080` 始终 CLOSED。这是实测踩的坑。

### 逐项解释

| 参数 | 值 | 为什么是这个值 |
|---|---|---|
| `--kv int8` | int8 | 官方推荐值；`k8v4`（816 B/cell）实测**更慢**：20K 上下文 decode 91.2 vs 138.9 tok/s、prefill 4.3–4.9K vs 6.3K，质量无提升（两档都 7/7 + 长文召回 PASS）→ 已否 |
| `--max-context 262144` | 256K | 见 [第 6 节](#6-上下文能到多少256k-的边界)；模型原生支持 1M，但显存不够 |
| `--ple-io direct` | SSD 直读 | PLE n-gram 表是文件里最大的一块（约 20 GB+），32 GB RAM 锁不住；用 `ram` 会 OOM |
| `--ple-row-cache 4000000` | 4M 行 | n-gram 行缓存（90 B/行 ≈ 360 MiB RAM），默认只有 1M 行；prompt 阶段命中率更高 |
| `--ple-inflight 512` | 512 | SSD 并发读 n-gram 行，默认 256；配合 row-cache 提速 prompt 读取 |
| `--prefill-cpu-share 0.55` | 0.55 | `basalt-probe` 实测：0.55/0.50 比默认 0.60 快 33–40%（prompt 阶段让 CPU 分担部分专家） |
| `--drafter dflash2` | DFlash 2 | 单卡默认最优；官方速度表：对话 445 / 结构化 1080 vs MTP 392 / 529（RTX 5090） |
| `--spec 8` | 8 | **对 DFlash2 无实际作用**（见死路 #3），写 8 只是为了对齐官方默认 |
| `--expert-cache 4400` | 4400 slot | 每 slot ≈ 1.69 MiB → 7.25 GiB（vram_free 964 MiB，SSD 专家 1797→997）；4500 亦可（vram_free 796）。4600+ 曾报 "only 4535 fit" |
| `--resident-budget-gib 8` | 8 GiB | **9 会被引擎拒绝**（死路 #2），引擎按当时空闲 RAM 自算上限 |
| `--vram-reserve-mib 384` | 384 | 官方最低 256；384 是实测安全值，比默认 700 多榨出约 300 MB 给专家缓存 |
| `--ram-reserve-mib 1024` | 1 GiB | 0.7.x 必须 ≤1024：4096 在空闲 RAM 高时会被判超预算、直接拒绝启动 |
| `--max-running 1` | 1 | 单用户场景；每个 slot 都要独立 KV，多开会挤占专家缓存 |
| `--vision dynamic` | 动态 | 图像编码器借用专家缓存 slot，**拍照时不常驻显存**（864 MiB pinned RAM） |

### 引擎的弹性 KV 机制（256K 几乎不额外吃显存）

```
[server] kv  0.1/3.0GiB cuda0 elastic slots=1
basalt serve: elastic KV: 4096 cells backed per session,
              the other 2.90 GiB of KV are the expert cache's last 1763 slots
              until a request needs them
```

**KV 和专家缓存**共享**同一块显存：**

- 平时只占 4096 cells（约 0.05 GiB）
- 上下文变长时才从专家缓存「借」slot
- 所以 **256K 的 KV 只在真正跑长上下文时才吃显存**

**这就是为什么 256K 能塞进 12 GB 卡。**

---

## 4. 实测数据

### decode 速度 vs 上下文长度

**测量方法：** 每档调两次，第二次靠 prompt cache 命中（`hit` 92-94%），
读引擎自己 `[server] s1 done ... tg=N N t/s` 的采样值（纯 decode，不含 prefill）。

| 上下文 | prompt tokens | 生成 tokens | **decode** | cache 命中 | 投机接受率 |
|---|---:|---:|---:|---:|---:|
| ~2K | 996 | 64 | **141.0 tok/s** | 94% | 57% |
| ~10K | 6,036 | 64 | **154.1 tok/s** | 92% | 74% |
| ~30K | 18,036 | 66 | **144.9 tok/s** | 92% | 61% |
| ~70K | 42,036 | 81 | **105.1 tok/s** | 92% | 63% |

**结论：**

- **短到中长上下文稳定在 140-155 tok/s**
- 70K 时降到 105 tok/s（KV 变大，挤占专家缓存）
- cache 命中稳定 92-94%，说明 prompt cache 工作良好

### 长 prompt 首读（prefill）

| 场景 | prompt | 耗时 | 等效 prefill |
|---|---:|---:|---:|
| 21,637 tokens（冷读，默认 share） | 21,637 | 4.5 s | **约 4,810 tok/s** |
| 20,311 tokens（`--prefill-cpu-share 0.55` + 新 PLE 旋钮） | 20,311 | 3.2 s | **约 6,290 tok/s** |

### 资源占用（256K 配置满载时）

```
VRAM   10.29 / 11.94 GiB   (vram_free 964 MiB)
  ├─ experts  7.25 GiB   (4400 slot × 1.69 MiB)
  ├─ other    3.83 GiB   (dense_i8 1.32 + image encoder 0.84 + native head 0.47 + 缓冲)
  └─ kv       0.05 GiB   (elastic，仅 4096 cells 常驻)

RAM   26.4 / 31.47 GiB
  └─ resident experts  8.84 GiB

SSD    997 / 10240 个专家（2.47 GiB）  ·  pcie=0.0%（不在关键路径）
```

### 冷启动耗时

```
[server] loading model weights [========================]  17.2/17.2 GiB  2679 MB/s
[server] loaded   17.2GiB 19.4s
```

**约 20-30 秒从启动到 `/v1/models` 可访问。**

---

## 5. 调参死路（实测踩出来的）

### ❌ 死路 1：`expertCache` 拉到 4400 以上

```
--expert-cache 4600 → error: only 4535 fit (7.85 GiB free, 384 MiB reserve)
--expert-cache 4400 → 能起，但挤爆：有效带宽 382 → 23 GB/s，decode 141 → 9 tok/s
```

**原因：显存被专家缓存吃满后，KV 与运行时缓冲只能反复腾挪，整卡带宽崩掉。**
**安全上限：`expertCache 4400` + `residentBudgetGib 8`（vram_free 仍有 1404 MiB）。**

### ❌ 死路 2：`residentBudgetGib` 设 9

```
[server] error: --resident-budget-gib 9.0 too high:
         16.2 GiB free, 7.0 GiB reserve, file cache and the driver's page tracking; max 8.8
```

**引擎会按**当时的空闲 RAM** 自算上限，而这个值随系统负载波动（16.4 GiB 时算出 8.8，16.2 时算出 8.8 但 9 被拒）。**

**→ 8 是稳定值，不要贪。**

### ❌ 死路 3：`--spec` 调低到 5

```json
// 传 --spec 5，但 /metrics 显示：
"spec": 7,
"mtp_max": 5
```

**官方文档：**

> DFlash 2 ... drafts a causal block of **7 tokens** in one pass

**→ DFlash2 的 block 是**固定 7 token**，`--spec` 传 5 或 8 实际都是 7。要改投机行为只能换 `--drafter mtp`。**

### ❌ 死路 4：想上 1M 上下文

**Basalt 官方配置文档：**

```
| `kv-resident` | engine | cells or 0 | 0 |
  Flash-Next and Qwen3.8-27B. Keep N cells of KV in VRAM and the rest in RAM
```

**→ `kv-resident`（把 KV 挪到 pinned RAM）**只支持 Flash-Next 和 Qwen3.8-27B**，Qwen4-35B-A3B 不在列。**

**所以 1M 上下文的 KV 只能留在 VRAM：**

```
1M tokens × 10 层 QSA × 2 KV heads × 256 dim × 2(K+V) × 1 byte ≈ 10.2 GB
12 GB 显存装不下（还要 5.9 GB 给专家缓存）
```

**官方给的单卡 1M 前提是 **32 GB 显存**。**

**社区里 8 GB 卡跑 1M 的方案（Strata 引擎）靠的就是 `--kv-resident` 把 KV 锁进 pinned RAM —— 那是 Basalt 对这个模型没提供的能力。**

---

## 6. 上下文能到多少：256K 的边界

### 实测验证过的档位

| 上下文 | 状态 | 备注 |
|---|---|---|
| 8,192（引擎默认） | ✅ | 速度最快 |
| 131,072（128K） | ✅ | KV ≈ 1.3 GB，decode 130-163 tok/s |
| **262,144（256K）** | ✅ **当前配置** | KV ≈ 3.0 GB（elastic），decode 105-154 tok/s |
| 524,288（512K） | ⚠️ 未测 | 理论 KV ≈ 6 GB，会严重挤压专家缓存 |
| 1,048,576（1M） | ❌ | KV ≈ 10.2 GB，12 GB 卡不可行 |

### KV 大小的估算公式

```
每 token ≈ 层数(QSA) × KV heads × head_dim × 2(K+V) × 字节数
         = 10 × 2 × 256 × 2 × 1 (int8)
         ≈ 10 KB/token

128K →  1.3 GB
256K →  2.6 GB（引擎实测 3.02 GB，含对齐开销）
1M   → 10.2 GB
```

### 精确值从哪读

```powershell
$m = Invoke-RestMethod 'http://127.0.0.1:18080/metrics'
$m.hardware.gpus[0].vram_parts    # experts / kv / other 三块
$m.engine.expert_slots            # 实际 slot 数
$m.engine.spill                   # 溢出到 SSD 的专家
```

---

## 7. 接入 DeepSeek Harness

### 核心结论：**provider 由插件 adapter 注册，不要在 pi-ai 里声明**

**这是花了三轮才搞清的。DSH 里有两个独立的 provider 来源：**

| 来源 | 作用 | 冲突时 |
|---|---|---|
| `llm-pi-ai.providers` | UI 可见 + 通用适配器 | 占用 route |
| `ctx.llm.registerAdapter()` | 插件自注册 + 自定义行为 | **抛错 `already registered`** |

**`registerAdapter` 不允许覆盖已被占用的 route。**

**如果两处都声明 `qwen4`：**

```
[adapter 注册失败 provider=qwen4: an adapter for provider "qwen4" is already registered
```

**而且这个抛错会**中断插件 apply 的后续步骤**，连带把模型选择器打崩。**

### 正确做法

**① `llm-pi-ai.providers` 里**不写** qwen4**

**② 插件无条件注册 adapter：**

```js
const adapter = new Qwen4Adapter({
  manager,
  baseURL: () => `http://127.0.0.1:${port}/v1`,
  displayName: 'Qwen4-35B (工具精简·省上下文)',
  toolAllow: [...],
  attachments: ctx.attachments,
})

ctx.effect(() => {
  try {
    const dispose = ctx.llm.registerAdapter(['qwen4'], adapter)
    adapterRef = adapter
    return () => { adapterRef = null; dispose() }
  } catch (e) {
    adapterRef = null
    adapterRegError = String(e?.message ?? e)
    // 落盘错误，别静默失败
  }
}, 'adapter')
```

**③ 显示名来自 `providerInfo(provider)`：**

```js
providerInfo(provider) {
  return { id: provider, name: this.displayName }
}
```

**→ 模型选择器里看到的名字就是这个 `displayName`。**

### 为什么 adapter 注册的 provider 能在 UI 看到

**DSH 的 `listProviders()` 读的是 `this.adapters`：**

```ts
listProviders(): LlmProviderInfo[] {
  return [...this.adapters.values()].map(({ provider }) => ({ ...provider }))
}
```

**而 `registerAdapter` 正是往 `this.adapters` 里写。所以 adapter 注册的 provider **会出现在模型选择器里**。**

### 适配器必须实现的 7 个方法

```js
class Qwen4Adapter extends LlmAdapter {
  providerInfo(provider)        // 显示名
  providerRetryPolicy(provider) // 重试策略
  imageRequestPricing(p, m)     // 图片计费
  imageRequestTarget(p, m, img) // 图片尺寸
  resolveModel(provider, model) // 模型元数据（含 reasoning efforts）
  listModels(provider)          // 模型列表
  async stream(options)         // 实际请求
}
```

**容易踩的坑：**

- `reasoning.efforts` 必须是 `[{ id, name }]` 数组，不能是字符串数组
- `usage` 字段不能是 `undefined`（要么省略，要么给数字）
- `tool-call-delta` 每次 delta 都要带 `id`（哪怕重复）
- 流式 chunk 必须**无损 JSON 可序列化**

### 图片输入格式

**DSH 的图片块是附件引用，不是 base64：**

```js
{ type: 'image', attachment: { attachmentId: 'sha256:…', mediaType, width, height, bytes, name } }
```

**Basalt 只接受 `data:` URL / `http(s)` URL / 本地路径，所以 adapter 里要转换：**

```js
async convertMessages(messages, signal) {
  for (const msg of messages) {
    for (const block of msg.content ?? []) {
      if (block.type !== 'image' || !block.attachment) continue
      const { data } = await this.attachments.readImage(block.attachment)
      const b64 = Buffer.from(data).toString('base64')
      // 替换成 Basalt 接受的格式
      replace(block, { type: 'image_url', image_url: { url: `data:${mt};base64,${b64}` } })
    }
  }
}
```

**不做这层转换会报：**

```
qwen4 400: {"error":{"message":"an image must be a data: URL, an http(s) URL or a local file path"}}
```

### 思考档位

**Qwen4 原生 4 档：`xhigh` / `high`（默认）/ `low` / `off`。**
Basalt 0.7.3 的 Qwen4 encoder（`serve/models/qwen4_encoding.py:67`）把它们写成 system 指令
`Reasoning effort is set to X.`；引擎层别名：`max→xhigh`、`medium→high`、`none/minimal→off`、数字 → 400。

```js
// 请求侧：只传 reasoning_effort，不要同时传 enable_thinking
// （(True,"off") 会命中 THINKING_MAPPING 的 conflict 分支 → 400）
body.chat_template_kwargs = {
  reasoning_effort: 'off' | 'low' | 'high' | 'xhigh',
  preserve_thinking: false,   // 历史思考不留在 prompt，长会话省 10–30% 上下文
}

reasoning: {
  efforts: [
    { id: 'off',   name: 'off — 关闭思考，直接作答' },
    { id: 'low',   name: 'low — 最小思考，最快' },
    { id: 'high',  name: 'high — 默认，常规任务' },
    { id: 'xhigh', name: 'xhigh — 最高档，复杂任务质量优先' },
  ],
  defaultEffort: 'high',
}
```

**采样按档位（Qwen4 官方两套）：**
```
thinking(low/high/xhigh): temperature 1.0 / top_p 0.95 / top_k 20 / presence 0
off                     : temperature 0.7 / top_p 0.80 / top_k 20 / presence 1.5
```

**注意：`reasoningEfforts` 的键必须是 DSH 的 `THINKING_LEVELS`（`off/minimal/low/medium/high/xhigh/max`）。**

**写 `"on"` 这种自定义值到 `llm-pi-ai` 里会让**整张 providers 表 zod 校验失败**，模型选择器直接崩。这就是为什么不在 pi-ai 里声明它。**

---

## 8. DSH 工具裁剪：把 259 个工具压到 48 个

### 背景

**全量组件下，工具定义的上下文开销约 **49K tokens**（255 个工具；裁剪到 48 个后降到 **9.2K**，实测值）。对 12 GB 卡上的本地模型来说这是纯浪费 —— 而且大量工具（`kitty_*`、`mcp__*`、`dev_*`）在这类任务里根本用不上。**

### 方案：只在「精简模式」用一个 router 插件裁剪

**插件放在 `preset-lite` 里，标准 / 逆向模式不含它 → 天然只对精简模式生效。**

### 关键机制：`restrict` 的作用范围

**这是踩了三轮才搞清的核心问题：**

```ts
// dsh-tools/src/index.ts
private view(scope?: ScopeKey): ToolView {
  const layers = this.layers.chainLayers(scope)
  const own = this.layers.peek(scope)
  const inherited = new Map(this.layers.global.tools.entries())

  for (const layer of layers) {
    if (layer === own) continue          // ← 自己的注册被跳过
    for (const [name, reg] of layer.tools.entries()) inherited.set(name, reg)
  }

  for (const [name] of inherited) {
    restrictableNames.add(name)           // ← 只有 inherited 进可裁集合
    if (layers.every(l => l.admits(name))) visible.set(name, ...)
  }

  if (own !== undefined) {
    for (const [name, reg] of own.tools.entries()) {
      visible.set(name, reg.definition)   // ← own 层永远可见，不可裁
    }
  }
}
```

**结论：**

| 工具来源 | 进 `restrictableNames` | 能被 `restrict` 挡住 |
|---|---|---|
| **inherited**（宿主/父层） | ✅ | ✅ |
| **own**（当前 scope 自己注册） | ❌ | ❌ 永远可见 |

**所以 `ops_bash` / `ops_discover_tools` 挡不住 —— 它们在 agent scope 的 own 层。**

### 为什么用 `deny` 而不是 `allow`

**`allow` 是**交集语义**，而且要求每个名字都在 `restrictableNames` 里。**

**实测：**

```js
// allow(CORE 47 项) 的结果
可裁 230 | 可见 230 | 就绪 22/47
→ 47 项里只命中 22 项，其余被挡
→ 最终只剩 24 个宿主工具，read/write/edit/pwsh 全部消失
```

**原因：preset 插件注册的 `read`/`write`/`pwsh` 虽然可见，但**不在 `restrictableNames` 里**，进不了白名单 → 被 allow 挡掉。**

**改用 `deny` 只针对明确列出的重型工具，preset 工具完全不受影响：**

```js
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
  /^ops_/,
  /^skill$/,        // ← 这一条同时消除 skills 清单（见第 9 节）
  /^(cursor_run|fujiang_profile|generate_image|llama_engine|evolve_write|evolve_read)$/,
]
```

### 必须在哪个 scope 调 `restrict`

**必须用 `payload.agent.ctx`（agent scope）：**

```js
ctx.on('agent/pre-step', (payload, next) => {
  const agentCtx = payload?.agent?.ctx      // ← agent scope
  const v = agentCtx.tools.view(payload.agent)  // ← 必须传 agent！
  ...
  agentCtx.tools.restrict({ deny })
  return next()
})
```

**两个关键点：**

1. **`view()` 必须传 `agent`** —— 无参的 `view()` 返回的是 **global view**，它不受任何 scope restriction 影响，会让人误判「restrict 没生效」。

   **实测日志（错误用法）：**
   ```
   pre-step: 可裁 103 | 挡 84 | 挡前可见 103 → 挡后可见 103   ← 三个数字相等
   ```

   **修正后：**
   ```
   pre-step: 可裁 261 | 挡 207 | 挡前可见 263 → 挡后可见 56   ← 生效了
   ```

2. **`restrict` 只影响**下一次** `resolve()`**

   `dsh-agent-loop` 的 `preStep()` 顺序是：
   ```
   tools.resolve()  →  systemPrompt.assemble()  →  agent/pre-step 瀑布
   ```

   **所以在 `pre-step` 里 restrict，本次请求已经用旧工具集了。第一次请求永远是全量，从第二次起才裁剪。**

### 实际效果

| 指标 | 裁剪前 | 裁剪后 |
|---|---|---|
| 工具数 | 255 | **48** |
| 工具定义 tokens | 约 49K | **9.2K** |
| `kitty_*` | 59 个 | **0** |
| `mcp__godot-ai__*` | 47 个 | **0** |
| `mcp__js-reverse__*` | 24 个 | **0** |
| `dev_*` | 18 个 | **0** |
| `agent_teams_*` | 14 个 | **0** |

### 保留的 48 个工具

```
文件命令    read / write / edit / glob / grep / pwsh
交互        ask_user_question / todo_write / present
web         web_search / web_fetch
jobs        job_list / job_output / job_kill
目标目录    create_goal / get_goal / update_goal / working_directory
图片        read_image / describe_image
多 agent    list_agents / send_message / wait_agent / list_subagent_models
会话检索    session_search / session_trace / session_event_search
            session_event_trace / session_event_read
终端        terminal_open / send / read / close / signal / list
            user_terminal_list / user_terminal_read
环境资源    load_workspace_dependencies / list_mcp_resources
            list_mcp_resource_templates / read_mcp_resource
其它        create_worktree / sidebar_open
路由        tool_search / tool_call / skill_search
```

### 按需加载：`tool_search` + `tool_call`

**被挡掉的工具不是消失了，还留在 `registrations` 里：**

```js
// tool_search：列出被挡但可用的工具
for (const nm of view.restrictableNames) {
  if (view.visible.has(nm)) continue       // 已直连的不重复
  rows.push(`- ${nm}${signatureOf(def)} — ${desc}`)
}

// tool_call：经 ctx.tools.execute() 转发
await ctx.tools.execute({ calls: [{ name, arguments }] })
```

**→ 模型需要 `kitty_ce` 时：`tool_search("kitty")` → `tool_call("kitty_ce", {...})`**

---

## 9. skills 清单按需加载

### 问题

**DSH 每轮都在 `user/message` 里注入 `<available_skills>` 清单。**

**实测（253 个 skill）：**

```
user/message 原始 JSON 长度: 157,961 chars
其中 skills 清单文本:        75,800 chars
平均每条:                       297 chars
约合 tokens:                   22K
```

**这是上下文里第二大的开销（仅次于工具定义）。**

### 关键机制：deny `skill` 工具 → 整个 catalog 消失

**DSH 源码（`dsh-tool-skill/src/index.ts`）注释写得很明确：**

```ts
/**
 * The catalog is emitted only when the calling agent resolves this plugin's
 * exact tool registration; a restriction or scoped same-name shadow therefore
 * removes both the schema and its call guidance.
 */
```

**→ 把 `skill` 加进 deny 名单，catalog 一起消失。**

**实测验证：**

```
裁剪前 user/message: [219, 4142, 2980, 157961, 741, 239, 158079, ...]
裁剪后 user/message: [219, 4142, 2980, 741, 239, ...]
                     ↑ 158K 的两个全没了
```

### 替代方案：`skill_search` + `tool_call`

**新增一个工具查 `ctx.skills` 注册表：**

```js
ctx.effect(() => ctx.tools.register({
  name: 'skill_search',
  description: '搜索可用技能（精简模式不预载技能清单）。'
    + '返回技能名与简短描述，随后用 tool_call 加载完整内容。',
  parameters: {
    query: { type: 'string', description: '关键词' },
    limit: { type: 'number', description: '最多返回条数，默认 15，上限 50' },
  },
  async execute(args) {
    const q = String(args?.query ?? '').trim().toLowerCase()
    const limit = Math.max(1, Math.min(50, Number(args?.limit) || 15))  // ← 硬上限 50

    // 用 ctx.get 惰性获取，不写进 inject（inject 失败会跳过整个插件）
    const skills = ctx.get('skills')
    if (!skills?.list) return '技能服务不可用。'

    const list = await skills.list()
    const rows = []
    for (const s of list) {
      const nm = String(s?.name ?? '')
      const desc = String(s?.description ?? '').replace(/\s+/g, ' ')
      if (q && !nm.toLowerCase().includes(q) && !desc.toLowerCase().includes(q)) continue
      rows.push('- ' + nm + (desc ? '：' + desc.slice(0, 120) : ''))
      if (rows.length >= limit) break
    }
    return `找到 ${rows.length} 个（共 ${list.length} 个）：\n` + rows.join('\n')
      + '\n\n加载：tool_call({"name":"skill","arguments":{"name":"<技能名>"}})'
  },
}))
```

**模型使用流程：**

```
1. skill_search({ query: "kitty" })    → 返回技能名列表（最多 50 条）
2. tool_call({ name: "skill", arguments: { name: "kitty-memscan" } })  → 加载完整内容
```

### 效果

| 项 | 裁剪前 | 裁剪后 |
|---|---|---|
| skills 清单 | 75,800 chars ≈ 22K tokens | **0** |
| 发现方式 | 直接看到全部 | `skill_search` 按需 |
| 单次上限 | 无 | **50 条** |

---

## 10. 故障排查速查表

| 症状 | 原因 | 解决 |
|---|---|---|
| `18080` 端口 CLOSED 但进程活着 | 用了 `--serve --model` 老语法 | 改 `basalt serve <PACK>` |
| `RAM ran out loading` | `expertCache` 或 `residentBudgetGib` 太大 | 降到 3900 / 8 |
| `--resident-budget-gib X too high; max Y` | 引擎按空闲 RAM 自算 | 取 `Y - 0.8` 作为安全值 |
| 模型选择器崩 / provider 全消失 | 两处同时声明同一 provider | 只让 adapter 注册，pi-ai 里删掉 |
| `an adapter for provider "qwen4" is already registered` | 同上 | 同上 |
| `an image must be a data: URL...` | adapter 直接透了 DSH 附件引用 | 加 `convertMessages` 转 base64 |
| 工具裁剪后 `read`/`write` 消失 | 用了 `allow` 白名单 | 改 `deny` |
| 日志显示「挡前可见 == 挡后可见」 | `view()` 没传 agent | `view(payload.agent)` |
| 首次请求工具数仍是全量 | `restrict` 只影响下一次 `resolve` | 正常，无法避免 |
| `ops_bash` 挡住后又出现 | own 层工具不可裁 | 只能靠 system prompt 禁用 |

### 诊断命令

```powershell
# 服务是否活着
Invoke-RestMethod 'http://127.0.0.1:18080/v1/models'

# 完整指标（显存分块 / 专家分布 / 溢出）
Invoke-RestMethod 'http://127.0.0.1:18080/metrics' | ConvertTo-Json -Depth 6

# 启动日志的关键行
Get-Content <logfile> | Select-String 'placed|loaded|kv |error|stopped|warning'

# 每轮速度（从日志读）
Get-Content <logfile> | Select-String '\[server\] s1 done'
```

---

## 11. 已知限制

### 1. 1M 上下文不可行（12 GB 显存）

**见 [死路 #4](#-死路-4想上-1m-上下文)。要 1M 只有两条路：**

- 换支持 `kv-resident` 的模型（Flash-Next / Qwen3.8-27B）
- 换引擎（Strata 0.1.74 + GGUF，靠 `--kv-resident` 把 KV 锁进 pinned RAM）

### 2. `ops_bash` / `ops_discover_tools` 挡不住

**它们在 agent scope 的 own 层，`restrict` 无效，preset 也无法排除 host 插件。**

**唯一开关在 host 层：**

```yaml
dsh-ops-shell:     publishBashTool: false      # 关掉 ops_bash
dsh-ops-discovery: enabled: false              # 关掉 ops_discover_tools
```

**但这是**全局**的，会连带影响标准模式和逆向模式。**

**目前的折中是：保持它们可见，但在 system prompt 里明确写死「调用必失败，别浪费轮次」。**

### 3. 首次请求不裁剪

**`dsh-agent-loop` 的顺序是 `tools.resolve()` → `assemble()` → `pre-step`，**
**所以 `restrict` 只能影响下一次请求。**

**新会话的第一条消息仍是全量工具。**

### 4. `--spec` / `--drafter` 实测（0.7.3，4400 槽，60K 上下文）

| 配置 | code | struct | 60K decode |
|---|---:|---:|---:|
| **DFlash2 + spec 8（默认）** | 193–214 | 183–195 | **341–342** |
| DFlash2 + spec 6 | 201–206 | 180–184 | 338–340 |
| DFlash2 + spec 4 | 175–181 | 159–171 | 286–293 |
| DFlash2 + spec 0（关投机） | 102.6 | 89.9 | 108.4 |
| MTP + spec 8 | 161.7 | 212.8 | 193.3 |

**结论：DFlash2 固定 7-token block，`spec 8` 与 `spec 6` 等价，`spec ≤4` 明显更慢，`spec 0` 直接腰斩。**
MTP 只在散文/结构化略高，code 与长上下文全面落后，且多占 VRAM（slots 4400→4192）→ 保持 `dflash2` + `spec 8`。

### 5. 无 AVX-512 会警告

```
[server] warning: this CPU has no AVX-512: the expert kernels run on AVX-2
```

**属正常，AVX-2 路径仍然工作，只是专家计算的 CPU 部分略慢。**

### 6. PLE 表必须走 SSD

**32 GB RAM 装不下约 20 GB 的 n-gram 表，所以 `--ple-io direct`（SSD 直读）是唯一选择。**

**如果有 64 GB 内存，可以试 `--ple-io ram`，官方说「reads its rows faster」。**

---

## 附录：一键启动脚本

```powershell
# 见本仓库 engines/basalt/start-256k.ps1
# 核心逻辑：
#   1. 停掉残留 basalt 进程
#   2. 按上面第 3 节的参数启动
#   3. 轮询 /v1/models 直到就绪（约 20-30 秒）
#   4. 日志落到工作区 _work/ 下
```

---

## 参考

- Basalt 官方文档：`<BASALT_HOME>/docs/`
  - `models/qwen4-35b-a3b.md` — 模型能力与参数
  - `configuration/index.md` — 全部配置项
  - `precision/qwen4-35b-a3b.md` — 量化与精度
- DSH 源码：`<DSH_CHECKOUT>/node_modules/@deepseek-ai/`
  - `dsh-tools/src/index.ts` — `restrict` 与 `view` 语义
  - `dsh-agent-loop/src/agent.ts` — `preStep` 顺序
  - `dsh-tool-skill/src/index.ts` — skills catalog 机制
- 社区对照：`wiseaser/qwen4-35b-on-8gb-vram-80toks`（8 GB 卡跑 1M 上下文的 Strata 方案）
