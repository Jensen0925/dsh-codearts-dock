<p align="center">
  <img src="icons/dsh-codearts-dock-256.png" width="96" alt="CodeArts Dock · 码道驿站" />
</p>

<h1 align="center">CodeArts Dock · 码道驿站</h1>

<p align="center"><strong>Bring Huawei Cloud CodeArts models into DeepSeek Harness.</strong><br />Browser sign-in, no extra proxy. Accounts, models, and credits in one place.</p>

> An unofficial third-party plugin with no affiliation with Huawei, DeepSeek, or the operators of DeepSeek Harness. You must provide your own valid account and service permissions. Model calls may consume credits or incur charges; this plugin does not bypass billing. See the [disclaimer](DISCLAIMER.md) (Chinese).

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-codearts-dock"><img src="https://img.shields.io/npm/v/dsh-codearts-dock?logo=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/dsh-codearts-dock"><img src="https://img.shields.io/npm/dm/dsh-codearts-dock?logo=npm" alt="npm monthly downloads" /></a>
  <a href="https://github.com/Jensen0925/dsh-codearts-dock/stargazers"><img src="https://img.shields.io/github/stars/Jensen0925/dsh-codearts-dock?logo=github&amp;label=Stars&amp;style=social" alt="GitHub stars" /></a>
  <a href="https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml"><img src="https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center"><a href="README.md">简体中文</a> · <strong>English</strong></p>

