# 卡轨道 vs 链上轨道:订阅授权能力对照

> 内部研究文档。基于 Agentic Commerce Hackathon 期间对 Prava 的一手集成经验,
> 与链上 Permit2 + SubscriptionManager 方案的对照分析。
>
> **状态**:🟡 进行中 · 最后更新:____

---

## 摘要(最后写)

_三句话:最重要的发现是什么、对我们的订阅方向意味着什么、下一步建议做什么。_

---

## 1. 授权模型能力对照

| 能力维度 | 卡轨道(Prava) | 链上(Permit2 + Manager) | 备注 |
|---|---|---|---|
| 商户限定 | ✅ `merchantScope: listed` | ✅ `merchant` | 对等 |
| 单笔额度上限 | ✅ `approvedAmount` | ✅ `amountPerPeriod` | 对等 |
| 有效期 | ✅ `validUntil` | ✅ `startAt` / `endAt` | 对等 |
| 周期性语义 | ✅ `weekly/monthly/yearly` | ✅ `periodSeconds` | **卡轨道是枚举,链上是任意秒数 → 链上更灵活** |
| 次数上限 | ⚠️ `max_charges` 语义矛盾 | ✅ `maxPeriods` | **见 §2.1** |
| **累计总额上限** | ❌ **无** | ✅ `maxTotalAmount` | **链上明确胜出,见 §2.2** |
| 条件性(如"涨价超20%则拒") | ❌ | ✅ 合约可编程 | 未验证具体实现成本 |
| 多方/共享额度池 | ❌ | ✅ 多签可实现 | 待研究 |
| 可组合(子授权委托子 agent) | ❌ | ⚠️ 理论可行,未见成熟方案 | 待研究 |
| 撤销 | ✅ API/CLI/Dashboard | ✅ 用户自发交易 | 见 §2.4 |
| 强制执行方 | Visa 网络层 | 智能合约 | **见 §2.3,这是最本质的差异** |
| 资金预留 | ❌ 不预留 | ❌ 纯 Permit2 不预留 | **对等,见 §2.5** |

---

## 2. 关键发现

### 2.1 `max_charges` 语义矛盾 ⚠️

Prava 官方文档自相矛盾:

- Create Session API:`max_charges` = "Maximum number of charges allowed against this mandate",默认 1
- CLI 文档:称其为 "advisory hint",并说真正执行的上限是**金额**而非次数

**如果 advisory 的说法为准,则卡轨道实际只强制三个维度:每笔金额上限 + 有效期 + 商户。**

**实测结论**:____
_(方法:创建 max_charges=2 的 mandate,尝试第 3 次扣款,看是否被拒)_

---

### 2.2 卡轨道无累计总额上限 ✅ 已确认

Prava 的 `spent` 和 `chargeCount` 是**只读观测字段**,不构成强制约束。

链上 `SubscriptionTerms.maxTotalAmount` 由合约硬校验。

**对我们的含义**:
- 这是链上方案的**第一个可宣传的实质优势**
- 用户可以自己验证"这个订阅最多能扣走我多少钱",卡轨道做不到
- 我方实现时应在合约层强制,不要放在后端服务

---

### 2.3 强制执行方:Visa 网络 vs 智能合约 ✅ 已确认

实证:超过 mandate 上限时返回的 `THRESHOLD_EXCEEDED`,官方明确说明这是 **Visa 返回的拒绝原因**,不是 Prava 的 API 错误码。

**所以卡轨道的 network-level enforcement 是真的**,不是 Prava 在自己数据库里判断。这比"服务商自律"强得多。

**但仍然是信任模型的差异**:
- 卡轨道:你必须信任 Visa 忠实执行 mandate 规则,规则本身不可公开验证
- 链上:规则是公开代码,任何人可验证,无需信任任何中介

**这是两条轨道最本质的差异,也是我们叙事的核心。**

---

### 2.4 撤销的即时性 🟡 部分确认

文档明确:`POST /v1/mandates/{id}/cancel` 后 status 变 `cancelled`(终态),未来扣款全部停止,已完成扣款不受影响。

**文档未回答的竞态**:
- 取消前已生成、尚未使用的一次性凭证是否失效?
- Cancel 和 Charge 同时到达如何裁决?
- 已进入下游商户授权流程、结果未回的交易?

