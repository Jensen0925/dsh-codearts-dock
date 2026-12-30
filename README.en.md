<div align="center">

<img src="icons/dsh-codearts-dock-256.png" width="96" alt="Maguo Dock icon" />

# Maguo Dock · 码果驿站

**Use Huawei Cloud CodeArts in DeepSeek Harness, with optional OfficeAce support.**

Separate CodeArts and OfficeAce settings · Model tests · Streaming and tool calls

<sub>An unofficial third-party plugin with no affiliation with Huawei, DeepSeek, or the operators of DeepSeek Harness.</sub>

[![npm version](https://img.shields.io/npm/v/dsh-codearts-dock?logo=npm)](https://www.npmjs.com/package/dsh-codearts-dock)
[![npm downloads](https://img.shields.io/npm/dt/dsh-codearts-dock?logo=npm)](https://www.npmjs.com/package/dsh-codearts-dock)
[![GitHub stars](https://img.shields.io/github/stars/Jensen0925/dsh-codearts-dock?style=flat&logo=github)](https://github.com/Jensen0925/dsh-codearts-dock/stargazers)
[![CI](https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml/badge.svg)](https://github.com/Jensen0925/dsh-codearts-dock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[简体中文](README.md) · **English**

[Install & update](#install--update) · [Quick start](#quick-start) · [Features](#features) · [FAQ](#faq) · [Changelog (中文)](CHANGELOG.md) · [Report an issue](https://github.com/Jensen0925/dsh-codearts-dock/issues)

</div>

> You must provide your own valid account and service permissions. Model calls may consume credits or incur charges; this plugin does not bypass billing. See the [disclaimer](DISCLAIMER.md) (Chinese).

`dsh-codearts-dock` requires no separate proxy and supports streaming replies, visible reasoning, tool calls, and image input on models that support it. Choose a model and continue your familiar workflow in Harness. See the [user guide](docs/USAGE.md) (Chinese) for detailed instructions.

- **Stay in your conversation**: Check each account's credits and switch accounts beside the composer, without a trip to settings.
- **Choose with more confidence**: Filter by capability, compare credit multipliers and promotion labels, and test models individually or in a batch.
- **Keep accounts together**: Import accounts, check their status, and spot expiring credits in one place.

Available capabilities depend on the selected model.

### Optional OfficeAce connection

> Version `2.0.0` renames CodeArts Dock to Maguo Dock and adds OfficeAce support. Update the existing `dsh-codearts-dock` package to keep your CodeArts accounts and settings.

Open **Settings → Maguo Dock → OfficeAce → Accounts** and select **Authorize in browser** to sign in with Huawei Cloud. **No additional plugin or API key is required.** After your first connection, select **Manage models** to review the catalog. You can also select **Manage models** on the OfficeAce card in **Settings → Models**.

CodeArts and OfficeAce share four tabs. Switching providers keeps the current tab open. Each provider has its own model drafts and activity history.

- **Accounts** lets you switch accounts and rename accounts managed by Dock. Expand **Add an account** to see sign-in options. With a Dock OfficeAce model selected, click the account name beside the composer to view or refresh the current built-in account’s credits or switch accounts. Credits also refresh after a manual check-in.
- **Models** shows what changed after a catalog refresh. New models start unchecked. Credit multipliers appear only when the provider reports them. Adjust image input, reasoning, and context length within each model’s limits. Parameters are read-only for a linked Harness provider. Choose **Save model settings** to apply your selection to the OfficeAce group in chat or **Discard** to revert it. **Single and batch model tests send real requests and may consume credits or incur charges.**
- **Activity and Diagnostics** are separate for each provider. Select **View diagnostics** on a failed action to check the current account, refresh credits for a built-in account, sync the catalog, or copy a redacted report.

OfficeAce and CodeArts require separate authorization. Each service determines your available credits. This unofficial beta integration may break if upstream interfaces change. Existing Harness `officeace` connections and custom gateways remain supported. **Temporary Huawei Cloud credentials, renewal credentials, and custom gateway keys are stored locally in plain text.** See the [setup guide](docs/USAGE.md#接入果办-officeace) and [security notes](SECURITY.md#果办-officeace) in Chinese.

An OfficeAce catalog status of `active` does not establish live availability. Built-in accounts test compatible models when first authorizing, reauthorizing, or reloading the catalog. Only models that pass the current checks enter the list; failed models are excluded. **Catalog validation sends short real requests and may consume credits or incur charges.** The validated catalog is cached locally per account. Ordinary status reads do not repeat the tests.

<p align="center">
  <img src="docs/assets/market-overview.png" width="960" alt="Maguo Dock overview: manage CodeArts and OfficeAce accounts, credits, and models in DeepSeek Harness" />
</p>
<p align="center">
  <img src="docs/assets/dsh-codearts-dock-model-picker.png" width="640" alt="CodeArts model picker, promotion labels, and credit indicator in a Harness conversation" /><br>
  <sub>Model picker from an earlier release. Group names and available models depend on your version and account.</sub>
</p>

## Install & update

You need **DeepSeek Harness** with support for third-party bundles and an account authorized to call models on your chosen service. See [compatibility](docs/compatibility.md) (Chinese) for runtime requirements.

### Install in Harness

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

## Quick start

The steps below cover CodeArts. For OfficeAce only, follow the [OfficeAce setup guide](docs/USAGE.md#接入果办-officeace) (Chinese).

### 1. Add an account

Open **Settings → Maguo Dock → Accounts**. **Browser authorization** is selected by default on first use. Click **Authorize in browser** and sign in on the official Huawei Cloud page. If you already have accounts, first click **Add an account**. The plugin verifies the connection before adding the account. Authorizing the same account again updates its credentials.

Authorization uses the Huawei Cloud account already signed in to your browser. To switch accounts, cancel any pending authorization and open **Add another account → Open Huawei Cloud sign-in page**. Sign out on the Huawei Cloud website, sign in to the intended account, then return to the plugin and click **Authorize in browser**.

Alternatively, choose **AK / SK**, enter your Access Key ID (AK) and Secret Access Key (SK), then click **Add**.

Alternatively, click **Import** and select a Huawei Cloud `credentials.csv`, a text file with one `AK,SK` pair per line, or an account JSON file exported by this plugin. Review and confirm the account list before importing.

For instructions on obtaining AK/SK, see Huawei Cloud's [access key guide](https://support.huaweicloud.com/iam_faq/iam_01_0618.html) (Chinese). With long-term AK/SK credentials, the plugin automatically obtains STS temporary credentials and renews them as needed. You do not need to enter a temporary token manually.

### 2. Choose a model and start chatting

Wait for the live catalog to sync and check how many models are available in chat. Return to your conversation and choose a model from the **码果驿站 Maguo Dock** group in the model picker.

If there are no selectable models, open **Manage models**, select at least one model with a context window of 128K or more and click **Save model settings**. Click **Test model** to check availability. Tests send real requests and may consume credits.

## Features

The features below cover CodeArts. For built-in OfficeAce accounts, switch accounts and check in manually. CodeArts automatic switching, scheduled check-ins, and bulk claims apply only to CodeArts accounts.

### See your credits and switch accounts while chatting

- **Credit alerts** show expiring credits across accounts. Low balance alerts are off by default. Set a local threshold on the Accounts tab or enter 0 to disable it. An alert never switches accounts.
- **Switch accounts in chat** using the credit indicator beside the composer. All chats share the preference for new requests. The latest request across chats shows which account was most recently tried. A manual switch only affects new requests and can be undone from the confirmation.
- **Check all accounts** to identify invalid credentials, permission issues, insufficient credits, rate limits, and network errors.

![Conversation credits: account balances, expiring credits, and quick account switching beside the composer](docs/assets/market-credits.png)

Your manual selection survives restarts. Automatic switching is off by default. When enabled, select at least two accounts to provide a backup or use **Join and switch** for an account outside the pool. A request can switch accounts only if credits run out or an account-level rate limit occurs before any output. Partial replies are never replayed. Environment credentials take priority.

![Account management: automatic switching, pool membership, balances, and check-in status](docs/assets/market-accounts.png)

### Find the right model and make it work your way

- **Model filters** help you find models by name, ID, enabled status, or image and reasoning support. Sort by name or credit multiplier.
- **Model settings** let you adjust image input, whether reasoning can be turned off, the default reasoning level, and context length directly in each model’s row. Preview how many models will appear in chat after saving. Drafts stay separate for each account and gateway while the settings page is open. Save before closing it.
- **Manage models in Harness** from **Settings → Models → Maguo Dock → Manage models** on versions with native provider cards. Harness saves CodeArts model choices and overrides per account and gateway in the current profile’s `cordis.patch.yml`. Changes take effect immediately. The gateway supplies the full catalog dynamically. See [storage and migration](docs/USAGE.md#本机配置与旧版迁移) (Chinese).
- **Test enabled models** lets you review the account, model list, and request count before sending text requests. Choose compatible enabled models in the filtered results or across the full list. Batch tests skip models hidden by the provider. Review failures and retry just those models.
- **Test model** immediately sends one short text request. The result shows availability and response time or explains why the request failed. Tests may consume credits.

Context choices start at 128K and stay within each model's catalog limit to support the Host's default compaction budget. Older 32K/64K selections revert to the model default while retaining other capability settings. Capability switches depend on what the model actually supports. A failed refresh keeps the last successful cached catalog; the built-in list is used only when no cache exists. Successful refreshes show additions, removals, and metadata changes for review. Catalog data, multipliers, and status may be delayed; actual availability and billing are determined by the upstream service.

![Model configuration: search, filters, capability switches, reasoning levels, context lengths, and model tests](docs/assets/market-models.png)

### Spend less time on check-ins and troubleshooting

| Feature | How it works |
| --- | --- |
| Automatic daily check-in | Off by default. While running, the plugin checks in all added accounts from 09:00 Beijing time (UTC+8) and catches up on later starts. Temporary failures retry after one minute, then five minutes. Manual and automatic claims share a daily limit of three attempts per campaign per account. |
| Manual check-in | Claims eligible benefits for all accounts. Each account counts once as completed, partially completed, failed, or skipped. See credits claimed and retry individual accounts after cooldown. The service determines eligibility and results. |
| Local activity history | Filter or clear the latest 200 events, which persist across restarts. Open an issue in Diagnostics and retry failed check-ins by account. |
| Connection diagnostics | View the current connection alongside a selected event or the latest model request error. Refresh credits, switch accounts, undo a switch, reauthorize, sync the catalog or copy a redacted report. |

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

Open **Diagnostics** and select **Refresh status**. This sends no model test message. Follow the prompts to refresh credits, reauthorize or sync the catalog. A cached or built-in catalog does not reflect live model status.

If a reply stops after partial output, the plugin does not resend the request automatically. Review the reply and any tool actions before continuing. See [interrupted replies and diagnostics](docs/USAGE.md#回复中断与诊断) (Chinese).

</details>

<details>
<summary>Do I need to configure everything again when upgrading from dsh-connect-codearts?</summary>

Accounts, preferences, and check-in records are copied once into Dock’s own directory; existing Dock data takes priority and old files remain intact. Imported automatic check-ins and account switching start disabled.

Dock owns `codearts-dock` and can coexist with a plugin using `codearts`. For an older conversation or default model, use “Switch to Maguo Dock” beside the composer to keep the available model and reasoning effort, or choose “码果驿站 Maguo Dock” in the model picker.

Each plugin maintains its own accounts, credentials, check-in records, and schedules. For daily use with the same account, we recommend one primary plugin. Rename older `CODEARTS_*` environment variables to `CODEARTS_DOCK_*` for Dock.

The current version no longer offers model presets or restore options for configuration backups and encrypted backups. Use account import/export to migrate accounts. See [local configuration and migration](docs/USAGE.md#本机配置与旧版迁移) (Chinese).

</details>

## Data and credentials

Account credentials are stored locally in plain text. To migrate CodeArts accounts, click **Export** on the CodeArts accounts page, review the full account list and confirm. **Exports contain plaintext keys or sign-in credentials.** Keep them private. Authorize your OfficeAce accounts separately on the new device. Model requests and the necessary authentication information are sent to the configured gateway and authentication services. Use only trusted gateway addresses. See the [security notes](SECURITY.md) (Chinese) for storage locations, network boundaries, and diagnostic data handling.

Activity history does not store keys or conversation content. When opening an [issue](https://github.com/Jensen0925/dsh-codearts-dock/issues), include the Harness version, plugin version, reproduction steps, and redacted diagnostics. Review screenshots and logs before sharing them. Report security issues through the [private reporting channel](SECURITY.md#报告安全问题) (Chinese).

## Development and contributions

Use a runtime that meets the [Node.js requirements](docs/compatibility.md) (Chinese) and pnpm 10. From the repository directory, run:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
```

`pnpm test` runs the offline suite in three time zones. Use `pnpm run test:quick` for the current time zone only. With the [optional browser tools](docs/ARCHITECTURE.md#离线浏览器复核) installed, `pnpm run test:browser` checks imports and concurrent edits in headless Chrome.

`pnpm run bench:models` compares the full catalog and summary sizes for 10,000 synthetic models. It times in-memory view generation and conditional reads, excluding profile I/O, networking and rendering.

Host module source is in `src/`, with build output in `dist/`. The browser entry `client.js` is generated from `src/client.ts`. Include both the source and generated file when changing the client. Live gateway tests with `pnpm run test:live` may consume account credits. Host integration tests detect the installed Harness app on macOS. On other platforms, set `DSH_INSTALL_DIR` to the installation directory.

The following detailed documents are in Chinese:

| Document | Contents |
| --- | --- |
| [User guide](docs/USAGE.md) | Credentials, model settings, check-ins, activity, and migration. |
| [Architecture](docs/ARCHITECTURE.md) | Module boundaries, state invariants, and error-decoding rules (Chinese). |
| [Compatibility](docs/compatibility.md) | Runtime requirements, host dependencies, and verification. |
| [Commit conventions](docs/COMMITS.md) | Commit messages, generated files, and versioning rules. |
| [Publishing](docs/PUBLISHING.md) | Plugin indexes, release checks, and npm publishing. |
| [Changelog](CHANGELOG.md) | Notable changes in each version. |

Report bugs and suggest improvements through [Issues](https://github.com/Jensen0925/dsh-codearts-dock/issues), or contribute a pull request.

## License

[MIT](LICENSE) · [Third-party notices and licenses](THIRD_PARTY_NOTICES.md) · [Disclaimer (中文)](DISCLAIMER.md) · [Security notes (中文)](SECURITY.md)

Huawei, CodeArts, 码道, DeepSeek, and DeepSeek Harness names and trademarks belong to their respective owners and are used only to identify compatible products.
