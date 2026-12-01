# CodeArts Dock

Connect Huawei Cloud CodeArts models to DeepSeek Harness and manage accounts, credits and model preferences.

An unofficial third-party plugin, unaffiliated with Huawei and DeepSeek / Harness operators. You need your own authorized account. Model requests may consume credits or incur charges.

## Features

- Native adapter for streaming text, reasoning, tool calls and model-supported image input.
- Multiple accounts, import/export, a dialog for renaming accounts, manual switching and actionable health checks for all added accounts.
- Optional account-pool switching, disabled by default; only insufficient-credit or account-level rate-limit failures before any reply can select a checked backup account.
- Local activity history for account changes, settings, check-ins and connection status, with filters and clearing.
- Composer credit chip and multi-account balance overview, retaining clearly marked last results when refreshes fail.
- Model search, capability filters, multiplier sorting and configuration drafts, with context lengths bounded by each model's catalog limit. Test availability and latency with one short text request using the current draft, individually or sequentially for all enabled models. Tests consume a small amount of credits and do not save the draft.
- Recognized upstream promotion labels in model settings and the picker, following the campaign information and declared schedules.
- Optional automatic daily check-in, disabled by default, for all added accounts while the plugin is running. Other rewards still require a manual action.
- Manual bulk claim: eligible campaigns are discovered live from the upstream welfare list (daily check-in, Skill contest gifts and any future ones), then claimed for all added accounts. Only campaigns marked claimable upstream and not auto-granted are attempted; certification and other eligibility requirements are determined upstream.
- Temporary check-in failures retry with a cooldown and a three-attempt daily cap; the account row shows attempts, the next retry time, and the stop reason.

## Get started

Install and enable the bundle, open Settings → CodeArts → Accounts, add an account with browser authorization or AK/SK, select and save the models you need, then choose a CodeArts model in a conversation.

## Data and costs

Requests and authentication information are sent to the configured services. Local credentials and ordinary account exports are plaintext; protect them and any personal backups of the local configuration directory. Balances and multipliers are not official billing records.

[Documentation](https://github.com/Jensen0925/dsh-codearts-dock#readme) · [Disclaimer](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/DISCLAIMER.md) · [Security](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/SECURITY.md)