**实测结论**:____

**对我们的含义**:链上撤销是一笔交易,确认即生效,竞态窗口是区块时间。卡轨道的竞态窗口不透明。____

---

### 2.5 资金不预留 —— 对我们是好消息 ✅ 已确认

Prava 明确:不托管资金、不要求充值、创建 mandate 不扣款、`approvedAmount` 只是每笔上限。

**关键推论**:Ready 的 co-signer 软冻结、Gnosis Pay 的 Delay Module 是**那些产品额外做的**,不是卡轨道自带能力。

**所以我们做链上订阅时用纯 Permit2、不做预留,并不落后于 Prava。**

这直接回答了"要不要强制智能账户"的问题:**第一版可以不强制**,纯 EOA + Permit2 即可达到与卡轨道同等的保障水平。若日后要超越,再上 soft hold。

---

## 3. 失败处理与幂等(可直接借鉴)

卡轨道在这方面成熟度明显更高,以下设计我方应直接采用:

### 3.1 双层错误结构

| 层 | 结构 | 例 |
|---|---|---|
| API 级 | `error.code` / `error.message` / `error.details` + `X-Response-ID` | `VAL_2001`, `AUTH_REQUIRED`, `MANDATE_FORBIDDEN` |
| 业务级拒付 | 正常响应体 + `status: failed` / `fetchStatus: FAILURE` / `errorCode` | `THRESHOLD_EXCEEDED` |

**借鉴点**:把"调用失败"和"扣款被拒"分成两层,不要混在一个错误码空间里。

### 3.2 幂等键陷阱 ⚠️

`reference` 是幂等键,相同 `mandateId + reference` 返回原结果并标 `deduplicated: true`。

**但扣款失败后 Prava 会清除该幂等键**,因此失败后用同 reference 重试会变成一笔全新扣款。

**借鉴点**:我方合约/服务的幂等设计必须明确区分:
- 结果未知的重放(应返回原结果)
- 明确失败后的重试(应作为新尝试并计数)

这个区分在文档里很容易被忽略,是生产事故高发点。

### 3.3 mandate 扣款的两段式语义 ✅ 已实测确认(`mandate charge --help` 真机输出)

- mandate/recurring 能力**只通过官方 CLI 暴露**,无公开 REST API(REST 仅覆盖一次性 session)。
- `mandate charge` 只签发凭据(token + 动态 CVV,30 分钟 TTL),真正扣款发生在商户 checkout —— 即"扣款成功"在卡轨道上是**两段式**的,账本必须以商户侧结果为准,不能以凭据签发成功为准。

**实测结论**(2026-08-01,`prava mandate charge --help`):

1. **charge 无需 passkey**:一次授权后周期扣款免验证,直接返回 single-use token + cryptogram。
2. **mandate 流程没有独立的 report-status 步骤**(与 session 流程不同):charge 直接返回凭据,结账结果由商户侧决定。之前怀疑的"结果上报缺口"不存在——mandate 路径上 rail 根本不收结果。
3. **`-y/--yes` 支持 standing instruction(常设指令)**:批准后可设为无需每次人工确认的自动扣款。**这与链上 keeper 模式同构,是"两条轨道自动扣款语义对等"的直接证据**——调度层按 keeper 方向设计(触发方永远是 scheduler)在卡轨道同样成立。
4. `--mandate-id` 需先从 `mandate list --json` 获取,**不展示给用户**。
5. `--reference` 幂等语义为 **dedup per mandate+reference**;charge 支持 `--json` 原始输出。

原始输出:

```
Usage: prava mandate charge [options]
Charge an approved mandate (no passkey) — returns a single-use token + cryptogram
Options:
  --mandate-id <id>  Mandate id (from `mandate list --json`; not shown to the user)
  --amount <amount>  Amount to charge as a string
  --reference <ref>  Idempotency reference (dedup per mandate+reference)
  --product <json>   Per-charge product JSON (repeatable; defaults to the mandate context)
  -y, --yes          Confirm — pass after the user accepted the offer, or for a standing instruction
  --json             Output raw JSON
```

### 3.4 重试节奏

失败后第 1、3、7 天重试。Prava 服务端**不自动重试**,由调用方负责。

