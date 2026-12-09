# 设计：provider 类型抽象（types repo + 单文件实例配置）

日期：2026-12-09

状态：待确认，未实现

## 1. 目标

消除 `providers.toml`，把「同一套 API 形态」抽象成可复用的 **provider type**。
实例配置只写 `type` + `base_url`（+ 少量覆写），即可得到完整的 URL、wire 能力与模型元数据。

三个变化：

1. **类型定义外置**：provider type 独立成 repo，通过 mise hook 拉取。
2. **`providers.toml` 消失**：URL 派生交给 type，其余职责下沉到实例文件。
3. **模型映射进实例文件**：`public_model_name -> private_model_name`。

## 2. 已实测的依据

对现有 21 个 provider 的 URL 做归并，实际形态如下。

### 2.1 `openrouter`（Pi 原生追加路径）

特点：`base_url` 就是**域名本身**，Pi 自己追加路径。

```text
models    = {base}/v1/models
chat      = {base}/v1/chat/completions
responses = {base}/v1/responses
anthropic = {base}/v1/messages
```

覆盖：`globalai`、`cliproxyapi`、`cmcc`、`xiaomi`、`openai`、`anthropic`、`groq` 等。

注意：这正是当前 `base_url` 的**默认派生行为**，所以 `openrouter` 是最简单的一类。

### 2.2 `tm`（tokenmov 风格）

特点：基址后带固定段，Chat/Responses 共用 `/api/v3`。

```text
models    = {base}/api/v3/models
chat      = {base}/api/v3
responses = {base}/api/v3
anthropic = {base}/api/anthropic
```

覆盖：`gzlangze`（`https://token.gzlangze.cn`）、`wodelou`（`https://token.wodelou.cn`）。
已逐字段校验，两个实例完全符合该规则。

### 2.3 其余类型

| 类型 | 形态 | 实例 |
|---|---|---|
| `anthropic-mirror` | `{base}/anthropic`，Chat 复用同一路径 | `kimi`、`mmpg`、`mmplan`、`deepseek` |
| `anthropic-apps` | `{base}/apps/anthropic` | `aliplan`、`aliyuncs` |
| `openrouter`（`anthropic_base`） | `{base}/v1` + `{base}/anthropic` | `xmplan`（实测三 wire 全支持） |
| `kimicoding` | `{base}` + `/coding/` 尾斜杠、`auth=bearer` | `kimicoding` |
| `custom` | 逐字段显式配置 | `google`、`bigmodel`、`volcengine`、`tencent`、`agnes` |

## 3. 类型定义格式

独立 repo 中的 `types.toml`：

```toml
version = 3

# ── newapi：base 是域名，Pi 追加 /v1/* ──────────────────────────────
# anthropic_base 是「相对 base 的 anthropic 前缀」：
#   默认 ""       -> anthropic base = {base}，Pi 追加 /v1/messages
#   "/anthropic"  -> anthropic base = {base}/anthropic（xmplan 这类）
[provider_types.openrouter]
chat      = "{base}/v1"
responses = "{base}/v1"
anthropic = "{base}{anthropic_base}"
models    = "{base}/v1/models"
supported_wires = ["anthropic", "chat", "responses"]

# ── tm：tokenmov 风格 ───────────────────────────────────────────────
[provider_types.tm]
chat      = "{base}/api/v3"
responses = "{base}/api/v3"
anthropic = "{base}/api/anthropic"
models    = "{base}/api/v3/models"
supported_wires = ["anthropic", "chat", "responses"]

# ── anthropic-mirror：Chat 与 Anthropic 共用 /anthropic ─────────────
[provider_types.anthropic-mirror]
anthropic = "{base}/anthropic"
chat      = "{base}/anthropic"
models    = "{base}/v1/models"
supported_wires = ["anthropic", "chat"]

# ── anthropic-apps：阿里 token plan 风格 ────────────────────────────
[provider_types.anthropic-apps]
anthropic = "{base}/apps/anthropic"
chat      = "{base}/apps/anthropic"
models    = "{base}/compatible-mode/v1/models"
supported_wires = ["anthropic"]
```

### 字段语义

