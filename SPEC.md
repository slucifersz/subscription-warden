# SPEC.md — Subscription Warden

> 订阅授权生命周期 agent。核心资产是**轨道无关的授权模型**,支付轨道是可拔插的 adapter。

---

## 0. 一句话定义

每个订阅不是"商户存着你的卡随时扣",而是一份**有边界的授权**(这个商户、每期这么多、最多几期、总额封顶)。AI 负责生成这份授权、持续监控、在情况变化时(涨价 / 闲置 / 有更便宜替代)主动发起再协商。

---

## 1. 架构:四层

```
┌──────────────────────────────────────────┐
│ ① Agent 层                                │
│   OpenAI 驱动。侦查 · 比较 · 生成条款 · 再协商 │
│   【绝对不知道下游是卡还是链】               │
├──────────────────────────────────────────┤
│ ② 授权模型 + 状态机                        │
│   SubscriptionTerms / SubscriptionState   │
│   【核心资产,赛后原样带走】                  │
├──────────────────────────────────────────┤
│ ③ 调度器 + 账本                            │
│   Scheduler 按期触发 · 授权额 vs 实扣额对账   │
│   【两条轨道通用,赛后原样带走】               │
├──────────────────────────────────────────┤
│ ④ 执行器 adapter                          │
│   PaymentRail 接口                        │
│   比赛: PravaAdapter                      │
│   赛后: ChainAdapter (Permit2 + Manager)   │
└──────────────────────────────────────────┘
```

### 铁律

> **除了 `src/rails/prava/` 目录内部,整个代码库不允许出现 "prava" 这个词。**

不允许出现在:类型定义、变量名、数据库字段、环境变量名(用 `RAIL_API_KEY` 不用 `PRAVA_API_KEY`)、UI 文案、注释。

验收方式:`grep -ri "prava" src/ --exclude-dir=rails` 必须返回空。

---

## 2. 授权模型(层②)

### 2.1 SubscriptionTerms

**按链上 `SubscriptionTerms` 设计,不按 Prava API 设计。**Prava 不支持的字段照样保留,在 adapter 里降级处理。

```ts
interface SubscriptionTerms {
  // 主体
  subscriptionId: string;        // 我们自己的 ID,不是 rail 的
  payerId: string;               // 我们自己的用户 ID
  merchantName: string;
  merchantScope: 'listed';       // 订阅场景恒为 listed

  // 金额
  currency: string;              // 'USD'
  amountPerPeriod: string;       // 字符串,避免浮点。每期授权上限

  // 周期
  periodType: 'one_time' | 'weekly' | 'monthly' | 'yearly';
  maxPeriods: number | null;     // 最多扣几期

  // 时间窗
  startAt: string;               // ISO 8601
  endAt: string | null;          // ISO 8601

  // ⚠️ Prava 不强制,由我们在 ③ 层校验
  maxTotalAmount: string | null; // 累计总额上限

  // 幂等与版本
  version: number;               // 每次再协商 +1
  createdAt: string;
}
```

### 2.2 字段映射表(写进代码注释)

| 我们的字段 | Prava mandate | 链上 SubscriptionTerms | 备注 |
|---|---|---|---|
| `payerId` | `externalUserId` | `payer` | |
| `merchantName` | `merchantName` | `merchant` | |
| `currency` | `currency` | `token` | |
| `amountPerPeriod` | `approvedAmount` | `amountPerPeriod` | |
| `periodType` | `recurringFrequency` | `periodSeconds` | 枚举 vs 秒,adapter 转换 |
| `maxPeriods` | `max_charges` | `maxPeriods` | ⚠️ Prava 侧可能仅为 advisory |
| `endAt` | `validUntil` | `endAt` | ⚠️ one_time 在 Prava 侧最长 7 天 |
| `maxTotalAmount` | **无** | `maxTotalAmount` | ⚠️ **Prava 无此能力,③层强制** |

**这张表本身就是情报产出,保留在代码里。**

### 2.3 状态机

```
                ┌─────────┐
                │ pending │  已生成条款,等待用户批准
                └────┬────┘
                     │ 用户批准(passkey / 签名)
                     ▼
                ┌─────────┐
       ┌────────│ active  │────────┐
       │        └────┬────┘        │
       │             │             │
  扣款失败        用户暂停      到期/次数用尽
       │             │             │
       ▼             ▼             ▼
 ┌──────────┐  ┌────────┐   ┌──────────┐
 │ past_due │  │ paused │   │ expired  │
 └────┬─────┘  └───┬────┘   └──────────┘
      │            │
      │ 重试成功    │ 恢复
      └────────────┴──────► active

  任意非终态 ──用户取消──► cancelled (终态)
  条款变更 ──► 生成新 version,旧的 cancelled
```