[Quick start](#quick-start) · [Features](#features) · [FAQ](#faq) · [User guide (中文)](docs/USAGE.md) · [Changelog (中文)](CHANGELOG.md) · [Report an issue](https://github.com/Jensen0925/dsh-codearts-dock/issues)

`dsh-codearts-dock` supports streaming replies, visible reasoning, tool calls, and image input on models that support it. Choose a model and continue your familiar workflow in Harness.

- **Stay in your conversation**: Check each account's credits and switch accounts beside the composer, without a trip to settings.
- **Choose with more confidence**: Filter by capability, compare credit multipliers and promotion labels, and test models individually or in a batch.
- **Keep accounts together**: Import accounts, check their status, and spot expiring credits in one place.

Available capabilities depend on the selected model.

<p align="center">
  <img src="docs/assets/market-overview.png" width="960" alt="CodeArts Dock overview: manage CodeArts accounts, credits, and models in DeepSeek Harness" />
</p>

<p align="center">
  <img src="docs/assets/dsh-codearts-dock-model-picker.png" width="640" alt="CodeArts model picker, promotion labels, and credit indicator in a Harness conversation" />
</p>

## Quick start

You need **DeepSeek Harness** with support for third-party bundles, plus an account with the relevant CodeArts service enabled and permission to make model calls. See [compatibility](docs/compatibility.md) (Chinese) for runtime requirements.

### 1. Install the plugin

Open the installation entry in the Harness plugin manager, enter the npm package name, and complete the installation:

```text
dsh-codearts-dock
```

The npm release includes compiled files. Enable the plugin or restart Harness when prompted.

<details>
<summary>Install or update with the dsh CLI</summary>

If the Harness CLI is configured, run these commands for the Web profile:

```sh
# Install
dsh plugin --profile web add dsh-codearts-dock

# Update
dsh plugin --profile web update dsh-codearts-dock@latest
```

</details>

<details>
<summary>Install from Git or a custom plugin index</summary>

Enter the repository URL in the Harness plugin installation entry:

```text
https://github.com/Jensen0925/dsh-codearts-dock.git
```

Git installations compile the plugin locally. If Harness asks you to allow build scripts, allow them in the corresponding profile and retry.

Harness versions that support custom plugin indexes can also install it through **Plugins → Discover**. See [publishing and plugin indexes](docs/PUBLISHING.md#自定义插件索引) (Chinese) for the index URL and instructions.

</details>

Install through Harness; running `npm install` in an arbitrary directory will not enable the plugin.

### 2. Add an account

Open **Settings → CodeArts → Accounts**, then choose **Add an account → Browser authorization → Authorize in browser** and sign in on the official Huawei Cloud page. The plugin verifies the connection before adding the account. Authorizing the same account again updates its existing credentials.

Authorization uses the Huawei Cloud account already signed in to your browser. To add another account, click **Open Huawei Cloud sign-in page**, manually sign out on the Huawei Cloud website and sign in to another account, then return to the plugin and click **Authorize in browser**. If authorization has already started, click **Cancel authorization** in the plugin before switching accounts in your browser and starting authorization again.

Alternatively, choose **AK / SK**, enter your Access Key ID (AK) and Secret Access Key (SK), then click **Add**.

Alternatively, click **Import** and select a Huawei Cloud `credentials.csv`, a text file with one `AK,SK` pair per line, or an account JSON file exported by this plugin. Review and confirm the account list before importing.

For instructions on obtaining AK/SK, see Huawei Cloud's [access key guide](https://support.huaweicloud.com/iam_faq/iam_01_0618.html) (Chinese). With long-term AK/SK credentials, the plugin automatically obtains STS temporary credentials and renews them as needed. You do not need to enter a temporary token manually.

### 3. Choose a model and start chatting

Return to your conversation and choose a model from the **码道 CodeArts** group in the model picker.

To shorten the model list or adjust parameters, open **Settings → CodeArts → Models**, change the enabled models, capability switches, or context lengths, then click **Save model settings**. You can also use **Test model** first to check a configuration. Tests send real requests and may consume a small amount of credit.

## Features

### See your credits and switch accounts while chatting

- **Manage accounts in one place**: Add, rename, import, and export accounts. View balances, expiring credits, and health status in the same list.
- **View balances while chatting**: Click the credit indicator beside the composer to see each account's balance and update time, or manually switch the active account.
- **Check accounts together**: Check all added accounts for invalid credentials or insufficient permissions, insufficient credits, rate limits, and network errors.

![Conversation credits: account balances, expiring credits, and quick account switching beside the composer](docs/assets/market-credits.png)

Your account selection is retained after a restart. Automatic rotation is off by default; when you enable the account pool and select members, only insufficient-credit or account-level rate-limit failures before any reply can switch to another pool member. Partial replies are never replayed, and environment credentials still take priority.

![Account management: automatic switching, pool membership, balances, and check-in status](docs/assets/market-accounts.png)

### Find the right model and make it work your way

- **Find models quickly**: Search by name or ID, filter by enabled status or image/reasoning support, and sort by credit multiplier.
- **Configure each model**: Adjust image and thinking switches, default reasoning level, and context length. Save to apply the changes in Harness.
- **Check offers and test models**: View model multipliers and promotion labels. Send a short request to check availability and latency, individually or for all enabled models.

Context choices start at 128K and stay within each model's catalog limit to support the Host's default compaction budget. Older 32K/64K selections revert to the model default while retaining other capability settings. Capability switches depend on what the model actually supports. A failed refresh keeps the last successful cached catalog; the built-in list is used only when no cache exists. Successful refreshes show additions, removals, and metadata changes for review. Catalog data, multipliers, and status may be delayed; actual availability and billing are determined by the upstream service.

![Model configuration: search, filters, capability switches, reasoning levels, context lengths, and model tests](docs/assets/market-models.png)

### Spend less time on check-ins and troubleshooting

| Feature | How it works |
| --- | --- |
| Automatic daily check-in | Off by default. When enabled, attempts daily check-ins for all added accounts from 09:00 Beijing time (UTC+8) while the plugin is running. Earlier starts wait until 09:00; later starts catch up. Temporary failures retry after one minute, then five minutes, with a three-attempt daily cap and daily records based on Beijing time. |
| Manual check-in | Can be triggered at any time to claim check-in rewards and other eligible benefits for all added accounts. Eligibility and results are determined by the upstream service. |
| Local activity history | Keeps the latest 200 account, configuration, check-in, and error events. Supports filtering and clearing, and survives restarts. |
| Connection diagnostics | Checks connection status and copies a report containing selected diagnostic fields to help investigate issues. |

See the [user guide](docs/USAGE.md) (Chinese) for check-in rules, credential priority, draft settings, and other details. The overview, account management, model configuration, and conversation credit images use actual UI components from the current source with demonstration data and contain no real account credentials. The composer shown in the credit image is a development mockup. Models, balances, multipliers, and test results are illustrative; actual availability, billing, and campaigns depend on the installed version and upstream data.

## FAQ

<details>
<summary>Why is the CodeArts settings page missing after installation?</summary>

Check that the plugin is enabled and look for loading errors in Harness. Restart if prompted. For Git installations, also check that the build scripts were allowed to run.

</details>

<details>
<summary>Why do requests still use the previous identity after switching accounts?</summary>

Credentials are resolved in this order: **environment variables → local account pool → the CodeArts client signed in with your own account on this machine**. `CODEARTS_DOCK_AK` and `CODEARTS_DOCK_SK` set when starting Harness take priority over your account selection. To use the account pool, remove those environment variables and restart Harness. See [accounts and credentials](docs/USAGE.md#账号与凭证) (Chinese).

</details>

<details>
<summary>What if credits or the model catalog fail to load, or a reply stops midway?</summary>

First use **Check all accounts** on the Accounts tab, reload the catalog on the Models tab, then open **Diagnostics**. Check network access, credentials, service activation, and permissions. A cached or built-in catalog does not reflect live model status.

If a reply disconnects before a completion signal arrives, the plugin reports an error. A disconnect can only be attributed to service congestion when the upstream explicitly reports that cause. See [interrupted replies and diagnostics](docs/USAGE.md#回复中断与诊断) (Chinese).

</details>

<details>
<summary>Do I need to configure everything again when upgrading from dsh-connect-codearts?</summary>

Accounts, preferences, and check-in records are copied once into Dock’s own directory; existing Dock data takes priority and old files remain intact. Imported automatic check-ins and account switching start disabled.

Dock owns `codearts-dock` and can coexist with a plugin using `codearts`. For an older conversation or default model, use “Switch to CodeArts Dock” beside the composer to keep the available model and reasoning effort, or choose “码道驿站 CodeArts Dock” in the model picker.

Each plugin maintains its own accounts, credentials, check-in records, and schedules. For daily use with the same account, we recommend one primary plugin. Rename older `CODEARTS_*` environment variables to `CODEARTS_DOCK_*` for Dock.

The current version no longer offers model presets or restore options for configuration backups and encrypted backups. Use account import/export to migrate accounts. See [local configuration and migration](docs/USAGE.md#本机配置与旧版迁移) (Chinese).

</details>

## Data and credentials

Account credentials are stored locally in plain text, and ordinary account exports also contain keys. Keep them secure. Model requests and the necessary authentication information are sent to the configured gateway and authentication services; use only trusted addresses for a custom gateway. See the [security notes](SECURITY.md) (Chinese) for storage locations, network boundaries, and diagnostic data handling.

Activity history does not store keys or conversation content. When opening an [issue](https://github.com/Jensen0925/dsh-codearts-dock/issues), include the Harness version, plugin version, reproduction steps, and redacted diagnostics. Review screenshots and logs before sharing them. Report security issues through the [private reporting channel](SECURITY.md#报告安全问题) (Chinese).

## Development and contributions

Use a runtime that meets the [Node.js requirements](docs/compatibility.md) (Chinese) and pnpm 10. From the repository directory, run:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
```

Host module source is in `src/`, with build output in `dist/`. The browser entry `client.js` is generated from `src/client.ts`; include both the source and generated file when changing the client. Live gateway tests with `pnpm run test:live` may consume account credits. Host integration tests detect the installed Harness app on macOS; on other platforms, set `DSH_INSTALL_DIR` to the installation directory.

The following detailed documents are in Chinese:

| Document | Contents |
| --- | --- |
| [User guide](docs/USAGE.md) | Credentials, model settings, check-ins, activity, and migration. |
| [Compatibility](docs/compatibility.md) | Runtime requirements, host dependencies, and verification. |
| [Commit conventions](docs/COMMITS.md) | Commit messages, generated files, and versioning rules. |
| [Publishing](docs/PUBLISHING.md) | Plugin indexes, release checks, and npm publishing. |
| [Changelog](CHANGELOG.md) | Notable changes in each version. |

Report bugs and suggest improvements through [Issues](https://github.com/Jensen0925/dsh-codearts-dock/issues), or contribute a pull request.

## License

[MIT](LICENSE) · [Third-party notices and licenses](THIRD_PARTY_NOTICES.md) · [Disclaimer (中文)](DISCLAIMER.md) · [Security notes (中文)](SECURITY.md)

Huawei, CodeArts, 码道, DeepSeek, and DeepSeek Harness names and trademarks belong to their respective owners and are used only to identify compatible products.
