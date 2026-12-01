<p align="center">
  <img src="icons/dsh-codearts-dock-256.png" width="96" alt="CodeArts Dock · 码道驿站" />
</p>

<h1 align="center">CodeArts Dock · 码道驿站</h1>

<p align="center"><strong>在 DeepSeek Harness 中使用华为云码道模型。</strong><br />一处管理账号、积分与模型配置。</p>

> 第三方非官方插件，与华为及 DeepSeek / DeepSeek Harness 运营方无任何关联。使用需自备有效账号与服务权限；模型调用可能消耗积分或产生费用，本插件不绕过计费。详见[免责声明](DISCLAIMER.md)。

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-codearts-dock"><img src="https://img.shields.io/npm/v/dsh-codearts-dock?logo=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/dsh-codearts-dock"><img src="https://img.shields.io/npm/dm/dsh-codearts-dock?logo=npm" alt="npm monthly downloads" /></a>
  <a href="https://github.com/Jensen0925/dsh-codearts-dock/stargazers"><img src="https://img.shields.io/github/stars/Jensen0925/dsh-codearts-dock?logo=github" alt="GitHub stars" /></a>
  <a href="https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml"><img src="https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

[v1.7.0 更新](#v170-更新) · [快速开始](#快速开始) · [功能一览](#功能一览) · [常见问题](#常见问题) · [使用指南](docs/USAGE.md) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/Jensen0925/dsh-codearts-dock/issues)

`dsh-codearts-dock` 将码道接入 Harness 的模型选择器，无需额外启动本地代理。支持流式回复、推理输出、工具调用，以及模型支持的图片输入；在对话中即可查看积分、切换账号。

<p align="center">
  <img src="docs/assets/dsh-codearts-dock-model-picker.png" width="640" alt="Harness 对话中的码道模型选择器、优惠标签与积分入口" />
</p>

## v1.7.0 更新

**2026-12-01 发布**，本次更新包括：

- **浏览器授权**：使用系统默认浏览器登录，提供「打开华为云登录页」入口，方便在官网手动切换账号后重新授权。
- **同一账号合并**：统一浏览器授权、AK/SK 和 JSON 导入的身份匹配，合并时保留名称、当前账号和账号池勾选。
- **账号池自动切换**：默认关闭；开启并勾选参与账号后，仅在余额不足或账号级限流且尚未产生回复时切换到备用账号。
- **模型测试与展示**：支持测试文本、图片、工具回传和思考档位；保留优惠标签，移除模型繁忙程度的探测与图标。
- **签到重试**：临时失败按 1 分钟、5 分钟冷却重试，每天最多 3 次；账号页显示尝试次数、下次重试时间和停止原因。

已安装用户可在 Harness 插件管理页更新，或使用 dsh CLI：

```sh
dsh plugin --profile web update dsh-codearts-dock@latest
```

更新后按 Harness 提示启用或重启。完整变化见[更新日志](CHANGELOG.md#170---2026-12-01)。

## 快速开始

准备好支持第三方组合包（bundle）的 **DeepSeek Harness**，以及已开通相应码道服务、具备调用权限的账号。运行环境要求见[兼容范围](docs/compatibility.md)。

### 1. 安装插件

在 Harness 的插件管理页打开安装入口，输入 npm 包名并完成安装：

```text
dsh-codearts-dock
```

npm 发布包已包含编译文件。安装后按 Harness 提示启用插件或重启。

<details>
<summary>使用 dsh CLI 安装或更新</summary>

已配置 Harness CLI 时，可在 Web profile 中运行：

```sh
# 安装
dsh plugin --profile web add dsh-codearts-dock

# 更新
dsh plugin --profile web update dsh-codearts-dock@latest
```

</details>

<details>
<summary>从 Git 仓库或自定义插件索引安装</summary>

在 Harness 的插件安装入口输入仓库地址：

```text
https://github.com/Jensen0925/dsh-codearts-dock.git
```

Git 安装会在本机编译。如果 Harness 提示需要允许构建脚本，请在对应 profile 中允许后重试。

支持自定义插件索引的版本，也可通过「插件 → 发现」安装，索引地址与操作说明见[发布与插件索引](docs/PUBLISHING.md#自定义插件索引)。

</details>

请通过 Harness 安装插件；在任意目录单独运行 `npm install` 不会启用插件。

### 2. 添加账号

打开 **设置 → 码道 → 账号**，点击 **添加账号 → 浏览器授权 → 打开浏览器授权**，在华为云官方页面完成登录。返回后，插件会验证连接并添加账号；同一账号再次授权会更新原有凭证。

授权会沿用浏览器中已登录的华为云账号。如需添加其他账号，请点击 **打开华为云登录页**，在华为云页面手动退出当前账号并登录其他账号，再返回插件点击 **打开浏览器授权**。如果已开始授权，请先在插件中点击 **取消授权**，再切换浏览器中的账号并重新发起授权。

也可选择 **AK / SK**，填入 Access Key ID（AK）和 Secret Access Key（SK），再点击 **添加**。

也可点击 **导入**，选择华为云 `credentials.csv`、每行 `AK,SK` 的文本文件或本插件导出的账号 JSON，预览并确认名单后导入。浏览器授权、AK/SK 和 JSON 导入匹配到同一账号身份时会合并记录，并保留名称、当前账号和账号池勾选。

AK/SK 的获取方法见华为云的[访问密钥获取说明](https://support.huaweicloud.com/iam_faq/iam_01_0618.html)。使用长期 AK/SK 时，插件会自动换取并按需更新 STS 临时凭证，无需手动填写临时令牌。

### 3. 选择模型，开始对话

返回对话，在模型选择器的 **码道 CodeArts** 分组中选择模型，即可使用。

需要精简模型列表或调整参数时，进入 **设置 → 码道 → 模型**，按需调整启用列表、能力开关和上下文长度，再点击 **保存模型配置**。也可先用 **测试模型** 检查配置；测试会发送真实请求，可能消耗少量积分。

## 功能一览

### 多账号管理，积分随时可见

- **集中管理账号**：添加、改名、导入导出，在同一列表查看积分、到期提醒与健康状态。
- **对话中查看余额**：点击输入框旁的积分胶囊，查看各账号余额与更新时间，手动切换当前账号。
- **批量检查状态**：检查全部已添加账号，识别凭证失效或权限不足、余额不足、限流及网络异常。

账号选择在重启后保留。默认不会自动轮换账号；在账号页开启「账号池自动切换」并勾选参与账号后，仅余额不足或账号级限流会在尚未产生回复时切换到池内备用账号。已发出的部分回复不会重发，环境变量凭证也始终优先。

![账号页：多账号积分、到期提醒、健康状态与切换入口](docs/assets/dsh-codearts-dock-account-pool.png)

### 找到合适的模型，按需调整配置

- **更快找到模型**：按名称或 ID 搜索，按已启用、图片或推理能力筛选，按积分倍率排序。
- **逐个调整参数**：配置图片与思考开关、默认推理强度和上下文长度，保存后同步到 Harness。
- **查看优惠与测试**：查看模型倍率和优惠标签，用当前配置草稿测试文本、图片、工具回传和思考档位并查看耗时。

上下文长度受模型目录上限约束，能力开关也以模型实际支持为前提。刷新失败时会继续使用上次成功的缓存目录；首次启动没有缓存时才使用内置目录。成功刷新后会显示新增、移除和能力变化。目录、倍率与状态可能存在延迟，实际可用性与计费以上游为准。

![模型页：搜索筛选、能力开关、推理强度、上下文长度与模型测试](docs/assets/dsh-codearts-dock-model-settings.png)

### 签到、活动记录与诊断

| 功能 | 使用方式 |
| --- | --- |
| 每天自动签到 | 默认关闭；开启后，仅在插件运行期间为全部已添加账号尝试领取每日签到；临时失败按 1 分钟、5 分钟冷却重试，每天最多 3 次，并显示次数、下次重试时间和停止原因。 |
| 手动一键签到 | 为全部已添加账号尝试领取签到及其他合资格福利，资格与结果以上游为准。 |
| 本机活动记录 | 保留最近 200 条账号、配置、签到及异常事件，支持筛选和清空，重启后保留。 |
| 连接诊断 | 检查连接状态，复制经过字段筛选的诊断信息，辅助定位问题。 |

签到规则、凭证优先级、配置草稿等详细行为见[使用指南](docs/USAGE.md)。截图用于展示界面，模型、余额、倍率及活动以当前版本和上游数据为准。

## 常见问题

<details>
<summary>安装后看不到码道设置页？</summary>

确认插件已启用，并查看 Harness 的加载错误；按宿主提示完成重启。Git 安装还需确认构建脚本已获准执行。

</details>

<details>
<summary>切换账号后，为什么请求仍使用原来的身份？</summary>

凭证按「环境变量 → 本机账号池 → 本机、本人已登录的码道客户端」依次解析。启动 Harness 时设置的 `CODEARTS_AK`、`CODEARTS_SK` 优先于账号页的选择；需要使用账号池时，请移除对应环境变量后重新启动 Harness。详见[账号与凭证](docs/USAGE.md#账号与凭证)。

</details>

<details>
<summary>积分、模型目录加载失败，或回复中途断开？</summary>

先在账号页检查全部账号，在模型页重读目录，再查看「诊断」分栏。优先检查网络、凭证、服务开通情况与权限。缓存或内置目录不代表模型的实时状态。

回复在收到完成信号前断开时会提示异常；只有上游明确返回繁忙原因，才能据此判断是服务拥堵。排查方法见[回复中断与诊断](docs/USAGE.md#回复中断与诊断)。

</details>

<details>
<summary>从旧版 dsh-connect-codearts 升级，需要重新配置吗？</summary>

账号、偏好和签到记录会自动沿用，旧文件保留不动。请停用旧插件，避免新旧插件同时注册同一个 `codearts` provider。

当前版本已移除模型预设、配置备份及加密备份恢复入口；账号迁移可使用账号页的导入、导出。详见[本机配置与旧版迁移](docs/USAGE.md#本机配置与旧版迁移)。

</details>

## 数据与凭证

账号凭证在本机以明文保存，普通账号导出也包含密钥，请妥善保管。模型请求与必要的认证信息会发送到配置的网关和认证服务；自定义网关应使用可信地址。存储位置、网络边界和诊断信息处理方式见[安全说明](SECURITY.md)。

活动记录不保存密钥或对话内容。提交 [Issue](https://github.com/Jensen0925/dsh-codearts-dock/issues) 时，请提供 Harness 版本、插件版本、复现步骤及脱敏诊断，并检查截图和日志；安全问题请通过[私密报告渠道](SECURITY.md#报告安全问题)反馈。

## 开发与贡献

使用满足 [Node.js 要求](docs/compatibility.md)的运行环境及 pnpm 10，在仓库目录运行：

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
```

宿主模块源码位于 `src/`，构建输出到 `dist/`。浏览器端入口由 `src/client.ts` 生成 `client.js`；修改客户端时，请同时提交源码与生成文件。真实网关测试 `pnpm run test:live` 可能消耗账号额度。宿主集成测试会在 macOS 自动探测已安装的 Harness；其他平台请将 `DSH_INSTALL_DIR` 设为安装目录。

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/USAGE.md) | 账号凭证、模型配置、签到、活动记录与旧版迁移。 |
| [兼容范围](docs/compatibility.md) | 运行环境、宿主依赖与验证方式。 |
| [提交约定](docs/COMMITS.md) | 提交信息、生成文件和版本号规则。 |
| [发布说明](docs/PUBLISHING.md) | 插件索引、发行检查与 npm 发布流程。 |
| [更新日志](CHANGELOG.md) | 各版本的重要变化。 |

欢迎通过 [Issues](https://github.com/Jensen0925/dsh-codearts-dock/issues) 反馈问题、提出建议，或提交 Pull Request。

## 许可证

[MIT](LICENSE) · [第三方声明与许可](THIRD_PARTY_NOTICES.md) · [免责声明](DISCLAIMER.md) · [安全说明](SECURITY.md)

Huawei、CodeArts、码道、DeepSeek 及 DeepSeek Harness 等名称和商标归各自权利人所有，仅用于说明兼容对象。
