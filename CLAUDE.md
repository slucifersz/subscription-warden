# CLAUDE.md

## 项目

**Subscription Warden** — 订阅授权生命周期 agent。

完整规格见 `SPEC.md`。**动手前先完整读一遍 SPEC.md,它是唯一权威。**

背景:这是 48 小时黑客松项目(Agentic Commerce Hackathon,主办方 Prava)。时间极紧,**优先保证端到端跑通,而不是功能完整或代码优雅**。

---

## 最重要的一条约束

> **除了 `src/rails/prava/` 目录内部,整个代码库不允许出现 "prava" 这个词。**

包括但不限于:类型名、变量名、函数名、文件名、数据库字段、环境变量名、UI 文案、注释、README 正文。

- 环境变量用 `RAIL_API_KEY`,不是 `PRAVA_API_KEY`
- 类型叫 `PaymentRail`,不是 `PravaClient`
- 错误码映射到我们自己的枚举,不直接透传

**原因**:赛后要把这个 adapter 整个删掉换成链上实现。做到这一条,那就是删一个目录;做不到,就是一次重构。

**自检命令**(每完成一个模块跑一次):
```bash
grep -ri "prava" src/ --exclude-dir=rails
```
必须返回空。

---

## 四条设计决定(不可改)

### 1. 扣款触发方永远是 scheduler
即使 UI 上有"立即扣款"按钮,它也只是往队列塞 job,由 scheduler 消费。

**原因**:链上方案是 keeper 模式。方向反了赛后整个调度层要重写。

### 2. 授权模型按链上设计,不按 Prava API 设计
`SubscriptionTerms` 的字段以 SPEC.md 第 2.1 节为准。Prava 不支持的字段(如 `maxTotalAmount`)**照样保留**,在 adapter 或层③做降级/自校验。

**原因**:卡轨道表达力弱于链上。按弱的一侧设计,赛后要重构。

### 3. 状态必须是显式枚举
`pending / active / paused / past_due / cancelled / expired`。

**禁止 `isActive: boolean`。**

### 4. 每笔扣款记录 `authorizedAmount` 和 `chargedAmount` 的差额
即使现在恒为 0。这是赛后对账层的基础。

---

## 目录结构

```
src/
  agent/          # 层① OpenAI。不得 import 任何 rails/ 下的东西
  domain/         # 层② SubscriptionTerms, 状态机
  ledger/         # 层③ scheduler, 账本, maxTotal 校验
  rails/
    index.ts      # PaymentRail 接口定义
    prava/        # ← Prava 相关代码只能在这里
  app/            # Next.js 页面
```

**依赖方向**:`app → agent/ledger → domain`,`ledger → rails/index`。
**`agent/` 绝对不能 import `rails/`。**

---

## 安全红线

1. **第一件事写 `.gitignore`**,确保 `.env` 不进 git。本仓库赛后要开源
2. 密钥只从环境变量读,**永远不要写进代码或提交到 git**
3. 涉及真实扣款的命令,**停下来让用户确认**,不要自动执行
4. 不要把 API key 打印到日志或错误信息里

---

## Prava 集成要点(已调研,直接用)

参考官方 skill:`https://github.com/Prava-Payments/prava-skills`

已确认的事实:

- **支持 recurring mandate**:`one_time` / `weekly` / `monthly` / `yearly`
- **一次 passkey 授权后,后续扣款不需要再次 passkey**
- **Prava 不自动调度**,每期扣款必须由我们发起 → 所以 scheduler 是必须的
- recurring 的 `merchant_scope` 只能是 `listed`
- `one_time` 的 `valid_until` 最长 7 天
- 创建 mandate 是 authorize-only,**不扣款、不预留资金**
- **没有 `maxTotalAmount` 能力** → 我们在层③自己校验
- `max_charges` 语义在官方文档中存在矛盾(API 说是硬上限,CLI 文档说是 advisory hint)→ **不要依赖它,自己校验次数**

### 幂等陷阱(重要)

`reference` 是幂等键。**但扣款失败后 Prava 会清除该键**,所以同 reference 重放会变成新扣款。

| 场景 | 处理 |
|---|---|
| 网络超时,结果未知 | 同 reference 重放(安全) |
| 明确返回失败 | attempt+1,换新 reference |
| `THRESHOLD_EXCEEDED` / 商户不匹配 / mandate 非 active | 不重试 |
| `NO_TOKEN` (500) | 最多重试 3 次 |

`reference` 格式:`${subscriptionId}:${periodIndex}:${attempt}`

---

## 工作方式

- **先出计划再动手**(Plan 模式),计划确认后可以连续执行
- 每完成一个模块,跑一次上面的 grep 自检
- 遇到 Prava API 行为和文档不一致 → **记录到 `RAIL_COMPARISON.md`**,不要静默绕过
- 时间紧,不要写单元测试,除非是状态机转换逻辑
- 界面用 `frontend-design` skill,不要自己纠结样式

## 不要做

- ❌ 不要引入 BullMQ / Redis / Postgres,用内存队列 + SQLite 或 JSON
- ❌ 不要做用户注册登录,单用户硬编码即可
- ❌ 不要做多币种,只做 USD
- ❌ 不要重构已跑通的竖切
- ❌ 不要在任何地方提及 AllScale
