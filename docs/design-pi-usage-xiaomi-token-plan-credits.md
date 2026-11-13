# pi-usage Xiaomi Token Plan 信用点用量明细展示

状态: 已完成 (2026-01-27 实施, check + 464 tests 全绿)
日期: 2026-01-27
关联: `design-pi-usage-vendor-instances.md`, `design-pi-usage-proxy-router.md`

## 1. 背景与目标

pi-usage 中 `xiaomi-token-plan-ams/cn/sgp` 三个 provider 目前只做模型探测
(`subscription-probe.ts`), 没有专用用量接口, 报告里看不到真实的 credit 使用百分比。

Token Plan 提供专用查询接口 (查询个人版套餐余额, 不产生模型请求/计费):

- `GET https://<token-plan-cn.xiaomimimo.com>/v1/platform/token_plan`
- 认证: Token Plan 专用 key (`tp-` 前缀), 二选一: `Authorization: Bearer <key>` 或 `api-key: <key>`
- 响应示例:

```json
{
  "object": "token_plan",
  "plan_code": "pro",
  "period": { "start_at": "2026-09-21 23:59:59", "end_at": "2027-09-21 23:59:59" },
  "quota": { "total_credits": 10000000, "used_credits": 1500000, "remaining_credits": 8500000 },
  "auto_renew": false,
  "claw_enabled": false
}
```

目标: 三个 Xiaomi provider 复用现有 `usageApi` 钩子 (Kimi Coding 先例:
`{ url, parse }`, 探测前先查专用接口, 失败自动回退模型探测), 展示
credit 使用百分比 + 明细 (已用/总量/剩余, plan code, 周期起止, auto-renew)。

## 2. 方案对比

| 方案 | 说明 | 取舍 |
|---|---|---|
| A. `usageApi` 钩子 + 从 credential baseUrl 推导端点 (**选定**) | 与 Kimi 一致的既有架构; URL 取 `auth.baseUrl` 的 origin + `/v1/platform/token_plan` | 自动适配每个账号的 dedicated Base URL, 且天然通过 `http.ts` 同源校验 |
| B. 按区域硬编码 host (`token-plan-cn/-ams/-sgp.xiaomimimo.com`) | 配置简单 | 账号 dedicated host 不一致时失效; 与同源约束耦合 |
| C. 仅靠模型探测 + 响应头 | 零新增接口 | 探测要发真实模型请求, 且拿不到 total_credits / period / plan 明细 |

## 3. 已确认决策 (用户选定)

1. **展示形态**: period 窗口 + 明细行:

```
● Xiaomi Token Plan CN — available
  period  ▓▓░░░░░░░░  15% used / 85% left  resets in 11mo
  credits: 1.5M/10.0M used · 8.5M left · plan pro
  period: 2026-09-21 → 2027-09-21 · auto-renew off
```

2. **端点 URL**: 由 provider 已配置的 dedicated Base URL 推导
   (`new URL("/v1/platform/token_plan", auth.baseUrl)`), 不硬编码区域域名。
3. **认证**: 复用现有 provider key (`XIAOMI_TOKEN_PLAN_*_API_KEY` / auth.json
   中 `tp-` key), 同时发送 `Authorization: Bearer` 与 `api-key` 两个头
   (文档允许任一, 双发兼容两种校验)。

## 4. 实现计划 (small change)

### 文件清单

| 文件 | 动作 | 职责 |
|---|---|---|
| `pi-exts/pi-usage/src/xiaomi.ts` | 新建 | `parseXiaomiTokenPlanPayload` (payload → 窗口 + plan 明细)、`xiaomiTokenPlanUsageUrl(baseUrl)`、`xiaomiUsageApiAuthHeaders(apiKey)` |
| `pi-exts/pi-usage/src/types.ts` | 修改 | `SubscriptionQuotaWindow.label?` (窗口标签覆盖, 用于 "period"); `SubscriptionPlanDetail` + `SubscriptionUsage.plan?` |
| `pi-exts/pi-usage/src/subscription-probe.ts` | 修改 | `SubscriptionUsageApiConfig.url` 支持 `(baseUrl) => string`; 新增 `authHeaders?`; parse 返回值携带 `plan` 明细并透传进 `SubscriptionUsage` |
| `pi-exts/pi-usage/src/subscriptions.ts` | 修改 | 三个 xiaomi provider 配置 `usageApi` |
| `pi-exts/pi-usage/src/render.ts` | 修改 | 窗口标签覆盖渲染; `plan` 明细两行 (credits / period) |
| `pi-exts/pi-usage/xiaomi.test.ts` | 新建 | 解析器/URL/认证头单测 (样例 payload, UTC 时间, 缺字段容错, 百分比钳制) |
| `pi-exts/pi-usage/index.test.ts` | 修改 | `usageApi` 动态 URL + 自定义认证头 + `plan` 明细透传的流程测试 |
| `pi-exts/pi-usage/package.json` | 修改 | test 脚本注册 `xiaomi.test.ts` |
| `pi-exts/pi-usage/README.md` / `CHANGELOG.md` | 修改 | 文档与变更记录 |

### 关键语义

- **百分比**: `usedPercent = used_credits / total_credits * 100`;
  `remainingPercent = remaining_credits / total_credits * 100` (clamp 0..100)。
- **窗口归类**: period 时长 ≤8 天 → `weekly` 槽, 否则 → `monthly` 槽;
  两者 `label` 均覆盖为 `"period"` (示例周期是一年, 显示 "month" 会误导)。
- **时间**: `period.start_at/end_at` 为 UTC `YYYY-MM-DD HH:mm:ss`,
  解析必须按 UTC 处理 (JS `Date.parse` 对该格式按本地时间解释);
  `resetAt = period.end_at`, `resetAfterSeconds` 据此推算。
- **容量**: `total_credits <= 0` 或 `used/remaining` 全缺 → 解析失败
  (返回 undefined), 按现有逻辑回退模型探测。
- **透传**: parse 返回 `UsageApiWindows & { plan?: SubscriptionPlanDetail }`,
  Kimi 现有 parse 签名不变, 兼容。
- **细节行**: `credits: <used>/<total> used · <remaining> left · plan <code>`;
  `period: <start> → <end> · auto-renew on|off` (字段缺失则省略对应片段;
  `claw_enabled` 解析并保留在 `plan` 中, 首版不渲染, 避免噪音)。

### 测试与验证

- `npm run check` (tsc) + `npm test` (tsx --test) 全绿。
- 新增用例: 官方样例 payload → 15%/85%、resetAt=UTC end_at、label="period"、
  plan 明细正确; `total_credits=0`/坏 payload → undefined;
  URL 推导 (含 baseUrl 带 path 的情况); 双认证头。
- 回归: Kimi parse 用例、现有 usageApi 流程用例不回退。

## 5. 边界与非目标

- 不新增环境变量; 不改其他 provider 的输出。
- `claw_enabled` 仅解析保存, 不渲染 (后续可按需加)。
- 探测失败/接口失败的回退与合并报错行为沿用 `checkSubscriptionProviderUsage` 现状。