| 字段 | 含义 |
|---|---|
| `{base}` 占位符 | 实例提供的域名或基址 |
| `chat` / `responses` / `anthropic` | **wire 的 base_url**，不是最终 operation URL |
| `models` | 完整 URL（这是唯一含最终路径的字段） |
| `supported_wires` | 该类型支持的协议上限 |
| `default_wires` | 可选，实例省略 wires 时的默认值 |

`{base}` 会被规范化为去掉尾斜杠，避免 `//` 重复。

## 4. 实例文件格式

`.agent_instances.toml`（仍在 `~/`）。字段统一用 `base_url`，不再有 `super_base_url`。

```toml
version = 3

[instances.gzlangze]
type = "tm"
base_url = "https://token.gzlangze.cn"
secret_key_name = "gzlangze"
pi_profile = ["default"]
wires = ["anthropic", "chat", "responses"]

# 模型可见性：这些名字不注册到 Pi
[instances.gzlangze.models_exclude]
patterns = ["cosyvoice-*", "omnihuman-*", "typesafe/jev-*"]

# 模型能力修正：网关名在 models.dev 里查不到时，指向真实条目。
# 只影响 Pi 侧展示的能力与限额，不改变发给网关的模型 ID。
[instances.gzlangze.models."cmcc-dsv41017-free"]
model_catalog = "deepseek/deepseek-v4.1-flash"

[instances.gzlangze.models."TC/glm-5.3"]
model_catalog = "zhipuai/glm-5.3"
```

### `models` 的语义（重要）

key 就是**发给网关的模型 ID**，也是 Pi 里显示的 ID，两者恒等。

`model_catalog` 只做一件事：当这个 ID 在 models.dev 里不存在或不准时，
指定用哪个目录条目来提供 context window / max output / image / reasoning。

```text
请求发给网关:  { "model": "<key>" }        ← 始终是 key 本身
catalog 查询:  model_catalog 或 key        ← 仅用于取能力元数据
```

**不提供改名能力**。让 Pi 里显示 `fast` 而实际发 `vendor/gpt-5.2` 不在本设计范围内。

需要覆盖单个字段时，直接写在同一个表里：

```toml
[instances.gzlangze.models."cmcc-glm-5.3"]
image_input = false
context_window = 200000
```

### 覆写能力（优先级：实例 > 类型）

```toml
[instances.kimt]
type = "kimicoding"
base_url = "https://api.kimi.com/coding"

[instances.kimt.override]
auth = "bearer"
```

### 极简形态

```toml
[instances.globalai]
type = "newapi"
base_url = "https://globalai.vip"
secret_key_name = "globalai"
```

## 5. 职责重新划分

| 职责 | 原位置 | 新位置 |
|---|---|---|
| URL 派生 | providers.toml | **types repo** |
| wire 能力上限 | providers.toml | **types repo**（实例可覆写） |
| 实际启用 wire | instances | instances（不变） |
| 模型可见性 | providers.toml | **instances** |
| `model_catalog`（能力修正） | providers.toml | **instances** |

| secret | instances | instances（不变） |

`providers.toml` 不再需要。

## 6. 类型 repo 与分发

独立 repo（暂定名 `provider-types`），只放：

```text
types.toml          # 类型定义
types.schema.json   # 可选，编辑器校验
README.md
```

### mise hook 拉取

`mise.toml` 增加任务：

```toml
[tasks.provider-types]
description = "Sync provider type definitions"
run = "./scripts/sync-provider-types.sh"

[tasks.postinstall-all]
depends = ["build-cld", "setup-providers-link", "setup-omp-ext", "provider-types"]
```

`scripts/sync-provider-types.sh` 的逻辑：

```bash
DEST="${XDG_CACHE_HOME:-$HOME/.cache}/provider-types"

if [ -d "$DEST/.git" ]; then
  git -C "$DEST" pull --ff-only
else
  git clone <repo-url> "$DEST"
fi
```

### 运行时查找顺序

```text
1. AGENT_PROVIDER_TYPES         显式文件路径
2. ~/.cache/provider-types/types.toml   由 mise hook 维护
3. 打包内 types.toml                    只含通用类型，作为离线兜底
```