**必须是显式枚举,禁止用 `isActive: boolean`。**

`past_due` 是我们自己维护的状态,Prava 没有。

---

## 3. 调度器与账本(层③)

### 3.1 Scheduler

**触发方永远是 scheduler,不是用户点击。**即使 UI 上有"立即扣款"按钮,它也只是往队列里塞一个 job。

理由:链上方案是 keeper 模式,方向反了赛后要重写。

```ts
interface ChargeJob {
  subscriptionId: string;
  periodIndex: number;      // 第几期,从 0 开始
  scheduledAt: string;
  attempt: number;          // 第几次尝试
}
```

### 3.2 幂等键设计

```
reference = `${subscriptionId}:${periodIndex}:${attempt}`
```

⚠️ **关键陷阱**:Prava 在扣款失败后会清除幂等键,所以同 reference 重放会变成一笔新扣款。因此:

| 场景 | 处理 |
|---|---|
| 网络超时,结果未知 | **同 attempt 重放**(安全:若已成功会返回原结果 + `deduplicated: true`) |
| 明确返回失败 | **attempt + 1**,新 reference,计入重试次数 |
| `THRESHOLD_EXCEEDED` / 商户不匹配 / mandate 非 active | **不重试**,转 `past_due` 并通知用户 |
| `NO_TOKEN`(500) | 有限次重试(最多 3 次) |

### 3.3 重试节奏

失败后第 1 天、第 3 天、第 7 天各重试一次。三次都失败 → `past_due` 且通知用户。

### 3.4 账本

每一期落一条记录,**不依赖 rail 的状态查询**:

```ts
interface ChargeRecord {
  subscriptionId: string;
  periodIndex: number;
  attempt: number;
  authorizedAmount: string;   // 我们授权的
  chargedAmount: string | null; // 实际扣的
  variance: string | null;      // 差额 ← 对账层雏形
  status: 'pending' | 'success' | 'failed';
  railTransactionId: string | null;
  railErrorCode: string | null;
  reference: string;
  createdAt: string;
  settledAt: string | null;
}
```

`variance` 字段现在多半恒为 0,**但必须建模**——卡轨道有 authorization/clearing 两个时间点、金额可能不同,链上是一次到位。这个差异是赛后对账层的基础。

### 3.5 maxTotalAmount 强制

Prava 不强制累计上限,所以**每次 charge 前必须在层③校验**:

```
SUM(charges.chargedAmount WHERE status='success') + 本次金额 <= maxTotalAmount
```

超出则拒绝发起,转 `past_due` 并触发再协商。

---

## 4. Adapter 接口(层④)

```ts
interface PaymentRail {
  /** 创建授权。返回 rail 侧的授权 ID */
  createAuthorization(terms: SubscriptionTerms): Promise<{
    railAuthId: string;
    approvalUrl?: string;      // 需要用户交互时返回
    requiresUserAction: boolean;
  }>;

  /** 查询授权状态 */
  getAuthorization(railAuthId: string): Promise<{
    status: 'pending' | 'active' | 'paused' | 'consumed' | 'cancelled' | 'expired';
    spent: string;
    chargeCount: number;
    renewsAt: string | null;
  }>;

  /** 发起一次扣款 */
  charge(params: {
    railAuthId: string;
    amount: string;
    reference: string;
  }): Promise<{
    ok: boolean;
    transactionId: string | null;
    chargedAmount: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    deduplicated: boolean;
  }>;

  /** 撤销授权 */
  cancelAuthorization(railAuthId: string): Promise<{ ok: boolean }>;

  /** 能力声明 —— 让上层知道这条轨道支持什么 */
  capabilities(): {
    nativeRecurring: boolean;      // Prava: true
    enforcesMaxTotal: boolean;     // Prava: false
    enforcesMaxCharges: boolean;   // Prava: 待验证
    fundsReserved: boolean;        // Prava: false
    minAmount: string | null;      // Prava: 待验证
  };
}
```

