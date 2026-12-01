# 浏览器授权接入验证

历史验证核对日期：2026-11-30。此前已完成实际插件入口接入、隔离上游 HTTP 闭环，以及真实华为云授权、临时凭证交换、目录、积分与一次续期验证。此前真实测试使用独立临时账号目录。本轮另补跨登录方式的账号去重修复及其回归；历史授权成功不能替代这部分修复的验收。

## 当前结论

浏览器授权入口现已接入实际插件：点击「打开浏览器授权」会创建会话并打开官方授权页；回调后交换临时凭证，通过只读模型目录和用户身份验证后才保存账号，再由界面自动刷新账号列表。采用 PKCE、DPoP 和本机回环回调，默认使用插件自身 `dsh-codearts-dock` 客户端标识。

当前授权入口为「打开浏览器授权」按钮，使用系统默认浏览器；切换账号提示旁提供「打开华为云登录页」链接，指向华为云登录入口，`service` 参数回跳华为云官网。用户在华为云页面手动退出当前账号并登录其他账号后，再返回插件重新授权；链接本身不执行退出操作。若授权已开始，请先在插件中取消本次授权，再切换账号并重新发起授权。插件不主动退出华为云账号或删除用户已有 Cookie。2026-12-01 用户反馈已手工验证退出当前账号后重新授权的登录流程；该反馈对应此前流程，不代表本次更换登录页链接已完成真实浏览器验收，本轮自动化未执行真实网关对话。

后端仍保留 Chrome 或 Edge 独立临时浏览器会话的内部模式，使用每次新建的数据目录隔离普通窗口及已有无痕窗口的 Cookie；当前 UI 不提供该模式入口。此前手动打开 Chrome 无痕窗口的测试仅到华为云短信验证页；这次测试和更早的完整授权成功记录，都不能视为独立启动器或 Edge 的真实端到端验证。

此前在真实 Chrome 中已用插件自身标识完成「点击入口 → 官方授权 → 本机回调 → STS 交换 → 目录验证 → 保存账号 → 界面刷新」完整链路。读取到 9 个真实模型及真实积分；随后独立验证一次真实刷新，刷新令牌已轮换，本地账号 ID 与账号数量保持不变，重建凭证 provider 后仍能读取 9 个模型。全程未发送模型聊天或领取请求。另做真实 PKCE 负向验证：替换为随机错误 verifier 后 STS 返回 HTTP 400，授权状态失败且账号处理回调为 0 次，确认未通过换证的回调无法进入账号保存。

`client_id` 是公开标识，不是客户端密钥。本次实测仅使用本插件的 `dsh-codearts-dock` 标识，未复用官方客户端标识。结果证明当前服务端接受本次授权与续期流程，不据此宣称取得官方背书或独立客户端注册许可。

## 本轮新增的一手证据