第 3 项很重要：repo 拉取失败时仍能工作。

### 为什么用 hook 而不是 mise 直接装

mise 只管理**工具二进制**，不管理数据文件。TOML 属于数据，因此用 hook 脚本 + `git` 是与其能力匹配的做法，也与本仓库已有的 `postinstall-all` 模式一致。

## 7. 兼容与迁移

1. **保留旧格式读取**：现有 `providers.toml` 继续可用，`version = 1` 走旧路径。
2. **新增 `version = 3`**：表示 `type` + `base_url` 形态。
3. **提供转换工具**：读现有 `providers.toml` + instances，推导每个 provider 最匹配的类型，生成新版实例文件与类型缺口报告。
4. **`cld` 同步支持**：共享 `ts-lib` 的归一化逻辑，`cld` 继续只需 anthropic wire。

## 8. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1 | 类型解析与 `{base}` 派生，纯函数 + 单测 | 逐个 provider 派生结果与现配置逐字段相等 |
| 2 | 实例文件 v3 解析（type/base_url/models_exclude/model_catalog） | 极简形态可列出全部模型 |
| 3 | Pi 注册接入，保留旧格式 | 新旧并存，模型列表一致 |
| 4 | 转换工具 + 类型缺口报告 | 能指出哪些 provider 无匹配类型 |
| 5 | 独立 repo + mise hook + 兜底 | 断网仍可工作 |
| 6 | 删除 providers.toml（显式决策） | 仅在确认后执行 |

## 9. 风险与取舍

- **类型漂移**：网关可能改路径。类型 repo 有版本，实例可覆写，避免全局失效。
- **`kimicoding` 尾斜杠**：`/coding/` 与 `/coding` 实际行为不同，类型需精确保留。
- **类型名只是标签**：`newapi` / `tm` / `openrouter` 不与任何上游产品等价，路径一律以实测为准。
- **不提供改名**：Pi 内显示名恒等于发给网关的模型 ID；`model_catalog` 只补能力元数据。

## 10. 已确认的决策

| # | 决策 |
|---|---|
| 1 | 弃用 `super_base_url`，统一使用 `base_url` |
| 2 | 类型 repo 为 `lrobot/ai-info`，`provider-types.toml` 放仓库根目录 |
| 3 | 顶层使用 `[provider_types.xxx]` |
| 4 | 新格式使用 `version = 3` |
| 5 | 模型配置合并为单个 `[instances.<n>.models.<id>]` 表，只保留 `model_catalog` 与能力覆写字段 |
| 6 | 不提供「改名」能力：Pi 内显示名恒等于发给网关的模型 ID |

## 11. 最终决策

| # | 决策 |
|---|---|
| 1 | 弃用 `super_base_url` → `base_url` |
| 2 | 类型 repo `lrobot/ai-info`，`provider-types.toml` 在仓库根目录 |
| 3 | 顶层 `[provider_types.xxx]` |
| 4 | 新格式 `version = 3` |
| 5 | 模型配置合并为 `[instances.<n>.models.<id>]`，字段为 `model_catalog` + 能力覆写 |
| 6 | 不提供改名：Pi 显示名恒等于发给网关的模型 ID |
| 7 | `openrouter` 增加 `anthropic_base` 参数，`xmplan` 用 `anthropic_base = "/anthropic"` |
| 8 | 现有改名映射（groq/openrouter/tencent）直接删除，未被使用 |

### `xmplan` 的形态（已实测）

```toml
[instances.xmplan]
type = "newapi"
base_url = "https://token-plan-cn.xiaomimimo.com"
anthropic_base = "/anthropic"
secret_key_name = "xiaomiplan"
```

派生结果：

| wire | 值 |
|---|---|
| chat | `https://token-plan-cn.xiaomimimo.com/v1` |
| responses | 同上 |
| anthropic | `https://token-plan-cn.xiaomimimo.com/anthropic` |
| models | `https://token-plan-cn.xiaomimimo.com/v1/models` |

三种 wire 均已实测可用（chat 200、responses 200、anthropic 200）。
