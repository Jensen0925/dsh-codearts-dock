# CodeArts Dock

**Bring Huawei Cloud CodeArts models into DeepSeek Harness.**

Browser sign-in, no extra proxy. Accounts, models, and credits in one place, with streaming replies, visible reasoning, and tool calls.

An unofficial third-party plugin, unaffiliated with Huawei and DeepSeek / Harness operators. You need your own authorized account. Model requests may consume credits or incur charges.

## Why CodeArts Dock

- **Connect without an extra proxy**: Add an account through browser authorization or AK/SK, then use CodeArts from the Harness model picker. Supports streaming replies, reasoning output, tool calls, and image input on models that support it.
- **See your credits and switch accounts while chatting**: View account balances, expiring credits, and update times beside the composer. If a refresh fails, the previous results stay visible and are clearly marked.
- **Choose a model with more context**: Search, filter by capability, sort by credit multiplier, and review upstream promotion labels. Adjust reasoning levels, image support, and context lengths within each model's limits, with drafts retained while you work.
- **Try a configuration before saving it**: Test availability and latency using the current draft, individually or sequentially for all enabled models. Tests send real short text requests, may consume a small amount of credits, and do not automatically save the draft.
- **Manage accounts in one place**: Add, rename, import, export, and check account health together. Use local activity history and connection diagnostics to investigate issues, with filters, refresh, and clearing.

## Optional help with everyday maintenance

- **Backup account switching**: Off by default. Once enabled with selected pool members, retries on a backup only for insufficient credits or account-level rate limits before any reply begins. Environment credentials take priority, and partial replies are never replayed.
- **Automatic daily check-in**: Off by default. When enabled, attempts daily check-ins for all added accounts from 09:00 Beijing time (UTC+8) while the plugin is running. Starting or enabling it earlier waits until 09:00; later starts catch up. Temporary failures retry after one minute, then five minutes, with a three-attempt daily cap per account; dates and daily attempt records use Beijing time. Account rows show attempts, the next retry time, and the stop reason. Other rewards still require a manual action.
- **Manual bulk claims**: Can be triggered at any time to claim check-in rewards and other benefits for all added accounts, limited to campaigns marked claimable upstream and not auto-granted. Eligibility and claim results are determined by the upstream service.

Model capabilities, catalog entries, offers, and credit information depend on the upstream service. Promotion labels follow upstream campaign information and validity periods; they do not indicate live availability. The plugin does not probe or display model congestion status.

## Get started in three steps

You need DeepSeek Harness with third-party bundle support and an account with the CodeArts service enabled and permission to make model calls.

1. **Install**: Install and enable `dsh-codearts-dock` through the Harness plugin manager.
2. **Add an account**: Open Settings → CodeArts → Accounts and use browser authorization or AK/SK.
3. **Start chatting**: Choose a model from the **码道 CodeArts** group in the conversation model picker. To shorten the list or tune parameters, edit and save them in Settings → CodeArts → Models.

## Data and costs

Requests and authentication information are sent to the configured services. Local credentials and ordinary account exports are plaintext; protect them and any personal backups of the local configuration directory. Balances and multipliers are not official billing records.

[Documentation](https://github.com/Jensen0925/dsh-codearts-dock#readme) · [Disclaimer](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/DISCLAIMER.md) · [Security](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/SECURITY.md)
