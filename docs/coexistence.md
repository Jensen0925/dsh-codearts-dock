# 双插件联测记录

联测使用本机 DeepSeek Harness 内置的 `@deepseek-ai/dsh-llm` 和 npm 发布的 `dsh-codearts@1.4.18`（elegant01）适配器。

| 验证日期 | 宿主 LLM 版本 | Maguo Dock |
| --- | --- | --- |
| 2026-12-29 | `0.4.0-rc.1` | 2.1.0 |
| 2026-12-29 | `0.4.0-rc.1` | 2.0.0 |
| 2026-12-23 | `0.3.0-rc.4` | 1.10.0 |
| 2026-12-15 | `0.3.0-rc.2` | 1.10.0 |
| 2026-12-06 | `0.2.2-rc.5` | 1.9.0 |

各次运行的 `tests/coexistence.test.ts` 均通过全部三个测试，覆盖以下场景。

- `codearts` 与 `codearts-dock` 在真实宿主注册表中分别注册，设置目录拥有各自的命名空间。
- 两个 provider 使用相同模型 ID 时，列表、能力解析、上下文和准备的请求仍归属各自适配器；注册顺序不影响归属。
- 使用发布版原插件适配器，按 `codearts → codearts-dock → codearts` 顺序生成回复，请求只进入对应的传输层，回复内容分别正确。
- 卸载一个适配器后，另一个仍可解析模型；重复占用同一 provider 的注册会被宿主拒绝。

原插件的传输层指向本地 SSE 测试服务，Dock 的传输层使用注入的网关测试实现。测试只提取安装包中的宿主代码，将原插件复制到临时目录，不修改用户的 Harness profile，不读取真实账号，也不请求华为云。

本轮属于宿主注册与适配器联测，尚未覆盖两个完整插件在桌面 UI 中同时启动、真实账号调用、浏览器授权、自动签到、凭据守护进程或双插件调度同时运行。上述验证结果适用于所列版本，不代表已验证其他原插件或宿主版本。

## 果办与其他提供方共存

驿站内置的果办浏览器授权无需另装插件。首次连接后，驿站注册独立的 `officeace-dock`，保留已有的 `officeace` 提供方。只有选择委托给该提供方的连接时，驿站才通过它调用模型。内置账号和自备网关使用各自的授权。

2026-12-26，`tests/officeace-host.test.ts` 在仓库固定的 LLM `0.3.0-rc.4` 和本机 Harness 的 LLM `0.3.0-rc.5` 上分别通过两种连接的离线测试。内置模式未注册第三方 `officeace`，使用模拟云端响应验证登录、同名模型归属、流式文本、工具调用及卸载。委托模式使用模拟提供方。两组测试均未使用真实果办账号。

## 复现

在仓库根目录执行，已安装依赖。macOS 默认发现 `/Applications/DeepSeek Harness.app`；其他安装位置通过 `DSH_INSTALL_DIR` 指定包含宿主 `node_modules` 的目录、应用包或 `app.asar`。

```sh
codearts_peer_dir="$(mktemp -d)"
npm pack dsh-codearts@1.4.18 --ignore-scripts --pack-destination "$codearts_peer_dir"
tar -xzf "$codearts_peer_dir/dsh-codearts-1.4.18.tgz" -C "$codearts_peer_dir"
DSH_CODEARTS_ORIGINAL_DIR="$codearts_peer_dir/package" \
  node node_modules/vitest/vitest.mjs run tests/coexistence.test.ts --reporter=verbose
```

本轮下载的发布包完整性：

```text
sha512-XHOgLeFDriHQW4+h5Gb0UBN2cSFY4/3M6sMy9giF/+4UWiGjZTiLkw1qZ5+MrZ4K0yPf6w2wGT2eiKaUUdvd+A==
```

测试会检查原插件包名及固定版本。没有本机宿主时，整个联测套件显示跳过；未设置 `DSH_CODEARTS_ORIGINAL_DIR` 时，仅跳过发布版原插件联测，其余宿主注册检查照常执行。不能把跳过视为联测通过。