**含义**:链上方案的 keeper 同样需要自建重试,这部分逻辑两边通用。

---

## 4. 开发者体验(对标 AllScale CLI)

| 指标 | Prava | 备注 |
|---|---|---|
| 注册 → 拿到 key | ____ 分钟 | |
| 注册 → 第一笔成功交易 | ____ 分钟 | **最关键的单一指标** |
| 沙箱是否需要审核 | ____ | |
| 有无可结账的测试商户 | ____ | 见 §4.1 |
| 文档卡住的地方 | ____ | |
| 错误信息可操作性 | ____ | |
| 有无官方 AI coding skill | ✅ `Prava-Payments/prava-skills` | **值得抄的做法,见 §4.2** |
| 支持渠道 | Slack,官称 24/7 | |

### 4.1 测试商户

Prava skills 仓库中包含 `zepto-prava-skill`,支持通过 MCP 接入 Zepto(印度即时配送),覆盖购物车、支付链接和卡结账全流程。

**观察 ✅ 已实测确认**:CLI(mandate 流程)是 **Live-only**,没有沙箱环境。Sandbox 测试卡**不能**用于 `collect.prava.space` 的真实结账。

> **重要**:当前用测试卡跑 CLI 结账失败,**不能据此归因为地域限制**。失败的真正原因是 Live-only + 测试卡不可用于生产收单端,与卡 BIN 所属地区无关。演示真实交易需要绑定真实卡。

### 4.2 官方 AI coding skill —— 强烈建议我方跟进 ⭐

Prava 维护了一个专供 Claude Code / Cursor 使用的 skills 仓库,含:
- `SKILL.md`:集成步骤、安全规则、框架指引
- `references/`:详细 API 文档、流程图、测试数据
- `templates/`:各框架现成代码模板

**明确目的是让 AI coding agent 集成时不瞎编 API。**

**对 AllScale CLI 的直接含义**:在 AI 写代码已成主流的当下,**"给 AI 看的文档"和"给人看的文档"是两个产品**。我们的 CLI 上线时应同步提供一个 skills 仓库,一行 `npx skills add` 即可让开发者的 AI 正确集成。

这可能是本次调研中**最直接可执行的一条建议**。

---

## 5. 成本

| 项 | Prava | 备注 |
|---|---|---|
| 对最终用户 | 免费 | 官方明示 |
| 对开发者/企业 | **无公开费率**,需联系销售 | |
| 最小交易额 | ____ | 文档未公开,需实测 |
| 失败交易是否收费 | ____ | |

**实测最小交易额的方法**:尝试 `0.01` / `0.10` / `1.00` USD 扣款,记录哪个被拒及错误码。

**意义**:这个数字量化了卡轨道在 M2M / 微支付场景的边界,反过来就是稳定币轨道的空间。

---

## 6. 结论与建议

### 6.1 我们的订阅 feature 应该怎么做

_待填_

### 6.2 可直接借鉴的设计

1. 双层错误结构(API 级 vs 业务级拒付)
2. 幂等键 + 失败清除的语义(**但要修正其陷阱**)
3. 1/3/7 天重试节奏
4. `capabilities()` 式的能力声明,让上层感知轨道差异
5. **官方 AI coding skill 仓库** ⭐

### 6.3 我们能做得更好的地方

1. `maxTotalAmount` 合约级强制
2. 规则公开可验证,无需信任中介
3. 任意周期长度(非枚举)
4. 条件性执行(涨价拒付等)
5. 微支付场景无最低金额门槛

### 6.4 待进一步研究

- 多方/共享额度池
- 子授权委托(agent 树形委托)
- soft hold 的链上实现成本(Safe Guard / Delay Module)
- 意图匹配问题:两条轨道都无解(mandate 管商户和金额,管不了"买得对不对")

---

## 附:数据准确性说明

- 标 ✅ 的为官方文档明确陈述或实测确认
- 标 🟡 的为部分确认
- 标 ⚠️ 的为文档存在矛盾或未明确
- 空白 `____` 为待实测项

关于 Kulipa / Ready / Solflare 的机制描述来自另一份内部对话记录,其中 Solflare 的具体实现为**合理推断而非链上确认**,引用时请保留此区分。
