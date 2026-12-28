# 架构说明

本文描述 `dsh-codearts-dock`（码道驿站）的模块边界与不变量。使用与安全边界见 [使用指南](USAGE.md) 和 [安全说明](../SECURITY.md)。

## 总览

```
DeepSeek Harness Host
        │ LlmAdapter（进程内调用，无本地端口）
        ▼
   GatewayAdapter / OfficeAceAdapter
        │
        ├─ 码道：src/gateway.ts 的签名协议 + src/protocol/*
        └─ 果办 OfficeAce：src/officeace/transport.ts（OpenAI 兼容）
        │
设置页 (src/client.ts → client.js)
        │ /plugins/dsh-codearts-dock/... 的本地 HTTP 路由
        ▼
   src/index.ts 路由 → installOfficeAce() / recordOperation() → store / activity / credentials
```

## 目录责任

| 目录/文件 | 责任 |
| --- | --- |
| `src/officeace/store.ts` | `officeace.json` 的加载、校验、持久化；状态只在这里改写 |
| `src/officeace/service.ts` | OfficeAce 的命令分发（status/mutate/discover），命令完成后记活动 |
| `src/officeace/adapter.ts` | `OfficeAceAdapter`：native / gateway / host 三种账号的路由与流式转换 |
| `src/officeace/auth.ts` | 华为云浏览器授权：PKCE + DPoP、授权状态轮询、续期 |
| `src/officeace/transport.ts` | OpenAI 兼容 HTTP：大小上限、超时、错误分类、SSE 解析 |
| `src/officeace/credits.ts` | 订阅积分与签到的 V11-HMAC-SHA256 签名请求 |
| `src/officeace/contract.ts` | 上游 HTTP 响应的解码边界（业务失败 / 协议违约只在解码器判定） |
| `src/adapter.ts` | 两个渠道共享的 `GatewayAdapter` 底座（消息转换、流组装、重试） |
| `src/index.ts` | 插件入口：注册、路由、定时器、迁移 |
| `src/client.ts` | 设置页（编译为 `client.js`） |

## 状态不变量

`officeace.json` 及内存中的 `State` 必须满足（`validState` 在加载与每次写入前检查）：

1. `revision` 是合法非负整数。**每次配置状态变化 +1**（凭据轮换不算配置变化）；比较快照是否过期只看 revision，不看对象引用。
2. 账号 `id` 在 `accounts` 中唯一。
3. `activeId` 为 `null` 当且仅当 `accounts` 为空；否则必须在 `accounts` 中。
4. native 账号的 `claimedAt` 若存在，必须是正的 safe integer（毫秒时间戳）。

写入规则：

- 所有持久化走 `OfficeAceStore.#write`：临时文件 → `fsync` → `fileSignature` 比对 → 备份 `.bak` → `rename` → 目录 `fsync`。
- 外部修改过文件（revision 变化）的写入必须被拒绝，不能覆盖。
- `commit(previous, patch)` 在 revision 不匹配时抛 `StateConflictError(409)`，调用方不得重放原请求。

## 错误与解析边界

- 上游 HTTP 响应的业务失败/协议违约只在 `transport.ts` + `contract.ts` 解码，对外只有固定中文文案 + 固定错误码。
- `OfficeAceError.switchAccount` 只对明确「账号级」的额度不足/限流置真；模型级、全局、付费墙的 402/429 都不能触发自动换号。
- 所有读取的上游响应都有字节上限，流式响应还有总时长、空闲超时与完成后的 drain 超时。
- 取消信号必须传到 `fetch`/reader；被取消或退化的响应体必须 `cancel()` 释放。

## 修改须同步的文件

- 改 `src/client.ts` 必须重新运行 `pnpm run build:client` 生成 `client.js`（CI 会检查 diff）。
- 改 `src/**`（除 client）后跑 `pnpm run build` 更新 `dist/`。
- 改版本/peer range 时同步 `docs/compatibility.md` 的声明表。
