# 浏览器授权接入验证

核对日期：2026-11-29。此次仅阅读公开文档与公开源码，未读取本机登录态、Cookie、密钥或令牌，也未发起登录、换取凭证或调用真实模型。

## 当前结论

浏览器授权在技术上有可参考的实现，所得临时凭证的字段也能与当前网关签名方式对接；尚未确认本插件可使用的独立客户端身份，以及该身份下完整的授权和续期往返。因此当前版本保留「浏览器授权 · 待验证」说明入口，不将其展示为已经可用的登录方式。现有 AK/SK 接入继续可用。

这里的阻碍是客户端身份授权与真实接入验证，不是“浏览器只能拿 Bearer token”或“OAuth 凭证与现有网关必定不兼容”。公开代码恰好提供了临时 AK/SK/security token 的兼容路径。

## 已确认的证据

- 华为云[码道 IDE 快速启动](https://support.huaweicloud.com/usermanual-codeartsagent/codeartsagent_ug_0002.html)明确说明，官方客户端会跳转浏览器完成账号验证与授权后返回 IDE。该用户指南描述的是官方客户端的使用流程，没有给本插件分配客户端身份。
- 华为云 [IAM 临时访问密钥文档](https://support.huaweicloud.com/eu/api-iam/iam_04_0002.html)说明了临时 AK/SK 与 security token 配套使用和请求签名的基本约束。当前仓库 `src/gateway.ts` 使用 AK/SK 生成 HMAC 签名，`src/credentials.ts` 已能在运行期接受包含 `securityToken` 的临时三元组。
- 公开源码 [elegant01/dsh-codearts 的 OAuth 模块](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/src/oauth.ts)实现 PKCE、DPoP、本机回调、授权码交换与刷新。响应解析包括临时 AK、SK、security token、过期时间及 refresh token；其[网关模块](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/src/upstream.ts)仍向同一 `snap-access` 聊天端点发送 HMAC 签名请求，故字段和接入方式在源码层面兼容。其登录默认复用 `codearts-agent` 和 `snap_AIIDE` 标识；本次未找到该标识可由本插件独立注册或获准使用的官方依据。
- 另一条公开实现 [AIcivilization/dsh-checkin-all 的 ticket 登录](https://github.com/AIcivilization/dsh-checkin-all/blob/c0eb686fb7485ada7f08dabaa57775ca16f2460f/lib/providers/codearts-login.js)经浏览器回调后使用 ticket 接口解析临时三元组，声明为 `snap_jetbrains`。它没有提供可确认的 refresh-token 续期路径，不能把“过期后重新登录”误报为“自动续期”。
- 华为云确有 [IAM 身份中心 RegisterClient API](https://support.huaweicloud.com/api-identitycenter/RegisterClient.html)，但其文档范围是向 IAM 身份中心注册客户端。不能仅因都使用 OAuth，就推断它签发的客户端或令牌能用于 CodeArts 的门户授权端点及当前网关。

以上第三方仓库的公开实现均带 MIT 许可证：[dsh-codearts 许可证](https://github.com/elegant01/dsh-codearts/blob/57f41127e289489849bdc2b133a2abe48a579b95/LICENSE)、[dsh-checkin-all 许可证](https://github.com/AIcivilization/dsh-checkin-all/blob/c0eb686fb7485ada7f08dabaa57775ca16f2460f/LICENSE)。源码的复用许可不等同于上游授予某个 OAuth 客户端身份的使用权限。本次未复制其授权实现或客户端身份到运行代码。

## 真正接通前需要完成的事项

1. 确认面向本插件、可用于 CodeArts 的客户端注册或授权途径，包括允许的回调形式、作用域和续期约束。
2. 使用 PKCE 和新生成的 DPoP 密钥发起授权，只监听本机回环地址；验证一次性关联信息、回调路径和请求方法。超时或取消后释放回调服务，不向日志输出授权码、回调 secret、私钥或令牌；不盲目跟随任意回调中的重定向地址。
3. 为 OAuth 账号增加明确的存储结构。当前账号文件只保存永久 AK/SK，不能把临时三元组伪装为永久密钥；账号 ID 也不能仅由会轮换的临时 AK 决定。应持久化有效期、刷新令牌、对应 DPoP 私钥与原客户端身份，并采用权限受限的原子写入。
4. 同一账号的续期需串行化，正确处理刷新令牌轮换；网络或临时限流与 `invalid_grant` 必须区分。缺少有效期或刷新材料时应提示重新登录，不能虚构有效期或无限重试。
5. 用离线假端点测试状态校验、取消、超时、端口清理、令牌字段验证和轮换写入。身份依据明确后，再由用户主动进行真实浏览器授权，并用只读目录验证临时凭证可用于当前签名/会话协商路径。离线测试通过不能替代这一步。

## 当前界面表述

在原有添加账号表单中保留「AK/SK」入口，并提供「浏览器授权 · 待验证」说明页签。说明应直接写明尚未接通、当前使用 AK/SK，以及正在验证客户端身份、回调和续期。真实插件不提供“模拟授权成功”按钮，也不会发出未经验证的授权 URL。