- [官方 CLI 授权说明](https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0026.html)列出网页端登录授权和 AK/SK 授权；网页方式用于 TUI。
- 从[官方版本清单](https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/codearts_cli_versioninfo_v1.0.json)定位 [26.11.21 macOS arm64 安装包](https://codearts-agent-obs-cdn.huaweicloud.com/codearts/cli_tui/latest/codearts-install-26.11.21-darwin-arm64.tar.gz)，只做静态检查，未执行其中的程序。其浏览器授权标识为 `CodeArts_Tui`，授权参数包括 `client_id`、`port`、`ticket_id`、PKCE challenge 和 `code_challenge_method=SHA-256`，回调路径为 `/oauth/callback`。
- 官方代码包含两条独立分支：`code` 回调向 `https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens` 交换凭证并支持刷新；`secret+redirect` 回调向 `https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/login/ticket` 交换临时三元组。后者没有刷新令牌，不能报告为支持自动续期，也不能假定它必然继续第二跳 code 回调。
- 使用新生成的 DPoP、随机无效授权码分别测试 `dsh-codearts-dock` 与 `codearts-agent`，STS 均返回 HTTP 400、`STS5.1805: invalid authorization code`。这证明端点可达并识别请求格式，不能证明授权成功，也不能据此确认客户端标识已注册。

## 已确认的证据

- 华为云[码道 IDE 快速启动](https://support.huaweicloud.com/usermanual-codeartsagent/codeartsagent_ug_0002.html)明确说明，官方客户端会跳转浏览器完成账号验证与授权后返回 IDE。该用户指南描述的是官方客户端的使用流程，没有给本插件分配客户端身份。
- 华为云 [IAM 临时访问密钥文档](https://support.huaweicloud.com/eu/api-iam/iam_04_0002.html)说明了临时 AK/SK 与 security token 配套使用和请求签名的基本约束。当前仓库 `src/gateway.ts` 使用 AK/SK 生成 HMAC 签名，`src/credentials.ts` 已能在运行期接受包含 `securityToken` 的临时三元组。
- 公开源码 [elegant01/dsh-codearts 的 OAuth 模块](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/src/oauth.ts)实现 PKCE、DPoP、本机回调、授权码交换与刷新。响应解析包括临时 AK、SK、security token、过期时间及 refresh token；其[网关模块](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/src/upstream.ts)仍向同一 `snap-access` 聊天端点发送 HMAC 签名请求，故字段和接入方式在源码层面兼容。其登录默认复用 `codearts-agent` 和 `snap_AIIDE` 标识；本次未找到该标识可由本插件独立注册或获准使用的官方依据。
- 另一条公开实现 [AIcivilization/dsh-checkin-all 的 ticket 登录](https://github.com/AIcivilization/dsh-checkin-all/blob/c0eb686fb7485ada7f08dabaa57775ca16f2460f/lib/providers/codearts-login.js)经浏览器回调后使用 ticket 接口解析临时三元组，声明为 `snap_jetbrains`。它没有提供可确认的 refresh-token 续期路径，不能把“过期后重新登录”误报为“自动续期”。
- 华为云确有 [IAM 身份中心 RegisterClient API](https://support.huaweicloud.com/api-identitycenter/RegisterClient.html)，但其文档范围是向 IAM 身份中心注册客户端。不能仅因都使用 OAuth，就推断它签发的客户端或令牌能用于 CodeArts 的门户授权端点及当前网关。

以上第三方仓库的公开实现均带 MIT 许可证：[dsh-codearts 许可证](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/LICENSE)、[dsh-checkin-all 许可证](https://github.com/AIcivilization/dsh-checkin-all/blob/c0eb686fb7485ada7f08dabaa57775ca16f2460f/LICENSE)。源码的复用许可不等同于上游授予某个 OAuth 客户端身份的使用权限。本次未复制其授权实现或客户端身份到运行代码。

## 已实现的授权与账号行为

- `POST /auth/browser/start` 创建一次性会话，返回官方授权 URL；`GET /auth/browser/status?sessionId=…` 只返回脱敏阶段；`POST /auth/browser/cancel` 取消会话。沿用插件的本机、同源与 POST 限制。
- 桌面 Harness 中，点击后取得并校验真实授权地址，再调用 `window.open(httpsUrl)`，由 Host 唤起系统默认浏览器。已核对安装版 Host：HTTP(S) 交给 `shell.openExternal`，随后返回 `deny`，因此返回空窗口句柄不代表打开失败，也不应预开 `about:blank`。普通浏览器继续同步预开窗口以规避异步弹窗限制；预开失败时再尝试真实地址，并保留备用链接。只允许官方 HTTPS 授权地址，取消、过期或非法响应不会触发打开。
- 当前界面仅提供「打开浏览器授权」，自动沿用浏览器中已有的华为云登录状态；添加其他账号前需先在浏览器的华为云页面退出当前账号。授权等待时先取消本次授权，再退出并重新授权。
- 后端保留 `mode: 'isolated'` 内部模式，由本机 Host 启动 Chrome 或 Edge，使用独立临时 `--user-data-dir`，而不是单独添加 `--incognito` 后共享已有无痕会话。支持 macOS、Windows 和 Linux 的本机桌面或回环网页，拒绝远程环境请求；找不到支持的浏览器或启动失败时明确返回错误，不静默回退到普通授权。当前 UI 不提供该内部模式入口。
- 该内部独立会话仅管理本次创建的浏览器进程和临时目录；授权成功、失败、取消、超时、插件卸载或用户提前关闭窗口时回收资源。取消会关闭本次窗口，进程退出后才清理临时目录；用户已有浏览器窗口、配置目录和 Cookie 不被读取或删除。
- 使用随机 PKCE、DPoP 密钥与关联信息。校验回调主机、路径、方法、重复字段、已返回的 ticket_id 及重定向白名单。真实浏览器测试发现官方 portal 返回自有不透明 state，不能把它当作 ticket_id 的回显；实际 URL 与官方 CLI 一致不发送自创 state，回调仅对该不透明字段做格式边界校验。授权码必须通过当前会话独有 PKCE verifier 成功交换后才能保存账号。
- 支持 code 和 ticket 两类回调，目录验证失败不保存账号。取消、超时和卸载释放监听端口，迟到的交换结果不创建账号；完整授权期限为 15 分钟。
- 浏览器账号保留 `authType`、临时三元组、有效期和独立稳定本地 ID。code 账号还保存原客户端身份、DPoP 私钥与刷新令牌；ticket 账号明确无刷新材料，过期后提示重新登录。
- 每次浏览器登录会生成新的临时密钥，因此手工添加、浏览器登录和导入均使用只读用户接口返回的 `domain_id + user_id` 匹配账号；永久密钥先换取 STS，再验证身份。同一身份双向更新凭证，保留原 ID、名称、添加时间、当前选择与账号池勾选；不同用户或租户分别保存，不凭显示名、积分或临时密钥判断身份。
- 对缺少稳定身份的旧账号，使用其自身凭证验证；若仍无匹配且存在无法验证的旧身份，不贸然新增重复账号。已明确匹配或成功恢复身份的重新登录可以更新，不受其他未知身份的旧账号过期及排列顺序影响。新的凭证无法验证时不保存，外部 JSON 的身份声明必须独立验证后才能用于合并。
- JSON 导入保留身份与本地 ID；混合登录方式的记录按任意顺序导入都合并到同一账号。登录方式转换后重启不重新计算 ID；已有自定义名称与主动清空的名称均予以保留，默认「浏览器授权账号」才继承已有自定义名称。
- 导入预览不写账号或偏好，也不交换刷新令牌。未过期凭证可只读验证；已过期浏览器凭证在预览中拒绝验证，确认导入时才允许续期。合并别名随账号库一起持久化，账号池偏好保存中断后可在重试或重启时恢复勾选。
- 账号文件采用 `0600` 权限、唯一临时文件和原子重命名。导出文件含完整登录材料，应妥善保管；普通账号和授权状态接口不返回这些材料。导出再导入保留浏览器账号类型，不降级成永久 AK/SK。
- 同一账号的续期串行合并，轮换材料一次写入并保留本地 ID、名称与其他账号。`invalid_grant` 提示重新登录，临时网络失败设置重试间隔；删除中的账号不会被迟到续期复活。
- 新增账号沿用现有语义：首个账号自动成为当前账号，已有当前账号时不抢占选择；AK/SK 草稿在页签切换期间保留。

## 闭环测试范围

`tests/browser-auth-integration.test.ts` 使用真实 Host HTTP 路由和真实本机回调服务，仅替换外部华为云上游。覆盖 code/ticket 授权、PKCE/DPoP、完整 HMAC 签名、模型目录和稳定身份验证、双向跨登录方式更新、旧密钥重导入、混合 JSON 顺序、预览只读与身份伪造拒绝、旧身份回填竞态、账号池勾选迁移、独立新进程重读、列表积分读取、目录刷新、并发续期轮换，以及失败和取消路径。

`tests/browser-auth.test.ts` 覆盖协议会话、取消、超时、端口清理与脱敏；`tests/browser-credentials.test.ts` 覆盖持久化、导入导出、重启读取、稳定 ID、续期串行和删除保护。实际客户端 UI 测试覆盖点击、备用链接、轮询成功、失败重试、取消、超时及卸载后的迟到响应。

`tests/account-reconciliation.test.ts` 注入偏好写入失败，验证账号合并后的持久别名、重试恢复、连续别名映射和主动取消勾选；避免把单次写入成功误当作跨文件状态已经一致。

## 可重复运行的授权探针

仓库提供 `scripts/verify-browser-auth.ts`，可主动启动本机回调并输出官方授权 URL：

```sh
node --import tsx/esm scripts/verify-browser-auth.ts --auth-style cli --status-file /tmp/dca-browser-auth-status.json
```

默认使用本插件的 `dsh-codearts-dock` 客户端标识。`--client-id` 可以显式指定验证身份，`--auth-style ide` 可以使用带 IDE 参数的授权 URL。探针等待 15 分钟，登录由用户在官方页面完成；不读取既有账号或浏览器 Cookie，不写入账号文件。临时三元组和 DPoP 私钥只驻留内存，状态文件只记录阶段、字段是否存在及脱敏错误码。

收到 code 后验证凭证、只读目录、一次刷新和刷新后的目录；收到 ticket 后验证凭证与目录，明确报告无刷新材料。脚本不会发送模型聊天请求。探针保留独立的 13 项离线测试，并与实际插件共用 `src/browser-auth.ts` 协议实现；这些测试不能替代用户登录后的真实端到端结果。

此前未完成的历史探针会话不作为成功证据。本次成功结论来自上述独立目录中的真实 UI 与服务端结果；测试结束清理该临时目录中的登录材料。
