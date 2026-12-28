# 运行环境与兼容范围

已用 macOS 版 **DeepSeek Harness `0.3.0-rc.4`** 安装包中的宿主模块完成离线联测。测试使用临时配置和模拟传输，未启动完整桌面应用，也未使用真实账号调用码道。

| 维度 | 声明或验证范围 | 说明 |
| --- | --- | --- |
| Node.js | `^22.19.0 \|\| >=24.9.0` | 以 `package.json` 的 `engines.node` 为准。CI 和发布流程固定使用 Node 24.9.0。 |
| `@deepseek-ai/dsh-llm` | `>=0.1.7-rc.1 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0 \|\| >=0.4.0-rc.1 <0.5.0-0` | 运行时由宿主提供，声明为可选对等依赖。开发和 CI 固定使用 `0.3.0-rc.4`，并兼容 `0.4.0-rc.1` 的 LLM 运行时。 |
| Harness 宿主联测 | `0.3.0-rc.4` | 已验证插件加载、市场索引解析、模型注册、流式文本与推理、工具调用与截断、热重载和禁用。 |
| 双插件适配器联测 | `dsh-llm@0.3.0-rc.4` 与 `dsh-codearts@1.4.18` | 已验证同名模型归属、切换与卸载。历史版本及复现步骤见[联测记录](coexistence.md)。 |
| 普通离线检查 | Node 24.9.0 + pnpm 10 | 类型检查、构建、协议/账号/UI 测试、入口导入、隐私扫描均在 CI 中执行。 |

## 果办 OfficeAce（2.0 测试版）

驿站内置华为云浏览器授权，无需额外安装果办插件或填写 API Key。账号需具备果办服务权限。已有的 Harness `officeace` 委托连接和自备 OpenAI 兼容网关仍受支持。自动切换仅适用于同一网关地址下的账号。

此接入为非官方实现，华为云授权流程或果办接口变动可能影响兼容性。宿主离线联测未使用真实果办账号验证登录、模型调用、积分或签到。操作步骤见[使用指南](USAGE.md#接入果办-officeace)。

## 复验宿主版本

macOS 会自动探测 `/Applications/DeepSeek Harness.app` 与 `~/Applications/DeepSeek Harness.app`。其他平台或自定义安装位置请将 `DSH_INSTALL_DIR` 指向包含宿主 `node_modules` 的目录、应用包或 `app.asar`；DSH 自己导出的 `@deepseek-ai/dsh` 包目录也会被识别。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm exec vitest run tests/host-compatibility.test.ts tests/assembler.test.ts tests/coexistence.test.ts tests/chat-lifecycle.test.ts tests/market-index.test.ts --reporter verbose
```

在输出中核对 `installed Host` 后的版本号。即使没有安装 Harness，`pinned LLM` 仍会使用开发依赖检查流式回复。只有安装宿主后才会运行宿主专属测试。完整离线检查请运行 `pnpm test`。

上表中宿主版本的最后核对日期为 2026-12-23。
