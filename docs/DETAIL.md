# Maguo Dock

**Use Huawei Cloud CodeArts and OfficeAce in DeepSeek Harness.**

Browser sign-in, no extra proxy. Accounts, models, and credits in one place, with streaming replies, visible reasoning, and tool calls.

An unofficial third-party plugin, unaffiliated with Huawei and DeepSeek / Harness operators. You need your own authorized account. Model requests may consume credits or incur charges.

## Optional OfficeAce support

Open **Settings → Maguo Dock → OfficeAce → Accounts** and select **Authorize in browser** to sign in with Huawei Cloud. No extra plugin or API key is required. After your first connection, select **Manage models** to review the catalog. The OfficeAce card in **Settings → Models** opens the same page.

CodeArts and OfficeAce share four tabs. Switching providers keeps the current tab open. Each provider has its own model drafts and activity history. In **Accounts**, add or switch accounts, rename built-in or custom gateway accounts, check credits, or check in manually for the current built-in account.

With a Dock OfficeAce model selected, click the account name next to the composer to switch accounts or refresh the current built-in account’s credits. The balance also refreshes after a manual check-in.

In **Models**, review catalog changes and select models. New models start unchecked. Credit multipliers appear only when the provider reports them. Adjust image input, reasoning, and context length within each model’s declared limits. A linked Harness provider keeps its parameters read-only in Dock. Choose **Save model settings** to apply your draft to the OfficeAce group in chat or **Discard** to revert it. Single and batch model tests send real requests and may consume credits or incur charges.

In **Activity**, choose **View diagnostics** on a failed action to review the current account, refresh credits for a built-in account, sync the catalog, or copy a redacted report.

OfficeAce and CodeArts require separate authorization. Each service determines your available credits. This unofficial beta integration may be affected by upstream changes. Existing Harness `officeace` connections and custom gateways are still supported. Temporary Huawei Cloud credentials, renewal credentials, and custom gateway keys are stored locally in plain text.

## CodeArts features

- **Connect without an extra proxy**: Add an account through browser authorization or AK/SK, then use CodeArts from the Harness model picker. Supports streaming replies, reasoning output, tool calls, and image input on models that support it.
- **See your credits and switch accounts while chatting**: View account balances, expiring credits, and update times beside the composer. If a refresh fails, the previous results stay visible and are clearly marked.
- **Choose a model with more context**: Search, filter by capability, sort by credit multiplier, and review upstream promotion labels. Adjust reasoning levels, image support, and context lengths within each model's limits, with drafts retained while you work.
- **Test model** immediately sends one short text request and shows availability and response time or the reason for failure. For batch tests, review the models and request count first. Tests may consume credits and leave your draft unsaved.
- **Manage accounts in one place**: Add, rename, import, export, and check account health together. Use local activity history and connection diagnostics to investigate issues, with filters, refresh, and clearing.

## CodeArts account maintenance

- **Backup account switching**: Off by default. Once enabled with selected pool members, retries on a backup only for insufficient credits or account-level rate limits before any reply begins. Environment credentials take priority, and partial replies are never replayed.
- **Automatic daily check-in**: Off by default. When enabled, attempts daily check-ins for all added accounts from 09:00 Beijing time (UTC+8) while the plugin is running. Starting or enabling it earlier waits until 09:00; later starts catch up. Temporary failures retry after one minute, then five minutes, with a three-attempt daily cap per account; dates and daily attempt records use Beijing time. Account rows show attempts, the next retry time, and the stop reason. Other rewards still require a manual action.
- **Manual bulk claims**: Can be triggered at any time to claim check-in rewards and other benefits for all added accounts, limited to campaigns marked claimable upstream and not auto-granted. Eligibility and claim results are determined by the upstream service.

Model capabilities, catalog entries, offers, and credit information depend on the upstream service. Promotion labels follow upstream campaign information and validity periods; they do not indicate live availability. The plugin does not probe or display model congestion status.

## Get started with CodeArts in three steps

You need DeepSeek Harness with third-party bundle support and an account with the CodeArts service enabled and permission to make model calls.

1. **Install**: Install and enable `dsh-codearts-dock` through the Harness plugin manager.
2. **Add an account**: Open Settings → CodeArts → Accounts and use browser authorization or AK/SK.
3. **Start chatting**: Choose a model from the **码道 CodeArts** group in the conversation model picker. To shorten the list or tune parameters, edit and save them in Settings → CodeArts → Models.

## Data and costs

Requests and authentication information are sent to the configured services. Local credentials and ordinary account exports are plaintext; protect them and any personal backups of the local configuration directory. Balances and multipliers are not official billing records.

[Documentation](https://github.com/Jensen0925/dsh-codearts-dock#readme) · [Disclaimer](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/DISCLAIMER.md) · [Security](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/SECURITY.md)
