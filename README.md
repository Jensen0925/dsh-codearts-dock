<div align="center">

<img src="icons/dsh-codearts-dock-256.png" width="96" alt="码果驿站图标" />

# Maguo Dock · 码果驿站

**在 DeepSeek Harness 中使用华为云码道，也可接入果办 OfficeAce。**

码道与果办独立管理 · 模型配置与测试 · 流式回复与工具调用

<sub>第三方非官方插件，与华为及 DeepSeek / DeepSeek Harness 运营方无任何关联。</sub>

[![npm version](https://img.shields.io/npm/v/dsh-codearts-dock?logo=npm)](https://www.npmjs.com/package/dsh-codearts-dock)
[![npm downloads](https://img.shields.io/npm/dt/dsh-codearts-dock?logo=npm)](https://www.npmjs.com/package/dsh-codearts-dock)
[![GitHub stars](https://img.shields.io/github/stars/Jensen0925/dsh-codearts-dock?style=flat&logo=github)](https://github.com/Jensen0925/dsh-codearts-dock/stargazers)
[![CI](https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml/badge.svg)](https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**简体中文** · [English](README.en.md)

[安装与更新](#安装与更新) · [快速开始](#快速开始) · [功能介绍](#功能介绍) · [常见问题](#常见问题) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/Jensen0925/dsh-codearts-dock/issues)

</div>

> 使用需自备有效账号与服务权限；模型调用可能消耗积分或产生费用，本插件不绕过计费。详见[免责声明](DISCLAIMER.md)。

`dsh-codearts-dock` 无需单独部署代理，支持流式回复、可见思考与工具调用，以及模型支持的图片输入。选好模型，即可在 Harness 中继续熟悉的工作流。详细操作见[使用指南](docs/USAGE.md)。

- **对话少打断**：输入框旁查看各账号积分、切换当前账号，不必往返设置页。
- **选模型有依据**：按能力筛选，查看积分倍率与优惠标签，支持单个或批量测试模型。
- **多个账号，一处打理**：集中导入、检查状态、查看到期积分提醒，让账号维护更省事。

具体能力以所选模型支持为准。

### 可选接入果办 OfficeAce

> 从 `2.0.0` 起，码道驿站更名为「码果驿站 / Maguo Dock」，并加入果办支持。原有用户直接更新 `dsh-codearts-dock` 即可，已有的码道账号和配置会保留。

打开「设置 → 码果驿站 → 果办 OfficeAce → 账号」，点击「打开浏览器授权」，用华为云账号登录。**无需另装插件或填写 API Key。** 首次连接成功后，点击「管理模型」核对可用模型。也可从「设置 → 模型」的果办卡片点击「管理模型」进入。

果办和码道共用四个分栏。切换渠道时会停留在当前分栏，两边的模型草稿和活动记录各自独立。

- **账号**　已有连接时，点击「添加账号」展开登录选项。可切换账号，也可给内置账号和自备网关账号改名。选用果办模型后，点击输入框旁的账号名可查看当前内置账号的积分、刷新余额或切换账号。手动签到后余额会自动刷新。
- **模型**　重读目录后可查看变化摘要，新增模型默认不勾选。仅在上游明确提供时显示积分倍率。可按目录支持的能力调整图片输入、推理和上下文长度。关联已有 Harness 提供方时，模型参数只读。点击「保存模型配置」后可在对话的「果办 OfficeAce」分组选择模型，点击「放弃修改」可恢复原配置。**单项和批量模型测试都会发送真实请求，可能消耗积分或产生费用。**
- **活动记录和诊断**　从果办的异常记录点击「查看诊断」，可检查当前账号、手动刷新内置账号积分、重新同步模型目录或复制脱敏报告。

果办与码道分别授权，积分以各自服务为准。此接入为非官方测试功能，上游接口变更可能影响使用。已有的 Harness `officeace` 连接和自备网关仍可使用。**华为云临时凭证、续期材料和自备网关密钥在本机明文保存。** 详见[果办接入步骤](docs/USAGE.md#接入果办-officeace)和[安全说明](SECURITY.md#果办-officeace)。

果办目录中的 `active` 不代表实时可调用。内置账号首次授权、重新授权和重读目录时，会先逐个测试兼容模型，只有本轮测试成功的模型才进入列表，失败项会剔除。**目录验证会发送简短真实请求，可能消耗积分或产生费用**。已验证的目录按账号缓存在本机，普通状态查询不会重复测试。

<p align="center">
  <img src="docs/assets/market-overview.png" width="960" alt="Maguo Dock · 码果驿站功能概览：在 DeepSeek Harness 中管理码道与果办 OfficeAce 的账号、积分与模型" />
</p>
<p align="center">
  <img src="docs/assets/dsh-codearts-dock-model-picker.png" width="640" alt="Harness 对话中的码道模型选择器、优惠标签与积分入口" /><br>
  <sub>旧版模型选择器示例，分组名称和可用模型以安装版本及账号为准。</sub>
</p>

## 安装与更新

准备好支持第三方组合包（bundle）的 **DeepSeek Harness**，以及已开通所选服务、具备调用权限的账号。运行环境要求见[兼容范围](docs/compatibility.md)。

### 在 Harness 中安装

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

## 快速开始

以下步骤适用于码道。只使用果办时，请直接按[果办接入步骤](docs/USAGE.md#接入果办-officeace)操作。

### 1. 添加账号

打开 **设置 → 码果驿站 → 账号**。首次使用时默认选中 **浏览器授权**，点击 **打开浏览器授权**，在华为云官方页面登录。已有账号时先点击 **添加账号**。插件会验证连接并添加账号，同一账号再次授权会更新原有凭证。

授权会沿用浏览器中已登录的华为云账号。更换账号时，先取消正在进行的授权，展开 **添加其他账号 → 打开华为云登录页**。在华为云页面手动退出并登录目标账号，再返回插件点击 **打开浏览器授权**。

也可选择 **AK / SK**，填入 Access Key ID（AK）和 Secret Access Key（SK），再点击 **添加**。

也可点击 **导入**，选择华为云 `credentials.csv`、每行 `AK,SK` 的文本文件或本插件导出的账号 JSON，预览并确认名单后导入。

AK/SK 的获取方法见华为云的[访问密钥获取说明](https://support.huaweicloud.com/iam_faq/iam_01_0618.html)。使用长期 AK/SK 时，插件会自动换取并按需更新 STS 临时凭证，无需手动填写临时令牌。

### 2. 选择模型，开始对话

连接后等在线目录同步完成，查看聊天可选模型数。返回对话，在模型选择器的 **码果驿站 Maguo Dock** 分组中选择模型。

若没有可选模型，点击 **管理模型**，至少勾选一个上下文达到 128K 的模型并 **保存模型配置**。点击 **测试模型** 可检查模型是否可用。测试会发送真实请求，可能消耗积分。

## 功能介绍

以下为码道功能。果办内置账号可手动切换和签到，码道的自动切换、定时签到与批量领取不会操作果办账号。

### 积分看得见，账号切得快

- **额度提醒**　账号页汇总即将到期的积分。低余额提醒默认关闭，可在本机设置阈值，填 0 关闭。提醒不会触发账号切换。
- **对话中切换**　点击输入框旁的积分胶囊，查看各账号余额和更新时间。「新请求首选」由所有对话共享，「全局最近请求」显示最近一次请求尝试使用的账号。手动切换只影响新请求，可在结果旁撤销。
- **批量检查**　检查全部已添加账号，识别凭证失效、权限不足、余额不足、限流及网络异常。

![聊天积分：输入框旁查看各账号余额、到期积分提醒，并快捷切换账号](docs/assets/market-credits.png)

手动选择在重启后保留。自动切换默认关闭。开启后，勾选至少两个账号可提供备用，也可对池外账号使用「加入并切换」。仅当账号额度不足或账号级限流，且尚未开始回复时，插件才会尝试改用备用账号。已有部分回复时不会重发。环境变量凭证优先。

![账号管理：账号池自动切换、入池选择、积分与签到状态](docs/assets/market-accounts.png)

### 选对模型，再调成顺手的配置

- **筛选模型**　按名称或 ID 搜索，结合已启用、图片或推理能力筛选，按倍率或名称排序。
- **模型配置**　在每个模型下直接设置图片输入、是否允许关闭思考、默认推理强度和上下文长度，查看保存后的可选模型数。草稿按账号与网关区分，只在本次打开设置页期间保留。点击「保存模型配置」后生效。
- **在 Harness 中管理**　支持原生模型卡片的版本可从「设置 → 模型 → 码果驿站 → 管理模型」进入。保存时，Harness 将码道模型选择和参数按账号与网关写入当前配置档的 `cordis.patch.yml`，无需重启。完整目录仍由网关动态提供。详见[配置与迁移](docs/USAGE.md#本机配置与旧版迁移)。
- **批量测试**　核对测试账号、范围和请求数后再开始。可测试筛选结果内或整个列表中已启用的兼容模型，查看耗时与原因，单独重试失败项。上游隐藏的模型不会参与批量测试。
- **测试模型**　点击即发送一次简短文本请求。成功时显示「可用」和耗时，失败时显示原因。测试可能消耗积分。

上下文长度受模型目录上限约束，并从 128K 起提供选项，以兼容宿主默认压缩预算；旧的 32K/64K 配置会恢复模型默认值，其他能力设置保留。能力开关以模型实际支持为前提。刷新失败时会继续使用上次成功的缓存目录；首次启动没有缓存时才使用内置目录。成功刷新后会显示新增、移除和能力变化。目录、倍率与状态可能存在延迟，实际可用性与计费以上游为准。

![模型配置：搜索筛选、能力开关、推理强度、上下文长度与模型测试](docs/assets/market-models.png)

### 签到少操心，问题好定位

| 功能 | 使用方式 |
| --- | --- |
| 每天自动签到 | 默认关闭。开启后，插件运行期间每天从北京时间（UTC+8）09:00 起为全部已添加账号尝试签到，9 点后启动会补签。临时失败后依次等待 1 分钟、5 分钟。每个账号每项活动每天最多尝试 3 次，手动和自动领取共用次数。 |
| 手动一键签到 | 为全部账号尝试领取符合条件的福利，按账号汇总全部完成、部分完成、失败和跳过。查看本轮领取积分，冷却后可单独重试。资格与结果以上游为准。 |
| 本机活动记录 | 保留最近 200 条事件，支持筛选和清空，重启后保留。可从异常记录查看诊断，签到失败时可按账号重试。 |
| 连接诊断 | 分开查看当前连接、所选异常和最近一次模型调用异常。可刷新积分、切换账号或撤销、重新授权、同步目录和复制脱敏诊断信息。 |

签到规则、凭证优先级、配置草稿等详细行为见[使用指南](docs/USAGE.md)。总览、账号管理、模型配置与聊天积分展示图使用当前源码中的实际界面组件和演示数据，不包含真实账号凭证；积分图中的输入框为开发示意。图中模型、余额、倍率与测试结果仅供展示，实际可用性、计费及活动以安装版本和上游数据为准。

## 常见问题

<details>
<summary>安装后看不到码道设置页？</summary>

确认插件已启用，并查看 Harness 的加载错误；按宿主提示完成重启。Git 安装还需确认构建脚本已获准执行。

</details>

<details>
<summary>切换账号后，为什么请求仍使用原来的身份？</summary>

凭证按「环境变量 → 本机账号池 → 本机、本人已登录的码道客户端」依次解析。启动 Harness 时设置的 `CODEARTS_DOCK_AK`、`CODEARTS_DOCK_SK` 优先于账号页的选择；需要使用账号池时，请移除对应环境变量后重新启动 Harness。详见[账号与凭证](docs/USAGE.md#账号与凭证)。

</details>

<details>
<summary>积分、模型目录加载失败，或回复中途断开？</summary>

打开「诊断」并点击「刷新状态」，按提示刷新积分、重新授权或重新同步目录。刷新状态不会发送模型测试消息。缓存或内置目录不代表模型的实时状态。

回复中断时，若已收到部分输出，插件不会自动重发。请先核对回复和工具执行结果，再决定是否继续。排查方法见[回复中断与诊断](docs/USAGE.md#回复中断与诊断)。

</details>

<details>
<summary>从旧版 dsh-connect-codearts 升级，需要重新配置吗？</summary>

账号、偏好和签到记录会一次性复制到 Dock 的独立目录，旧文件保留不动；已有 Dock 数据优先。首次导入的自动签到和自动切换默认关闭，请按需开启。

Dock 使用独立的 `codearts-dock` 标识，可与使用 `codearts` 的插件同时安装、切换使用。旧对话或默认模型仍选中 `codearts` 时，可点击输入框旁的「切换至码果驿站」，保留可用的模型与推理强度；也可从模型选择器中选择「码果驿站 Maguo Dock」。

账号、凭据、签到记录和调度由各插件分别维护；日常同一账号仍推荐主用一个插件。旧的 `CODEARTS_*` 环境变量请改为 `CODEARTS_DOCK_*`，避免影响其他插件。

当前版本已移除模型预设、配置备份及加密备份恢复入口；账号迁移可使用账号页的导入、导出。详见[本机配置与旧版迁移](docs/USAGE.md#本机配置与旧版迁移)。

</details>

## 数据与凭证

账号凭证在本机以明文保存。迁移码道账号时，点击码道账号页的「导出」，核对全部账号名单并确认。**导出文件包含明文密钥或登录凭证**，请妥善保管。果办账号请在新设备上单独授权。模型请求与必要的认证信息会发送到配置的网关和认证服务，请使用可信网关。存储位置、网络边界和诊断信息处理方式见[安全说明](SECURITY.md)。

活动记录不保存密钥或对话内容。提交 [Issue](https://github.com/Jensen0925/dsh-codearts-dock/issues) 时，请提供 Harness 版本、插件版本、复现步骤及脱敏诊断，并检查截图和日志；安全问题请通过[私密报告渠道](SECURITY.md#报告安全问题)反馈。

## 开发与贡献

使用满足 [Node.js 要求](docs/compatibility.md)的运行环境及 pnpm 10，在仓库目录运行：

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
```

`pnpm test` 在三个时区运行离线测试。日常开发可用 `pnpm run test:quick` 只跑当前时区。安装[可选浏览器测试环境](docs/ARCHITECTURE.md#离线浏览器复核)后，可用 `pnpm run test:browser` 在无头 Chrome 中验证导入和多窗口编辑。

运行 `pnpm run bench:models` 可比较一万个合成模型的完整目录与摘要大小，以及内存中生成视图和处理条件请求的耗时。结果不含配置文件读取、网络或渲染。`pnpm run bench:protocol` 测量合成数据的协议处理耗时。在包含基线提交 `0d3acfb` 的仓库中，`pnpm run test:compare` 可对比新旧版本的离线回归测试结果。

宿主模块源码位于 `src/`，构建输出到 `dist/`。浏览器端入口由 `src/client.ts` 生成 `client.js`；修改客户端时，请同时提交源码与生成文件。真实网关测试 `pnpm run test:live` 可能消耗账号额度。宿主集成测试会在 macOS 自动探测已安装的 Harness；其他平台请将 `DSH_INSTALL_DIR` 设为安装目录。

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/USAGE.md) | 账号凭证、模型配置、签到、活动记录与旧版迁移。 |
| [架构说明](docs/ARCHITECTURE.md) | 模块边界、状态不变量与错误解析约定。 |
| [兼容范围](docs/compatibility.md) | 运行环境、宿主依赖与验证方式。 |
| [提交约定](docs/COMMITS.md) | 提交信息、生成文件和版本号规则。 |
| [发布说明](docs/PUBLISHING.md) | 插件索引、发行检查与 npm 发布流程。 |
| [更新日志](CHANGELOG.md) | 各版本的重要变化。 |

欢迎通过 [Issues](https://github.com/Jensen0925/dsh-codearts-dock/issues) 反馈问题、提出建议，或提交 Pull Request。

## 许可证

[MIT](LICENSE) · [第三方声明与许可](THIRD_PARTY_NOTICES.md) · [免责声明](DISCLAIMER.md) · [安全说明](SECURITY.md)

Huawei、CodeArts、码道、DeepSeek 及 DeepSeek Harness 等名称和商标归各自权利人所有，仅用于说明兼容对象。
