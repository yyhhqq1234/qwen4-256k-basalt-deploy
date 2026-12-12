# Qwen4-35B-A3B on a 12 GB Laptop GPU — 256K Context, 105–154 tok/s

> Running a **32 GB** 35B MoE model on a **12 GB laptop GPU** with **256K context** and
> **105–154 tok/s decode**, then wiring it into [DeepSeek Harness](https://github.com/deepseek-ai) as the daily driver.
>
> Every number in this repo is measured on the machine below. Four dead ends we actually hit
> are documented too — they'll save you hours.

---

## TL;DR

| 项 | 本机实测 |
|---|---|
| 模型 | Qwen4-35B-A3B（无审查版）· `.basalt` 单文件 **32.02 GB** |
| 显卡 | RTX 5070 Ti **Laptop** ·**11.94 GiB** |
| 内存 | 32 GB DDR5-5600（可用 31.47 GiB） |
| 引擎 | Basalt **0.7.3**（CUDA 13） |
| **上下文** | **262,144（256K）** |
| **decode** | **141 / 154 / 145 / 105 tok/s** @ 2K / 10K / 30K / 70K context |
| 冷启动 | 约 20–30 秒 |
| 显存占用 | 9.81 / 11.94 GiB |

**关键配置（4 个数字决定一切）：**

```
--max-context     262144     # 256K
--expert-cache    4400       # ≈ 7.25 GiB VRAM 专家（4500 亦可）
--resident-budget-gib 8      # ≈ 8.84 GiB RAM 专家（9 会被引擎拒绝）
--ram-reserve-mib 1024       # 0.7.x 必须 ≤1024，4096 会被判超预算
--vram-reserve-mib 384       # 默认 700 太保守
--ple-row-cache 4000000 --ple-inflight 512 --prefill-cpu-share 0.55
```

---

## 文档

完整部署方案（含 DSH 接入、工具裁剪、四条死路、故障排查表）：

**[docs/BASALT-QWEN4-256K-DEPLOY.md](docs/BASALT-QWEN4-256K-DEPLOY.md)**

章节：

1. 硬件与软件基线
2. 为什么 12 GB 显存能跑 35B（MoE + 三级存储）
3. 完整启动参数与逐项解释
4. **实测数据**（速度表 / 资源占用 / prefill）
5. **调参死路与实测边界**（cache 上限、budget 9 被拒、`spec ≥6` 才不掉速、kv-resident 反而更慢、1M 不可行）
6. 上下文能到多少：256K 的边界与 KV 估算公式
7. **接入 DeepSeek Harness**（provider 冲突、adapter 七方法、图片转换）
8. **DSH 工具裁剪：259 → 48 个**（`restrict` 的 own/inherited 语义）
9. **skills 清单按需加载**（22K tokens → 0）
10. 故障排查速查表
11. 已知限制

---

## 快速开始

### 1. 准备

```text
<BASALT_HOME>   引擎解压目录（含 bin/basalt.exe 与 venv/）
<MODEL_DIR>     存放 .basalt 模型的目录
```

**模型来源（二选一）：**

- 官方量化版：[Hugging Face · jesdga/Qwen4-35B-A3B-Basalt](https://huggingface.co/jesdga/Qwen4-35B-A3B-Basalt)
  ```
  hf download jesdga/Qwen4-35B-A3B-Basalt Qwen4-35B-A3B-NVFP4.basalt --local-dir models
  ```
- 自行从 BF16 checkpoint 转换，见 `docs/model-file/qwen4-35b-a3b.md`

### 2. 启动

```powershell
# 编辑 scripts/start-256k.ps1 顶部的 3 个路径，然后：
pwsh -File scripts/start-256k.ps1
```

**或者直接命令行：**

```powershell
& "$ROOT\bin\basalt.exe" serve $PACK `
    --python "$ROOT\venv\Scripts\python.exe" `
    --host 127.0.0.1 --port 18080 `
    --kv int8 --max-context 262144 --ple-io direct `
    --spec 8 --drafter dflash2 --max-running 1 `
    --expert-cache 4400 --resident-experts --resident-budget-gib 8 `
    --ram-reserve-mib 1024 --vram-reserve-mib 384 `
    --ple-row-cache 4000000 --ple-inflight 512 --prefill-cpu-share 0.55 `
    --vision dynamic
```

> ⚠️ **必须用 `serve <PACK>` 子命令形式。**
> 老语法 `--serve --model <PACK>` 不监听端口 —— 进程能起、`READY` 也打印，但 `18080` 始终 CLOSED。

### 3. 验证

```powershell
# 服务就绪
Invoke-RestMethod 'http://127.0.0.1:18080/v1/models'

# 资源分配（显存分块 / 专家 slot / SSD 溢出）
Invoke-RestMethod 'http://127.0.0.1:18080/metrics' | ConvertTo-Json -Depth 6

# 每轮真实速度（引擎自采样，比 HTTP 往返准）
Get-Content <logfile> | Select-String '\[server\] s1 done'
# 输出示例：
# [server] s1 done  pp=23104/23070c 0.1s  tg=417 147.0t/s acc=67% dl=2.6 ttft=0.2s hit=90.2% pcie=0.0%
```

---

## 实测速度表

**测量方式：** 每档调两次，第二次靠 prompt cache（`hit` 92–94%），
读引擎自己 `tg=N N t/s` 的采样值（**纯 decode，不含 prefill**）。

| 上下文 | prompt tokens | 生成 | **decode** | cache 命中 | 投机接受率 |
|---|---:|---:|---:|---:|---:|
| ~2K | 996 | 64 | **141.0 tok/s** | 94% | 57% |
| ~10K | 6,036 | 64 | **154.1 tok/s** | 92% | 74% |
| ~30K | 18,036 | 66 | **144.9 tok/s** | 92% | 61% |
| ~70K | 42,036 | 81 | **105.1 tok/s** | 92% | 63% |

**长 prompt 冷读（prefill）：** 21,637 tokens → 4.5 秒 ≈ **4,810 tok/s**

**资源占用：**

```
VRAM  10.29 / 11.94 GiB（vram_free 964 MiB）
  ├─ experts  7.25 GiB   (4400 slot × 1.69 MiB)
  ├─ other    3.83 GiB   (dense_i8 1.32 + image encoder 0.84 + head 0.47 + 缓冲)
  └─ kv       0.05 GiB   (elastic，仅 4096 cells 常驻)

RAM   26.38 / 31.47 GiB
  └─ resident experts  8.84 GiB

SSD    997 / 10240 个专家（1.64 GiB）· pcie=0.0%（不在关键路径）
```

---

## 四条调参死路

### ❌ `expertCache` 拉到 3800

```
[server] error: RAM ran out loading (1006 MiB free); use --resident-budget-gib 6
```

`cuda0 8.5 + ram 9.0 = 17.5 GiB`，加载期还要 staging buffer，超支。

### ❌ `residentBudgetGib` 设 9

```
[server] error: --resident-budget-gib 9.0 too high:
         16.2 GiB free, 7.0 GiB reserve, ...; max 8.8
```

引擎按**当时空闲 RAM** 自算上限，且随系统负载波动。

### ❌ `--spec` 调低到 5

```json
// 传 --spec 5，/metrics 显示：
"spec": 7
```

官方文档：`DFlash 2 ... drafts a causal block of 7 tokens in one pass`
→ **固定 7，传 5 或 8 都一样**。

### ❌ 想上 1M 上下文

```
| kv-resident | ... | Flash-Next and Qwen3.8-27B. Keep N cells of KV in VRAM and the rest in RAM
```

**`kv-resident` 只支持 Flash-Next / Qwen3.8-27B，Qwen4-35B-A3B 不在列。**

1M 的 KV ≈ 10.2 GB，12 GB 显存装不下（还要 5.9 GB 给专家缓存）。
官方给的单卡 1M 前提是 **32 GB 显存**。

**社区里 8 GB 卡跑 1M 的方案（Strata 引擎）靠的就是 `kv-resident` 把 KV 锁进 pinned RAM。**

---

## 硬件下限推算

| 项 | 本机 | 说明 |
|---|---|---|
| 显存 | 11.94 GiB | 12 GB 是 256K 的现实下限；8 GB 需换引擎或降上下文 |
| 内存 | 31.47 GiB | 需要 ≥ 24 GiB 给专家驻留；16 GiB 会大量走 SSD |
| CPU | 20C/20T，**无 AVX-512** | AVX-2 也能跑（引擎会警告，属正常） |
| 存储 | NVMe | PLE 表走 `--ple-io direct` 从 SSD 读，慢盘会明显掉 prefill |

---

## 目录结构

```
.
├─ README.md                          ← 本文件
├─ LICENSE                            ← MIT（文档与脚本）
├─ .gitignore
├─ docs/
│  └─ BASALT-QWEN4-256K-DEPLOY.md     ← 完整部署方案（842 行）
├─ scripts/
│  └─ start-256k.ps1                  ← 一键启动（参数化，无硬编码路径）
└─ plugins/
   ├─ README.md                       ← 插件安装与配置指南
   ├─ dsh-qwen4-basalt/               ← DSH 插件：引擎托管 + LLM adapter
   │  ├─ package.json
   │  ├─ cordis.patch.yml             ← 路径走环境变量
   │  └─ lib/index.js
   └─ dsh-local-tool-router/          ← DSH 插件：工具裁剪 + 按需加载
      ├─ package.json
      └─ lib/index.js
```

### 两个 DSH 插件做什么

| 插件 | 作用 |
|---|---|
| **dsh-qwen4-basalt** | 托管 Basalt 进程、注册 `qwen4` provider、参数调优、监控面板、`qwen4_*` 工具 |
| **dsh-local-tool-router** | 只在精简模式生效：工具 255→48、skills 清单 22K tokens→0、`tool_search`/`skill_search` 按需加载 |

**安装步骤见 [plugins/README.md](plugins/README.md)。**

---

## 致谢与参考

- **Basalt** 引擎 —— 本方案的执行核心，`docs/` 里的配置文档是权威来源
- **[wiseaser/qwen4-35b-on-8gb-vram-80toks](https://github.com/wiseaser/qwen4-35b-on-8gb-vram-80toks)**
  —— 8 GB 卡跑 1M 上下文的 Strata 方案，KV 三级分层的思路来源
- **DeepSeek Harness** —— 宿主框架，其 `dsh-tools` 的 `restrict` 语义是工具裁剪的关键

---

## License

本文档与脚本以 MIT 发布。模型权重与引擎各自遵循其原始许可证。
