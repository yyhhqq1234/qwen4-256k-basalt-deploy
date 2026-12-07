# DSH 插件：安装与配置

本目录收录两个 DeepSeek Harness 插件，用于把 Basalt 引擎上的
Qwen4-35B-A3B 接进 DSH，并在「精简模式」下把工具与技能清单按需裁剪。

```
plugins/
├─ dsh-qwen4-basalt/       引擎进程托管 + LLM adapter + 参数/监控/qwen4_* 工具
└─ dsh-local-tool-router/  精简模式的工具裁剪 + 按需加载（tool_search / skill_search）
```

---

## 一、环境变量（必填）

三个路径都不写进仓库，运行时从环境变量取：

```powershell
# 引擎解压目录（含 bin/basalt.exe 与 venv/）
$env:BASALT_HOME = '<引擎目录>'

# 引擎自带的 Python（跑 serve 层用）
$env:BASALT_PYTHON = "$env:BASALT_HOME\venv\Scripts\python.exe"

# .basalt 模型文件完整路径
$env:QWEN4_PACK = '<模型目录>\Qwen4-35B-A3B-Uncensored.basalt'

# 可选：插件日志目录（默认落系统临时目录）
$env:QWEN4_LOG_DIR = '<日志目录>'

# 可选：router 的日志文件
$env:QWEN4_ROUTER_LOG = '<日志目录>\router.log'
```

**建议把这几个变量写进系统环境变量，或写进 DSH 启动脚本，避免每次手动设。**

---

## 二、安装 dsh-qwen4-basalt

### 1. 放到 profile 的插件目录

```powershell
$PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
Copy-Item -Recurse plugins\dsh-qwen4-basalt "$PROFILE_DIR\..\plugins\dsh-qwen4-basalt"
```

### 2. 在 profile 的 package.json 里链接

```json
{
  "dependencies": {
    "@dsh-external/dsh-qwen4-basalt": "link:../../plugins/dsh-qwen4-basalt"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "@dsh-external/dsh-qwen4-basalt"
      ]
    }
  }
}
```

### 3. 让 patch 文件生效

**把 `dsh-qwen4-basalt/cordis.patch.yml` 的内容合并进 profile 的
`cordis.patch.yml`（顶层 `- insert:` 数组里加一项）。**

**关键配置项：**

| 项 | 说明 |
|---|---|
| `registerAdapter: true` | **必须 true** —— 让插件注册 `qwen4` provider |
| `autoStart: false` | 不随 DSH 启动引擎（手动控制更稳，见下） |
| `displayName` | 模型选择器里显示的名字 |
| `toolAllow` | 传给模型的工具白名单（精确名或 `前缀*`） |

### 4. ⚠️ 不要同时在 `llm-pi-ai.providers` 里声明 qwen4

**两处同时声明会让 `registerAdapter` 抛错：**

```
an adapter for provider "qwen4" is already registered
```

**而且抛错会中断插件 apply 的后续步骤，连带把模型选择器打崩。**

**正确分工：**

| 组件 | 职责 |
|---|---|
| `llm-pi-ai.providers` | **不写 qwen4** |
| `dsh-qwen4-basalt` adapter | 注册 provider + 自定义行为（思考档位、图片转换） |

---

## 三、安装 dsh-local-tool-router

**这个插件只放 `preset-lite`（精简模式），标准/逆向模式不含它 —— 天然只对该模式生效。**

### 1. 复制并链接

```powershell
Copy-Item -Recurse plugins\dsh-local-tool-router "$PROFILE_DIR\..\plugins\dsh-local-tool-router"
```

```json
{
  "dependencies": {
    "@dsh-external/dsh-local-tool-router": "link:../../plugins/dsh-local-tool-router"
  }
}
```

### 2. 在 preset-lite 的插件列表里加一行

```yaml
- id: preset-lite
  config:
    plugins:
      # ... 其他插件
      - id: local-tool-router
        name: '@dsh-external/dsh-local-tool-router'
        config: {}
```

### 3. 它做什么

| 功能 | 实现 |
|---|---|
| **挡掉重型工具** | `HEAVY_PATTERNS` 18 条正则，`restrict({ deny })` |
| **工具按需加载** | `tool_search` 列出被挡工具 → `tool_call` 转发执行 |
| **skills 清单消除** | deny `skill` 工具 → DSH 不再注入 `<available_skills>` |
| **技能按需加载** | `skill_search` 查 `ctx.skills` → `tool_call("skill", {name})` |

**裁剪效果（实测）：**

```
工具数        255 → 48
工具定义      ~49K → 9.2K tokens
skills 清单   22K → 0 tokens
```

---

## 四、启动引擎

**插件 `autoStart: false`，所以引擎要单独拉起。**

**方式 A：用本仓库的脚本**

```powershell
pwsh -File scripts/start-256k.ps1 -BasaltHome $env:BASALT_HOME -ModelPath $env:QWEN4_PACK
```

**方式 B：DSH 内部 API**

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:<DSH端口>/qwen4/api/engine' `
  -Method Post -Body '{"action":"start"}' -ContentType 'application/json'
```

**方式 C：插件面板**（GUI 里有启动按钮）

---

## 五、验证清单

```powershell
# 1. 引擎活着 + 上下文正确
Invoke-RestMethod 'http://127.0.0.1:8080/v1/models'
#   → data[0].meta.n_ctx 应为 262144

# 2. adapter 注册成功
Invoke-RestMethod 'http://127.0.0.1:<DSH端口>/qwen4/api/state'
#   → toolRouting.adapterActive = true, adapterRegError = null

# 3. 模型选择器里能看到
#   名字应为 displayName 的值（如 "Qwen4-35B (工具精简·省上下文)"）

# 4. 精简模式会话的工具数
#   读会话日志 request/header 的 tools 数组长度 → 应为 48 左右
```

---

## 六、故障排查

| 症状 | 原因 | 解决 |
|---|---|---|
| `缺配置：模型包路径…` | 环境变量没设 | 设 `BASALT_HOME` / `BASALT_PYTHON` / `QWEN4_PACK` |
| `already registered` | pi-ai 里也声明了 qwen4 | 从 `providers` 里删掉 |
| 模型选择器崩 | 同上，或 `reasoningEfforts` 用了非法键 | 见部署文档第 7 节 |
| `8080` CLOSED | 用了 `--serve --model` 老语法 | 插件已用正确语法，检查是否手工起了错进程 |
| 工具没裁剪 | 当前会话不是精简模式 | 切到 `preset-lite` |
| 首次请求工具仍全量 | `restrict` 只影响下一次 `resolve` | 正常现象 |
| `ops_bash` 挡不住 | own 层工具不可裁 | 只能在 system prompt 里禁用 |

---

## 七、已知限制

- **`ops_bash` / `ops_discover_tools` 无法裁剪**：它们在 agent scope 的 own 层，
  `restrict` 无效；preset 也只能新增插件，不能排除 host 插件。
  唯一开关在 host 层（`dsh-ops-shell.publishBashTool` / `dsh-ops-discovery.enabled`），
  但改了会影响所有模式。
- **首次请求不裁剪**：DSH 的 `pre-step` 在 `tools.resolve()` 之后触发，
  `restrict` 只能影响下一次请求。
