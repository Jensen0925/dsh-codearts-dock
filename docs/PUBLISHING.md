# 发布与插件索引

包名：`dsh-codearts-dock`。仓库：[Jensen0925/dsh-codearts-dock](https://github.com/Jensen0925/dsh-codearts-dock)。

## 给使用者

### GitHub

在 Harness 插件管理页使用 Git 仓库地址安装：

```text
https://github.com/Jensen0925/dsh-codearts-dock.git
```

Git 安装会在准备阶段编译宿主模块与浏览器入口。如果 Harness 提示需要允许本插件的构建脚本，请在对应 profile 中允许后重试。npm 发布包已包含编译文件。

### npm

在 Harness 插件管理页的安装入口输入包名：

```text
dsh-codearts-dock
```

已发布版本与时间以 [npm 页面](https://www.npmjs.com/package/dsh-codearts-dock) 的实际记录为准。请通过 Harness 的插件管理安装；在任意目录单独运行 `npm install` 只会安装文件，不会启用插件。

### 自定义插件索引

支持格式 1 自定义索引的 Harness 版本，可启用「自定义插件索引」，在「插件 → 发现」的索引源中添加：

```text
https://raw.githubusercontent.com/Jensen0925/dsh-codearts-dock/main/market-index.json
```

索引条目使用 npm 来源，安装目标就是 `dsh-codearts-dock@<版本>`，与上面直接输包名安装的是同一份发布包；条目记录的发布时间来自 registry，不是本地生成索引的那一天。索引由本项目维护，发布不等于被官方或其他社区市场收录，不代表官方审核、安全认证或推荐。

### 社区市场

社区目录 [awesome-deepseek-harness-plugins](https://github.com/imsai-sh/awesome-deepseek-harness-plugins) / [DSH 1024 Store](https://deepseek1024.com/) 有独立的收录流程。可按其 [贡献说明](https://github.com/imsai-sh/awesome-deepseek-harness-plugins/blob/main/CONTRIBUTING.md) 提交 `catalog/plugins/*.json` 条目，并给仓库添加 `dsh-plugin` topic。提交、审核合并和网站同步是不同阶段，以对应 PR 及市场页面为准。

## 给维护者

发布由 GitHub Actions 完成，本地不需要、也不应该保存 npm 发布令牌。

### 一次性的首次配置

`dsh-codearts-dock` 已在 registry 上，先把发布权交给仓库工作流（需要本人在终端交互完成，含 2FA）：

```bash
npm login --registry=https://registry.npmjs.org/
npm trust github dsh-codearts-dock --file release.yml --allow-publish --registry=https://registry.npmjs.org/
npm trust list dsh-codearts-dock --registry=https://registry.npmjs.org/   # 确认已绑定，permissions 应为 publish
```

三个参数容易写错，都会直接失败：

- `--file` 只写**文件名**（`release.yml`），不能写 `.github/workflows/release.yml` 这样的路径，
  否则报 `GitHub Actions workflow must be just a file not a path`；
- `--allow-publish` 必填，否则报 `At least one permission flag is required`。
  漏掉权限标志时**绑定不会建立**，之后 CI 发布会以匿名身份被拒（`404 Not Found - PUT`）。
- `--registry=https://registry.npmjs.org/` 必须显式写。国内常用内网镜像
  （如 `registry=http://10.x.x.x/.../npm-group/`），`npm config` 的默认值会直接接管，
  于是 `npm trust` 把这些请求**发给镜像**——镜像不支持 trusted publishing，回
  `400 Bad Request - POST http://10.x.x.x/.../trust`。注意 `npm login` 带了 `--registry`
  并不会改变后续命令的默认值：登录状态是对的，但 `npm trust` 仍会走镜像。

先加 `--dry-run` 可以只校验、不落盘。**看输出末尾的链接判断打到了哪个 registry**：
正确时显示 `https://www.npmjs.com/package/dsh-codearts-dock`，
打到镜像时会出现 `may not support trusted publishing` 警告：

```bash
npm trust github dsh-codearts-dock --file release.yml --allow-publish --dry-run --registry=https://registry.npmjs.org/
```

绑定之后，`.github/workflows/release.yml` 用 OIDC 短时令牌发布，并附带 provenance 签名。这是 npm 正在推进的方向：绕过 2FA 的长期令牌将在 2027 年 1 月起不再能直接发布。绑定完成后可以删掉 `~/.npmrc` 里的 `//registry.npmjs.org/:_authToken=`。

### 版本号与 npm 发布

普通提交不修改版本号，也不会发布 npm。版本号只在准备发行时升级；发布提交使用 `chore: release vX.Y.Z`，并把 `package.json` 更新到同一个版本。推送匹配的 `vX.Y.Z` 标签后，`.github/workflows/release.yml` 才会运行发布任务；推送 `main` 只运行 CI。手动运行 Release workflow 默认是 dry run。

版本规则见 [提交与版本规则](COMMITS.md)。这套流程与参考项目一致：发布动作由维护者明确发起，普通开发提交不会变成 npm 版本。

### 每次发布

以下命令中的 `X.Y.Z` 均须替换为本次发布的新版本号。

1. 将 `CHANGELOG.md` 的 `[Unreleased]` 内容整理到新版本条目，再运行 `pnpm run release:prepare X.Y.Z` 更新 `package.json`。版本号必须高于当前版本。
2. 检查 `pnpm run typecheck`、`pnpm test`、`pnpm run check:release`、`pnpm run check:package` 和 `pnpm pack` 的输出，确认包内不含账号、令牌、本机笔记、导出或备份。`check:package` 还会把实际归档安装到独立临时目录，仅使用离线缓存中的生产依赖，在隔离配置与禁用网络条件下验证入口和宿主注册契约；先完成正常的依赖安装以准备缓存。也可用 `node --import tsx/esm scripts/verify-package.ts <归档.tgz>` 验证指定归档。发布工作流会发布同一份已验证归档。`pnpm test` 和 `pnpm run build` 会从 `src/client.ts` 重新生成 `client.js`，确认生成文件一并提交；CI 会阻止生成文件漂移。界面改动后同步更新 `docs/assets/` 中的截图和根目录 `screenshots.json` 的相对路径清单，确认截图文件均已提交并进入发布包；隐私扫描只检查文本，截图的脱敏和可读性需人工核对。
3. 提交并推 tag：

   ```bash
   git add package.json CHANGELOG.md && git commit -m "chore: release vX.Y.Z"
   git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin main --follow-tags
   ```

   tag 触发 `.github/workflows/release.yml`：它先校验 tag 与 `package.json` 版本一致、离线测试全绿、该版本尚未存在，然后发布。
   **确认它真的成功了再往下走**（`gh run list --workflow=release.yml --limit 1`）。
   tag 一旦推出就不会因为发布失败而回滚，重跑同一个 run 即可；
   若 tag 指向的提交本身有问题，就修好、升版本、再打新 tag——已存在的版本号不能复用。
4. 发布完成后重钉索引，让「发现」页指向刚发布的版本及真实发布时间：

   ```bash
   pnpm run release:repin
   git add market-index.json && git commit -m "chore: repin index for vX.Y.Z" && git push
   ```

   这步在版本尚未出现在 registry 时会拒绝并列出已发布版本——那说明第 3 步没成功，不是索引脚本的问题。索引重钉提交沿用已发布版本号，不会再次触发 npm 发布。

5. 核实 npm 上的具体版本和索引里的安装目标，并按需提交社区目录收录申请。

重绘市场展示图可运行 `node --import tsx/esm scripts/capture-market.ts`。该脚本需要可选开发工具 `@playwright/test`、`esbuild`、`react` 和 `react-dom`，以及本机 Chrome；可用 `DCA_MARKET_RUNTIME` 指向已安装这些工具的项目目录，或用 `CHROME_PATH` 指定浏览器。它仅启动本机内存演示服务，使用当前 `client.js` 组件生成四张 1600 × 1000 展示图，不读取真实凭证或调用模型。修改客户端后请先运行 `pnpm run build:client`；生成后仍需人工检查画面与脱敏。

`main` 分支的每次推送都会跑 `.github/workflows/ci.yml`（冻结依赖安装、类型检查、离线测试、入口与隐私检查、发布元数据和打包清单），它不发布任何东西。

1.1.0 及更早版本的包名是 `dsh-connect-codearts`，配置目录与内部标识也是这个名字。从 1.2.0 起统一为 `dsh-codearts-dock`。当前实现进一步使用独立模型 provider `codearts-dock`，配置目录、loader 行 id、HTTP 路由与客户端槽位均归属 Dock，可与使用 `codearts` 的插件并存切换。旧账号、偏好和签到记录只复制一次，旧模型选择通过输入框旁的显式操作迁移；凭证环境变量使用 `CODEARTS_DOCK_*`。账号、凭据、签到和调度各自维护，日常同一账号推荐主用一个插件。发布前按[兼容性说明](compatibility.md)运行双插件联测。