**`capabilities()` 是这个接口最重要的设计。**它把轨道差异显式化,上层据此决定要不要自己补强制逻辑。赛后 ChainAdapter 返回 `enforcesMaxTotal: true`,层③就可以跳过自校验。

---

## 5. Agent 层契约(层①)

### 5.1 输入输出

Agent **只输出结构化对象,不直接调用任何支付接口**。

```ts
type AgentAction =
  | { type: 'CREATE'; terms: SubscriptionTerms; reasoning: string }
  | { type: 'RENEGOTIATE'; subscriptionId: string;
      newTerms: SubscriptionTerms; reason: string; savingsPerPeriod: string }
  | { type: 'CANCEL'; subscriptionId: string; reasoning: string }
  | { type: 'HOLD'; subscriptionId: string; reasoning: string };
```

`reasoning` 必须是给用户看的自然语言,一到两句。

### 5.2 Agent 必须做的四件事

1. **侦查**:用 web search 查当前价格、是否涨价、有无年付优惠 / 学生价 / 更便宜替代
2. **比较**:结合使用频率(用户录入或估算)判断该续 / 降级 / 换 / 砍
3. **生成条款**:决定 `amountPerPeriod`、`maxPeriods`、`maxTotalAmount` 的具体数值
4. **再协商**:扣款失败(尤其 `THRESHOLD_EXCEEDED`)时生成新方案

### 5.3 禁止

- ❌ 不得输出任何 rail 特定字段
- ❌ 不得直接执行动作,一切须经用户批准
- ❌ 不得在 prompt 里出现 "Prava"

---

## 6. 红线清单

1. `.gitignore` **第一件事**就写好,`.env` 绝不进 git
2. 密钥只在 `.env`,环境变量名不含 rail 名称
3. 金额一律用**字符串**,禁止 float
4. 涉及真实扣款的操作必须人工确认,不进 Claude Code 自动批准白名单
5. 提交材料如实声明"全部代码在赛程内完成"
6. 提交物中**不出现 AllScale 名称、代码或暗示**;ChainAdapter 只是一个空接口 + 注释说明"轨道可替换"

---

## 7. 验收标准(按优先级)

| P | 验收项 | 判定 |
|---|---|---|
| **P0** | 端到端竖切 | 创建订阅 → 生成 terms → 用户批准 → scheduler 触发 → **真实扣款成功** → 账本落一条 |
| **P0** | Prava 隔离 | `grep -ri "prava" src/ --exclude-dir=rails` 返回空 |
| **P1** | 状态机完整 | 六个状态可达,`past_due` 有重试记录 |
| **P1** | Agent 生成条款 | 输出带 `reasoning` 的 `AgentAction`,数值合理 |
| **P1** | 涨价再协商 | 金额超限 → 扣款失败 → agent 产出 `RENEGOTIATE` |
| **P2** | 界面 | 能完整走一遍 demo 分镜 |
| **P2** | maxTotal 自校验 | 超累计上限时拒绝发起 |

**降级预案**:若竖切在第 8 小时未通,砍掉 AI 侦查(建议改硬编码)、砍掉再协商 UI,只保 P0。**没有真交易,一切归零。**

---

## 8. Demo 分镜(3 分钟)

| 时间 | 内容 |
|---|---|
| 0:00 | "取消订阅为什么这么难?因为商户手里有一张能永久扣你钱的卡。" |
| 0:20 | 订阅列表,每行有 AI 的判断和理由 |
| 0:50 | 该续的:点批准 → **passkey → 真实扣款成功**(现场跑) |
| 1:30 | 该砍的:点不批准 → **然后什么都不做** → "不批准,就是取消" |
| 2:00 | **高光**:商户涨价 → 超出授权 → 扣款失败 → agent 弹出再协商方案 |
| 2:40 | "授权模型是轨道无关的" + 展示 `capabilities()` 接口 |

⚠️ 第 0:50 那笔真交易**必须在赛前跑通并录屏备份**。现场失败时切录屏,并诚实说明"这是我们赛前跑的真交易,交易 ID 在这里"。

---

## 9. 技术栈

- Next.js(单体,前后端一起,省时间)
- SQLite 或直接 JSON 文件(24 小时不值得配数据库)
- scheduler 用 `setInterval` + 内存队列即可,不引入 BullMQ
- 界面用 Tailwind,让 Claude Code 调用 `frontend-design` skill
- Prava 集成参照官方 skill:`Prava-Payments/prava-skills`
