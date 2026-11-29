<p align="center">
  <img src="icons/dsh-codearts-dock-256.png" width="96" alt="CodeArts Dock · 码道驿站" />
</p>

# CodeArts Dock · 码道驿站

**在 DeepSeek Harness 中使用华为云码道模型，管理账号、积分与模型配置。**

> 第三方非官方插件，与华为及 DeepSeek / DeepSeek Harness 运营方**无任何关联**。需要你自己的有效账号与服务权限；模型调用可能消耗积分或产生费用，本插件不绕过计费。详见[免责声明](DISCLAIMER.md)与[安全说明](SECURITY.md)。

[![npm version](https://img.shields.io/npm/v/dsh-codearts-dock?logo=npm)](https://www.npmjs.com/package/dsh-codearts-dock) [![npm downloads](https://img.shields.io/npm/dm/dsh-codearts-dock)](https://www.npmjs.com/package/dsh-codearts-dock) [![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[安装](#安装与更新) · [快速开始](#快速开始) · [功能介绍](#功能介绍) · [使用指南](docs/USAGE.md) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/Jensen0925/dsh-codearts-dock/issues)

`dsh-codearts-dock` 直接接入 Harness 的模型选择器，无需额外启动本地代理服务：

- **模型接入**：流式回复、推理输出、工具调用，以及模型支持的图片输入。
- **账号与积分**：管理多个账号，在设置页或输入框旁查看余额、检查状态、手动切换账号。
- **模型配置**：搜索和筛选模型，查看倍率、优惠与繁忙状态，调整能力、推理强度和上下文长度。
- **签到与记录**：可选的每天自动签到、手动福利领取，以及本机操作历史。

## 安装与更新

需要已安装、支持第三方组合包（bundle）的 DeepSeek Harness，以及可访问码道服务的账号。[兼容范围与验证方式](docs/compatibility.md)。

### 在 Harness 中安装

打开插件管理页的安装入口，输入 npm 包名：

```text
dsh-codearts-dock
```

也可以输入 Git 仓库地址，安装仓库中的代码：

```text
https://github.com/Jensen0925/dsh-codearts-dock.git
```

npm 包已包含编译文件；Git 安装会在本机编译。如果 Harness 提示需要允许本插件的构建脚本，请在对应 profile 中允许后重试。按宿主提示完成启用或重启。

支持自定义插件索引的版本，也可从「插件 → 发现」安装，索引地址见[发布说明](docs/PUBLISHING.md)。

### 使用 `dsh` CLI

已配置 Harness CLI 的环境，可在 Web profile 中安装或更新：

```sh
# 安装
dsh plugin --profile web add dsh-codearts-dock

# 更新到最新发布版
dsh plugin --profile web update dsh-codearts-dock@latest
```

请通过 Harness 的插件管理或 CLI 安装；在任意目录单独运行 `npm install` 只会安装文件，不会启用插件。

## 快速开始

1. 打开 **设置 → 码道 → 账号**，添加 Access Key ID（AK）和 Secret Access Key（SK），或导入凭证文件。
2. 进入 **模型** 分栏，启用需要的模型，调整配置后点击 **保存模型配置**。
3. 返回对话，在模型选择器中选择 **码道 CodeArts** 下的模型，即可开始使用。

使用长期 AK/SK 时，无需手动填写 STS 临时令牌。插件会交换临时凭证，并在需要时重新换取。

| 入口 | 可以做什么 |
| --- | --- |
| **账号** | 添加、导入、导出和修改账号名称，查看积分、健康与签到状态，切换当前账号。 |
| **模型** | 搜索、筛选和启用模型，调整图片、思考、推理强度与上下文长度，逐个测试。 |
| **活动记录** | 查看账号、配置、签到和模型调用异常，按类型与结果筛选。 |
| **诊断** | 检查连接状态，复制经过字段筛选的诊断信息。 |
| **输入框积分胶囊** | 在对话中查看余额和账号列表，手动切换账号。 |

## 功能介绍

截图用于展示操作位置，界面布局、模型列表、倍率及余额以当前版本和上游数据为准。

### 账号与积分

![账号池：积分、健康状态、签到与手动切换](docs/assets/dsh-codearts-dock-account-pool.png)

- **集中管理**：支持手动添加、华为云 `credentials.csv`、每行 `AK,SK` 文本及本插件导出的 JSON；导入前先预览名单。
- **修改名称**：点击「修改名称」打开弹窗，支持保存、取消和 Esc 关闭；保存失败保留输入并显示原因。
- **手动切换**：账号行与输入框积分面板均可切换，选择在重启后保留；已经发出的请求不会自动重发。
- **健康检查**：显示凭证、权限、余额不足、限流或网络异常及检查时间。积分刷新失败时保留并标注上次结果，没有成功记录时不估算余额。

「每天自动签到」默认关闭。开启后，插件仅在运行期间为全部已添加账号尝试领取每日签到；「一键签到」还可手动领取其他合资格福利。领取结果与资格以上游为准，[签到细则](docs/USAGE.md#签到与福利领取)中说明了每日尝试与跳过规则。

### 模型配置

![模型配置：搜索、能力开关、上下文长度与测试](docs/assets/dsh-codearts-dock-model-settings.png)

- **找到需要的模型**：按名称或 ID 搜索，筛选已启用、图片或推理模型，按积分倍率排序。
- **调整后再保存**：启用状态、图片与思考开关、默认推理强度和上下文长度都先保留为草稿，点击「保存模型配置」后生效。
- **查看上游状态**：优惠按上游活动时段显示；繁忙状态缺失、无法识别或探测失败时隐藏，不影响模型目录与调用。
- **先测试再使用**：每个模型的「测试模型」使用当前草稿发送简短请求，显示结果和耗时，可能消耗少量积分。

上下文档位不超过模型目录上限；手动开启能力开关不会为上游模型增加能力。输出上限规则与草稿行为见[模型配置说明](docs/USAGE.md#模型目录与配置)。

### 对话中的模型与余额

![对话中的码道模型选择器与积分胶囊](docs/assets/dsh-codearts-dock-model-picker.png)

在模型选择器中查看码道模型与上游标签；点击输入框旁的积分胶囊，查看账号余额、更新时间并切换账号。模型目录默认每五分钟刷新，保存模型选择后会通知 Harness 更新列表。

Token 用量与上下文组成可搭配 [dsh-context](https://github.com/bowenliang123/dsh-context) 查看。本插件把上游 Token 用量交给宿主，不另建本机用量账本。

### 活动记录与诊断

活动记录保留最近 200 条本机事件，支持筛选、刷新和清空，重启后保留。记录只包含固定操作、时间、结果、数量及错误分类，不保存密钥、对话或原始错误文本。

遇到问题时可先查看诊断页。反馈请附 Harness 版本、插件版本、复现步骤和脱敏诊断；安全问题按[安全说明](SECURITY.md#报告安全问题)私密报告。

## 使用前须知

- **账号由你提供**：凭证按环境变量 → 本机账号池 → 本机、本人已登录码道客户端的顺序解析。环境变量优先于手动选择的账号，详见[账号与凭证](docs/USAGE.md#账号与凭证)。
- **妥善保管密钥**：本机凭证文件和普通账号导出包含明文密钥，不要放进公开仓库、Issue 或聊天。
- **请求会发送到服务端**：模型请求及必要的认证材料会发送到配置的网关和认证服务；配置自定义网关前，请确认该地址可信。
- **余额和标签不是账单**：积分、倍率、优惠和繁忙状态都可能延迟，实际费用、模型能力与可用性以上游为准。

配置目录、旧版迁移和数据处理边界见[使用指南](docs/USAGE.md#本机配置与旧版迁移)与[安全说明](SECURITY.md)。

## 常见问题

<details>
<summary>安装后看不到设置页？</summary>

确认插件已启用，查看 Harness 的加载错误；按宿主提示完成重启。Git 安装还需确认构建脚本已获准执行。不要同时启用新旧两个包来注册同一个 `codearts` provider。

</details>

<details>
<summary>模型目录或积分加载失败？</summary>

在账号页检查全部账号，在模型页重读目录，并查看诊断信息。优先检查网络、凭证、服务开通情况和权限。目录来自缓存或内置数据时，不能据此判断模型已经下架。

</details>

<details>
<summary>请求失败会自动换账号吗？上游繁忙断开会有提示吗？</summary>

插件不会自动切换账号；部分错误交由宿主的重试机制处理。上游返回错误时会保留其信息；未收到完成信号就断开，会提示流意外结束或读取失败。只有上游明确返回繁忙原因，才能据此判断是服务拥堵。

</details>

## 开发与贡献

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
```

宿主源码位于 `src/`，构建输出到 `dist/`。浏览器端源码为 `src/client.ts`，通过 `pnpm run build:client` 生成 `client.js`；提交时同时包含源码与生成文件。`pnpm test` 和 `pnpm run build` 也会生成客户端入口。

真实网关测试 `pnpm run test:live` 可能消耗账号额度；宿主集成测试需配置 `DSH_INSTALL_DIR`。完整验证与发行流程见下表。

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/USAGE.md) | 凭证优先级、模型配置、签到细则、活动记录与旧版迁移。 |
| [兼容范围](docs/compatibility.md) | Node.js、Harness 依赖范围与验证方式。 |
| [提交约定](docs/COMMITS.md) | 提交信息、生成文件和版本号规则。 |
| [发布说明](docs/PUBLISHING.md) | 插件索引、发行检查与 npm 发布流程。 |
| [更新日志](CHANGELOG.md) | 各版本的重要变化。 |

欢迎在 [GitHub](https://github.com/Jensen0925/dsh-codearts-dock) 点个 Star，也欢迎通过 [Issues](https://github.com/Jensen0925/dsh-codearts-dock/issues) 或 Pull Request 反馈和改进。

## 许可证

[MIT](LICENSE) · [第三方声明与许可](THIRD_PARTY_NOTICES.md) · [免责声明](DISCLAIMER.md) · [安全说明](SECURITY.md)

Huawei、CodeArts、码道、DeepSeek 及 DeepSeek Harness 等名称和商标归各自权利人所有，仅用于说明兼容对象。
