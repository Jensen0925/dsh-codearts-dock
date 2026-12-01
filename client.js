"use strict";
/**
 * Browser half of the 码道 connector.
 *
 * Two surfaces, both inside slots the Host already allocates:
 *
 *   • a settings page (`settings.section`) for credentials, the model
 *     catalog, and diagnostics;
 *   • a credit chip beside the composer (`conversation.composer.dock`) that
 *     stays out of the way unless a 码道 model is selected.
 *
 * The Host half does all gateway work; this file only reads the small JSON
 * routes under `/plugins/dsh-codearts-dock/`. Nothing here touches
 * credentials beyond posting them once.
 *
 * Authored in TypeScript and compiled as a plain Client module-table script:
 * React comes from the browser module table, with no bundler or duplicate
 * React install.
 */
window.__ModuleLoader__.load({
    id: 'dsh-codearts-dock',
    factory(require) {
        const module = { exports: {} };
        const exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
        const React = require('react');
        const h = React.createElement;
        const { useState, useEffect, useCallback, useRef } = React;
        /** Route root served by the plugin's Host half. */
        const ROUTE = '/plugins/dsh-codearts-dock';
        /** Provider route this plugin owns; the chip only shows for these models. */
        const PROVIDER_ID = 'codearts';
        /** Replaced by scripts/build-client.mjs with package.json's version. */
        const PACKAGE_VERSION = '1.6.0';
        /**
         * Notifications that a credit reading became stale.
         *
         * The check-in runs on the settings page while the reading sits beside the
         * composer, in a different slot with its own polling. Claiming a bonus
         * changes the balance server-side, but nothing connected the two, so the
         * composer kept showing the pre-claim figure until its next five-minute
         * poll — the one moment the user is most likely to look at it is the moment
         * it is wrong.
         *
         * A module-level fan-out rather than a Host event: both halves already run
         * in this one module scope, so this needs no slot contract, survives hosts
         * that publish no event bus, and cannot outlive the bundle.
         */
        const creditListeners = new Set();
        /**
         * A change that happened before anyone subscribed.
         *
         * The two slots mount independently, so a claim can land before the
         * composer's effect has subscribed. Dropping the event would leave the
         * reading stale until its poll — the original bug, just harder to trigger.
         */
        let creditChangePending = false;
        /** Subscribe a reader; returns the unsubscribe for a cleanup function. */
        function onCreditsChanged(fn) {
            creditListeners.add(fn);
            // A late subscriber still owes a read for the change it missed.
            if (creditChangePending) {
                creditChangePending = false;
                try {
                    fn();
                }
                catch (error) {
                    console.error('[dsh-codearts-dock] credit listener failed', error);
                }
            }
            return () => { creditListeners.delete(fn); };
        }
        /** Tell every reader to re-read. Listeners are isolated from each other. */
        function creditsChanged() {
            if (creditListeners.size === 0) {
                creditChangePending = true;
                return;
            }
            for (const fn of [...creditListeners]) {
                try {
                    fn();
                }
                catch (error) {
                    // One broken subscriber must not stop the others, and must not make
                    // the action that changed the balance look like it failed.
                    console.error('[dsh-codearts-dock] credit listener failed', error);
                }
            }
        }
        /**
         * The settings-nav glyph.
         *
         * Embedded as a data URL rather than fetched from the package's icon file:
         * a Client module cannot import assets, and fetching at paint time would
         * leave the nav row blank until the request resolved. 64px covers 2x/3x
         * displays; the 128px source would add 26 KB for detail nobody can see at
         * a 16px edge.
         */
        const NAV_ICON = 'data:image/png;base64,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';
        /** Localisation text, with an English fallback per key. */
        const STRINGS = {
            'pool.autoSwitch': ['自动切换', 'Automatic switching'],
            'pool.autoSwitchLabel': ['账号池自动切换', 'Automatic account switching'],
            'pool.memberCount': ['已入池 {selected} / {total}', '{selected} / {total} in pool'],
            'pool.member': ['将{name}加入自动切换账号池', 'Include {name} in the automatic account pool'],
            'pool.autoWhat': ['开启后只影响新请求：明确的账号额度不足或账号级限流，且尚未开始回复时，才会切到已勾选账号重试。网络错误、模型繁忙、权限或上下文错误不会触发；已有回复不会重发。', 'When enabled, only new requests are affected: an explicit account credit limit or account-level rate limit can retry on a checked account before any reply starts. Network errors, model busy, permission or context errors do not trigger a switch; partial replies are never replayed.'],
            'pool.autoOff': ['已关闭：新请求继续使用当前账号；检查和签到仍覆盖全部账号。开启时保留已有选择；若没有有效成员，会先将当前账号加入池。', 'Off: new requests keep using the current account; checks and check-ins still cover every account. Existing selections are retained when enabled; if none are valid, the current account is added first.'],
            'pool.autoOn': ['仅使用勾选账号，并至少保留一个入池账号；池内当前账号优先。需要备用切换时，再勾选其他账号。', 'Only checked accounts participate; keep at least one in the pool, and the current pool member is preferred. Select another account to enable failover.'],
            'pool.autoEmpty': ['没有有效的入池账号；请勾选至少一个账号。', 'No valid pool account. Select at least one account.'],
            'pool.autoNoAccounts': ['请先添加账号，再开启自动切换。', 'Add an account before enabling automatic switching.'],
            'pool.autoExcluded': ['当前账号未入池，新请求仅从勾选账号中分配；已运行请求保持原账号。', 'The current account is outside the pool. New requests use checked accounts; running requests keep their identity.'],
            'pool.autoEnvironment': ['环境变量凭证优先；入池选择已保留，暂不参与自动切换。', 'Environment credentials take priority. Pool selection is retained and automatic switching is inactive.'],
            'pool.autoSaving': ['保存账号池设置…', 'Saving account pool…'],
            'pool.autoFailed': ['保存账号池设置失败', 'Could not save account pool settings'],
            'pool.lastSwitch': ['上次自动选择：{from} → {to} · {reason}', 'Last automatic selection: {from} → {to} · {reason}'],
            'pool.reason.selection': ['当前账号未入池', 'Current account is outside the pool'],
            'pool.reason.insufficient': ['明确的账号额度不足', 'Explicit account credit limit'],
            'pool.reason.rate_limited': ['明确的账号级限流', 'Explicit account rate limit'],
            'pool.unknownAccount': ['原账号', 'Previous account'],
            'auth.keys': ['AK / SK', 'AK / SK'],
            'auth.browser': ['浏览器授权', 'Browser authorization'],
            'auth.hint': ['在华为云官方页面登录并授权，返回后会验证连接并自动添加账号。', 'Sign in and authorize on the official Huawei Cloud page. The connection is verified before the account is added.'],
            'auth.open': ['打开浏览器授权', 'Authorize in browser'],
            'auth.otherAccount': ['使用其他账号', 'Use another account'],
            'auth.otherAccountHint': ['将在独立浏览器窗口中登录其他华为云账号。', 'Sign in to another Huawei Cloud account in a separate browser window.'],
            'auth.isolatedUnavailable': ['请在本机桌面打开此页面后再使用其他账号。', 'Open this page on the local desktop before using another account.'],
            'auth.remotePrivateHint': ['远程页面无法启动隔离浏览器。可先用普通授权入口取得链接，再手动复制到私密窗口。', 'Remote pages cannot start an isolated browser. Start ordinary authorization, then copy its link into a private window.'],
            'auth.isolatedRequired': ['无法启动独立浏览器窗口，请重试。', 'The isolated browser window could not be started. Try again.'],
            'auth.isolatedWaiting': ['请在新打开的窗口登录其他账号。', 'Sign in to the other account in the newly opened window.'],
            'auth.opening': ['正在打开授权页…', 'Opening authorization…'],
            'auth.reopen': ['重新打开授权页', 'Reopen authorization page'],
            'auth.waiting_browser': ['等待浏览器授权，请在打开的华为云页面完成登录。', 'Waiting for authorization. Complete sign-in on the Huawei Cloud page.'],
            'auth.exchanging': ['已收到授权，正在验证连接并添加账号…', 'Authorization received. Verifying the connection and adding the account…'],
            'auth.complete': ['浏览器授权成功，账号已添加。', 'Browser authorization succeeded. Account added.'],
            'auth.updated': ['该账号已添加过，已更新授权凭证。', 'This account was already added. Authorization credentials updated.'],
            'auth.cancelled': ['已取消本次授权。', 'Authorization cancelled.'],
            'auth.timeout': ['授权已超时，请重新打开浏览器授权。', 'Authorization timed out. Start again.'],
            'auth.failed': ['浏览器授权失败，请重试。', 'Browser authorization failed. Try again.'],
            'auth.cancel': ['取消授权', 'Cancel authorization'],
            'auth.refreshFailed': ['账号已添加，列表刷新失败，请手动刷新。', 'Account added, but the list could not refresh. Refresh it manually.'],
            'auth.blocked': ['若浏览器未自动打开，请点击下方链接继续授权。', 'If the browser did not open automatically, use the link below.'],
            'activity.action.account.autoswitch': ['自动选择备用账号', 'Automatically selected a backup account'],
            'cap.title': ['逐项测试模型能力', 'Test model capabilities'],
            'cap.hint': ['采用当前配置草稿，整组固定使用当前账号；正式请求会消耗积分，仅在主动运行时发送。单次通过不保证后续始终可用。', 'Uses the current draft and one fixed current account for the entire group. Running sends real requests and consumes credits. A pass does not guarantee future availability.'],
            'cap.text': ['文本回复', 'Text response'],
            'cap.images': ['图片理解', 'Image understanding'],
            'cap.tools': ['工具调用', 'Tool call'],
            'cap.tool-result': ['工具结果回传', 'Tool result round-trip'],
            'cap.thinking': ['思考档位', 'Thinking level'],
            'cap.dependency': ['依赖工具调用通过；只回传固定测试结果，不执行任意工具。', 'Requires a valid tool call. Returns a fixed test result and executes no arbitrary tools.'],
            'cap.unsupported': ['目录未声明支持，跳过', 'Not declared in the catalog; skipped'],
            'cap.draftOff': ['当前草稿已关闭图片输入，跳过', 'Image input is disabled in this draft; skipped'],
            'cap.run': ['运行所选测试', 'Run selected tests'],
            'cap.stop': ['停止测试', 'Stop tests'],
            'cap.close': ['收起', 'Collapse'],
            'cap.untested': ['未测试', 'Not tested'],
            'cap.pending': ['等待结果', 'Awaiting result'],
            'cap.passed': ['通过', 'Passed'],
            'cap.failed': ['失败', 'Failed'],
            'cap.skipped': ['跳过', 'Skipped'],
            'cap.running': ['测试中… 整组账号已固定', 'Testing… account fixed for this group'],
            'cap.cancelled': ['测试已停止，本次结果未保存。', 'Tests stopped. Results from this run were not saved.'],
            'cap.summary': ['{passed}/{total} 项通过 · {elapsedMs} ms', '{passed}/{total} passed · {elapsedMs} ms'],
            'cap.invalid': ['测试响应不完整，请重试', 'Incomplete test response; try again'],
            'changes.title': ['目录变化：新增 {added} · 移除 {removed} · 调整 {changed}', 'Catalog changes: {added} added · {removed} removed · {changed} changed'],
            'changes.hint': ['原有勾选与配置草稿保留；新增模型默认不启用。仅比较成功读取的目录，繁忙度不计入能力变化。', 'Existing selection and drafts are preserved; new models start disabled. Only successful catalogs are compared; congestion is excluded.'],
            'changes.added': ['新增', 'Added'],
            'changes.removed': ['目录移除', 'Removed from catalog'],
            'changes.ratio': ['积分倍率', 'Credit multiplier'],
            'changes.supportsImages': ['图片输入', 'Image input'],
            'changes.strengths': ['思考档位', 'Thinking levels'],
            'changes.defaultStrength': ['默认思考档位', 'Default thinking level'],
            'changes.context': ['上下文', 'Context'],
            'changes.maxOutput': ['输出上限', 'Output limit'],
            'changes.name': ['名称', 'Name'],
            'changes.allowOff': ['可关闭思考', 'Allow thinking off'],
            'changes.yes': ['支持', 'Supported'],
            'changes.no': ['不支持', 'Not supported'],
            'time.justNow': ['刚刚', 'Just now'],
            'time.minutesAgo': ['{count} 分钟前', '{count} min ago'],
            'time.hoursAgo': ['{count} 小时前', '{count} hr ago'],
            'time.daysAgo': ['{count} 天前', '{count} days ago'],
            'health.details': ['查看异常详情', 'View error details'],
            'health.updateHint': ['更新「{name}」：填写同一个 AK 和新的 SK，将更新已有账号。', 'Update {name}: enter the same AK and the new SK to update the existing account.'],
            "health.available": ["可用", "Available"],
            "health.insufficient": ["余额不足", "Insufficient credits"],
            "health.credentials": ["凭证失效或权限不足", "Invalid credentials or permissions"],
            "health.rate_limited": ["被限流", "Rate limited"],
            "health.network": ["网络异常", "Network error"],
            "health.gateway": ["上游异常", "Gateway error"],
            "health.unknown": ["状态未确认", "Status unknown"],
            "health.checked": ["最近检查", "Last checked"],
            "health.update": ["更新凭证", "Update credentials"],
            "health.switch": ["可切换备用账号", "Switch to a backup account"],
            "models.imagesOnly": ["支持图片", "Image input"],
            "models.reasoningOnly": ["支持推理", "Reasoning"],
            'meta.title': ['码道连接器', 'CodeArts connector'],
            'meta.description': [
                '把华为云码道（CodeArts Agent）的模型接入 DSH：原生适配器直连网关，带多账号管理、模型目录与只读积分概览。',
                'Connects Huawei Cloud CodeArts models to DSH through a native adapter, with account management, a model catalog, and a read-only credit overview.',
            ],
            'pool.allSigned': ['今日全部已签', 'All checked in today'],
            'pool.showSecret': ['显示', 'Show'],
            'pool.hideSecret': ['隐藏', 'Hide'],
            'models.search': ['搜索模型名称或 ID', 'Search model name or ID'],
            'models.all': ['全部', 'All'],
            'models.enabledOnly': ['已启用', 'Enabled'],
            'models.selectedCount': ['已启用 {enabled} / {total} 个', '{enabled} of {total} enabled'],
            'models.sort': ['模型排序', 'Sort models'],
            'models.sortDefault': ['默认顺序', 'Default order'],
            'models.sortRatio': ['倍率从低到高', 'Multiplier: low to high'],
            'models.sortName': ['名称排序', 'Name'],
            'models.noMatches': ['没有符合条件的模型', 'No matching models'],
            'models.clearFilters': ['清除筛选', 'Clear filters'],
            'models.about': ['目录说明与使用帮助', 'About the catalog'],
            'models.clean': ['模型配置已保存', 'Model settings saved'],
            'models.saveHint': ['修改模型选择、能力开关、推理强度和上下文长度后，点击「保存模型配置」使修改生效。', 'Save model selection, capability switches, reasoning levels and context lengths with “Save model settings”.'],
            'models.contextLength': ['上下文长度', 'Context length'],
            'models.contextDefault': ['默认', 'Default'],
            'models.test': ['测试模型', 'Test model'],
            'models.testHint': ['使用当前上下文长度发送简短请求，会消耗少量积分。', 'Sends a short request with the current context length and uses a small amount of credit.'],
            'models.testSuccess': ['测试成功 · {elapsedMs} ms', 'Test passed · {elapsedMs} ms'],
            'models.testFailed': ['测试失败', 'Test failed'],
            'credit.lastResult': ['上次结果', 'Last result'],
            'credit.updated': ['积分更新时间', 'Credits updated'],
            'credit.refreshFailed': ['积分刷新失败，显示上次结果', 'Credits refresh failed; showing the last result'],
            'credit.unavailable': ['积分暂时无法读取，请重试', 'Credits are unavailable; please retry'],
            'chip.lastCredits': ['上次积分', 'Last credits'],
            'models.unsaved': ['有未保存的模型配置', 'Unsaved model settings'],
            'models.needOne': ['请至少启用一个模型后保存', 'Enable at least one model to save'],
            'diag.details': ['技术详情', 'Technical details'],
            'diag.copy': ['复制脱敏诊断信息', 'Copy redacted diagnostics'],
            'diag.copied': ['已复制脱敏诊断信息', 'Redacted diagnostics copied'],
            'diag.copyFailed': ['无法自动复制，请从下方手动复制。', 'Could not copy automatically. Copy the report below.'],
            'diag.configured': ['凭证已配置', 'Credentials configured'],
            'diag.notConfigured': ['尚未配置凭证', 'Credentials not configured'],
            'diag.credentialIssue': ['凭证需要检查', 'Check credentials'],
            'diag.catalogIssue': ['模型目录需要检查', 'Check catalog'],
            'diag.catalogSynced': ['模型目录已同步', 'Catalog synced'],
            'diag.catalogFallback': ['正在使用兜底目录', 'Using fallback catalog'],
            'diag.catalogCached': ['正在使用缓存目录', 'Using cached catalog'],
            'diag.errors': ['最近错误', 'Recent errors'],
            'diag.noErrors': ['暂无错误记录', 'No errors reported'],
            'nav.label': ['码道', 'CodeArts'],
            'brand.title': ['码道驿站', 'CodeArts Dock'],
            'brand.subtitle': ['华为云码道模型 · 账号与积分管理', 'Huawei Cloud CodeArts models · accounts and credits'],
            'brand.encourage': ['点个 Star', 'Star this project'],
            'brand.version': [`v${PACKAGE_VERSION}`, `v${PACKAGE_VERSION}`],
            'tab.account': ['账号', 'Accounts'],
            'tab.models': ['模型', 'Models'],
            'tab.diagnostics': ['诊断', 'Diagnostics'],
            'tab.activity': ['活动记录', 'Activity'],
            'activity.title': ['活动记录', 'Activity'],
            'activity.hint': ['保留最近 {limit} 条本机活动，按最新时间排列。', 'The latest {limit} local events, newest first.'],
            'activity.refresh': ['刷新记录', 'Refresh activity'],
            'activity.clear': ['清空记录', 'Clear activity'],
            'activity.clearConfirm': ['清空本机活动记录？此操作无法撤销。', 'Clear local activity history? This cannot be undone.'],
            'activity.cleared': ['活动记录已清空', 'Activity cleared'],
            'activity.failed': ['活动记录操作失败，请重试', 'Could not update activity. Try again.'],
            'activity.category': ['活动类型', 'Activity type'],
            'activity.status': ['活动结果', 'Result'],
            'activity.all': ['全部', 'All'],
            'activity.account': ['账号', 'Accounts'],
            'activity.models': ['模型', 'Models'],
            'activity.checkin': ['签到', 'Check-in'],
            'activity.system': ['系统', 'System'],
            'activity.success': ['成功', 'Succeeded'],
            'activity.warning': ['部分异常', 'With issues'],
            'activity.error': ['失败', 'Failed'],
            'activity.empty': ['暂无活动记录，后续操作会显示在这里。', 'No activity yet. Future operations will appear here.'],
            'activity.noMatch': ['没有符合筛选条件的记录', 'No matching activity'],
            'activity.count': ['显示 {shown} / {total} 条', 'Showing {shown} of {total}'],
            'activity.unknown': ['插件活动', 'Plugin activity'],
            'activity.action.account.add': ['添加账号', 'Account added'],
            'activity.action.account.update': ['更新账号凭证', 'Account credentials updated'],
            'activity.action.account.import': ['导入账号', 'Accounts imported'],
            'activity.action.account.remove': ['移除账号', 'Account removed'],
            'activity.action.account.activate': ['切换账号', 'Account switched'],
            'activity.action.account.rename': ['修改账号名', 'Account renamed'],
            'activity.action.account.export': ['导出账号', 'Accounts exported'],
            'activity.action.account.check': ['检查账号状态', 'Account health checked'],
            'activity.action.credentials.save': ['保存账号凭证', 'Credentials saved'],
            'activity.action.credentials.clear': ['清除账号凭证', 'Credentials cleared'],
            'activity.action.models.save': ['保存模型配置', 'Model settings saved'],
            'activity.action.models.test': ['测试模型', 'Model tested'],
            'activity.action.models.request': ['模型调用异常', 'Model request failed'],
            'activity.action.settings.save': ['保存偏好设置', 'Preferences saved'],
            'activity.action.checkin.enable': ['开启每天自动签到', 'Automatic check-in enabled'],
            'activity.action.checkin.disable': ['关闭每天自动签到', 'Automatic check-in disabled'],
            'activity.action.checkin.manual': ['手动签到', 'Manual check-in'],
            'activity.action.checkin.auto': ['每天自动签到', 'Automatic check-in'],
            'activity.action.catalog.update': ['模型目录已更新', 'Model catalog updated'],
            'activity.action.catalog.refresh': ['刷新模型目录', 'Model catalog refresh'],
            'activity.action.connection.test': ['测试连接', 'Connection test'],
            'activity.detail.added': ['新增 {count}', '{count} added'],
            'activity.detail.updated': ['更新 {count}', '{count} updated'],
            'activity.detail.skipped': ['跳过 {count}', '{count} skipped'],
            'activity.detail.total': ['共 {count} 个', '{count} total'],
            'activity.detail.enabled': ['启用 {count} 个模型', '{count} models enabled'],
            'activity.detail.claimed': ['{count} 个账号领取成功', '{count} accounts claimed'],
            'activity.detail.failed': ['{count} 项失败', '{count} failures'],
            'activity.detail.available': ['{count} 个可用', '{count} available'],
            'activity.detail.unavailable': ['{count} 个异常', '{count} unavailable'],
            'activity.detail.attempted': ['尝试 {count} 次', '{count} attempts'],
            'account.title': ['华为云凭证', 'Huawei Cloud credentials'],
            'account.hint': [
                '填一次永久 AK/SK 即可长期使用：插件会自动换 STS 临时令牌并在到期前续期，不需要你手动维护。不填也行——装过并登录过码道客户端的话，插件会借用它的登录态。',
                'One permanent AK/SK pair is enough: the plugin exchanges it for STS and renews before expiry. Leaving it empty also works when the CodeArts client is installed and signed in on this machine.',
            ],
            'account.ak': ['Access Key ID', 'Access Key ID'],
            'account.sk': ['Secret Access Key', 'Secret Access Key'],
            'account.placeholdersuffix': ['（要改就整对重填）', ' (re-enter the whole pair to change)'],
            'account.placeholderAk': ['粘贴 Access Key ID', 'Paste the Access Key ID'],
            'account.placeholderSk': ['粘贴 Secret Access Key', 'Paste the Secret Access Key'],
            'account.save': ['保存', 'Save'],
            'account.saving': ['保存中…', 'Saving…'],
            'account.saved': ['已保存并立即生效', 'Saved and in effect'],
            'account.saveFail': ['保存失败', 'Save failed'],
            'account.test': ['测试连接', 'Test connection'],
            'account.testing': ['测试中…', 'Testing…'],
            'account.refreshing': ['刷新中…', 'Refreshing…'],
            'account.refresh': ['刷新目录与积分', 'Refresh catalog and credit'],
            'account.needBoth': ['Access Key ID 和 Secret Access Key 都要填。', 'Both fields are required.'],
            'account.whereToGet': ['怎么拿到 AK/SK', 'Where to get an AK/SK'],
            'account.whereToGetBody': [
                '华为云控制台 → 右上角账号名 → 我的凭证 → 访问密钥 → 新增访问密钥。下载的 credentials.csv 里 Access Key Id 和 Secret Access Key 对应上面两栏（Secret 只在创建时显示一次）。不需要填 STS。',
                'Huawei Cloud console → account menu → My credentials → Access keys → Add access key. The downloaded credentials.csv holds the Access Key Id and Secret Access Key (the secret is shown once). No STS value is needed.',
            ],
            'account.sourceTitle': ['当前生效的凭证来源', 'Credential source in effect'],
            'account.sourceNone': ['尚未解析到可用凭证', 'No usable credential resolved yet'],
            'account.temporary': [
                '正在使用从码道登录态借来的临时凭证，几小时后会失效。失效后打开一次码道客户端让它刷新即可恢复；填上永久 AK/SK 可以免去这一步。',
                'Running on a temporary credential borrowed from the CodeArts client. It expires in a few hours; opening the client refreshes it. A permanent AK/SK removes this step.',
            ],
            'account.identity': ['账号', 'Account'],
            'account.credit': ['积分', 'Credits'],
            'account.creditBalance': ['剩余 {remain} / 共 {total}', '{remain} of {total} remaining'],
            'account.creditUnread': ['读不到积分（不影响对话）', 'Credits unreadable (chatting still works)'],
            'account.roles': ['企业角色', 'Enterprise roles'],
            'models.title': ['模型目录', 'Model catalog'],
            'models.pickerHint': [
                '这些模型会出现在输入框的模型选择器里，分组名是「码道 CodeArts」。若选择器里看不到，先确认本页目录不是「兜底清单」——兜底清单只在连不上网关时使用。',
                'These models appear in the composer model picker under the group 码道 CodeArts. If the picker does not show them, check this page is not on the fallback list — the fallback is only used when the gateway cannot be reached.',
            ],
            'models.hint': [
                '目录每次刷新都从网关重新读取，上游上新或调价会自动跟上；下面看到的倍率就是上游此刻给出的。',
                'The catalog is re-read from the gateway on every refresh, so new models and price changes follow automatically. The multiplier shown is the one upstream reports right now.',
            ],
            'models.refresh': ['重读模型目录', 'Reload catalog'],
            'models.source': ['来源', 'Source'],
            'models.sourceGateway': ['上游网关', 'Upstream gateway'],
            'models.sourceCache': ['本地缓存', 'Local cache'],
            'models.sourceFallback': ['兜底清单（未连上网关）', 'Fallback list (gateway unreachable)'],
            'models.refreshedAt': ['上次刷新', 'Last refreshed'],
            'models.refreshed': ['已从上游重读模型目录', 'Catalog re-read from upstream'],
            'models.saved': ['已保存，模型选择器已更新', 'Saved; the model picker has been updated'],
            'models.savedReloadFailed': ['已保存，暂时无法重读模型目录。', 'Saved, but the catalog could not be reloaded.'],
            'models.save': ['保存模型配置', 'Save model settings'],
            'models.discard': ['放弃修改', 'Discard'],
            'models.saveFailed': ['保存失败', 'Save failed'],
            'models.dirty': ['未保存', 'unsaved'],
            'models.images': ['图片', 'Image'],
            'models.allowOff': ['可关闭思考', 'Can disable'],
            'models.effort': ['默认推理强度', 'Default reasoning'],
            'models.footnote': [
                '只列上游接口明确公布的模型能力；勾选的模型才会出现在模型选择器里。',
                'Only capabilities the upstream interface publishes are shown; a model appears in the picker only while it is ticked.',
            ],
            'models.empty': [
                '上游没有返回任何模型。先确认凭证可用，再重读目录。',
                'Upstream returned no models. Check the credential, then reload the catalog.',
            ],
            'models.refreshFailed': ['刷新失败', 'Refresh failed'],
            'models.count': ['个数', 'Count'],
            'models.colContext': ['上下文', 'Context'],
            'models.colOutput': ['输出上限', 'Output cap'],
            'diag.title': ['诊断', 'Diagnostics'],
            'diag.provider': ['Provider 路由', 'Provider route'],
            'diag.gateway': ['网关', 'Gateway'],
            'diag.credentialPath': ['凭证文件', 'Credential file'],
            'diag.catalogError': ['目录错误', 'Catalog error'],
            'diag.credentialError': ['凭证错误', 'Credential error'],
            'diag.reportTitle': ['脱敏诊断 JSON', 'Redacted diagnostics JSON'],
            'diag.reportHint': [
                '仅包含状态、来源类型和数量等诊断字段。',
                'Includes diagnostic fields such as status, source type, and counts.',
            ],
            'diag.none': ['（无）', '(none)'],
            'diag.configSchema': ['Config schema（模型页显示卡片的前提）', 'Config schema (required for the model card)'],
            'diag.schemaMissing': ['缺失（模型页不会显示本插件的卡片）', 'missing (the model page will not show this provider)'],
            'diag.gatewayDefault': ['默认（cn-north-4）', 'Default (cn-north-4)'],
            'common.loading': ['加载中…', 'Loading…'],
            'common.retry': ['重试', 'Retry'],
            'common.retryHint': [
                '读不到宿主的这条路由，可能插件刚装好还没挂上。',
                'Could not reach this plugin\'s Host route; it may not be mounted yet.',
            ],
            'pool.title': ['账号池', 'Accounts'],
            'pool.expiring': ['{amount} 积分即将到期', '{amount} credits expiring'],
            'pool.expiringHint': [
                '上游会报告有多少积分将要过期，但不下发具体到期时间，所以这里只显示金额。',
                'The upstream reports how many credits are expiring but never when, so only the amount is shown.',
            ],
            'pool.colAccount': ['账号', 'Account'],
            'pool.colCredits': ['积分', 'Credits'],
            'pool.colCheckin': ['签到', 'Check-in'],
            'pool.current': ['当前', 'Current'],
            'pool.checkAll': ['检查全部账号', 'Check all accounts'],
            'pool.checkAllLoading': ['检查中…', 'Checking…'],
            'pool.checkAllResult': ['检查完成：{total} 个账号，{available} 个可用，{unavailable} 个异常', 'Checked {total} accounts: {available} available, {unavailable} with issues'],
            'pool.switching': ['正在切换…', 'Switching…'],
            'pool.switched': ['已切换到「{account}」', 'Switched to {account}'],
            'pool.switchFailed': ['切换到「{account}」失败：{error}', 'Could not switch to {account}: {error}'],
            'pool.activate': ['切换', 'Switch'],
            'pool.editName': ['修改名称', 'Edit name'],
            'pool.namePlaceholder': ['账号名称', 'Account name'],
            'pool.saveName': ['保存', 'Save'],
            'pool.savingName': ['保存中…', 'Saving…'],
            'pool.cancelName': ['取消', 'Cancel'],
            'pool.nameSaved': ['账号名称已更新', 'Account name updated'],
            'pool.nameSaveFailed': ['修改账号名称失败', 'Could not update account name'],
            'pool.remove': ['移除', 'Remove'],
            'pool.removeConfirm': [
                '移除这个账号？它保存的 AK/SK 会从本机删除。',
                'Remove this account? Its saved AK/SK is deleted from this machine.',
            ],
            'pool.empty': [
                '还没有账号。在下面填一对 AK/SK，或者从华为云导出的 credentials.csv 导入。',
                'No accounts yet. Add an AK/SK pair below, or import the credentials.csv exported from the Huawei Cloud console.',
            ],
            'pool.addTitle': ['添加账号', 'Add an account'],
            'pool.add': ['添加', 'Add'],
            'pool.importTitle': ['导入', 'Import'],
            'pool.importPlaceholder': ['AK,SK（每行一对）', 'AK,SK (one pair per line)'],
            'pool.import': ['导入', 'Import'],
            'pool.importResult': [
                '导入完成：新增 {added}，更新 {updated}，跳过 {skipped}',
                'Imported: {added} added, {updated} updated, {skipped} skipped',
            ],
            'pool.importEmpty': ['没有认出任何 AK/SK 对。', 'No AK/SK pair recognised.'],
            'pool.export': ['导出', 'Export'],
            'pool.exporting': ['导出中…', 'Exporting…'],
            'pool.exportHint': [
                '导出的内容含明文密钥，只贴到你自己信任的地方。',
                'The export contains plain-text keys — only paste it somewhere you trust.',
            ],
            'pool.exported': ['已导出文件 {name}', 'Saved {name}'],
            'pool.importHint': [
                '选一个华为云 credentials.csv、每行 AK,SK 的文本、或本插件导出的 JSON。选完会先显示预览，确认后再写入。',
                'Pick a Huawei Cloud credentials.csv, a text file with one AK,SK per line, or JSON exported by this plugin. You see a preview before anything is written.',
            ],
            'pool.checkinPending': ['待签', 'Due'],
            'pool.added': ['已添加账号', 'Account added'],
            'pool.updated': ['已更新该账号的密钥', 'That account was updated'],
            'pool.importing': ['导入中…', 'Importing…'],
            'pool.previewTotal': ['将导入以下 {count} 个账号，确认后写入：', 'The following {count} accounts will be imported after confirmation:'],
            'pool.importConfirm': ['导入 {count} 个', 'Import {count}'],
            'pool.cancel': ['取消', 'Cancel'],
            'pool.exportFailed': ['导出失败', 'Export failed'],
            'pool.importShow': ['批量导入', 'Bulk import'],
            'pool.importHide': ['收起批量导入', 'Hide bulk import'],
            'pool.checkinClaim': ['签到', 'Check in'],
            'pool.checkinDone': ['今日已签', 'Checked in'],
            'pool.checkinUnavailable': ['不可领取', 'Unavailable'],
            'pool.checkinNone': ['无活动', 'No campaign'],
            'pool.checkinFailedRead': ['读取失败', 'Read failed'],
            'pool.checkinUnknown': ['未读取', 'Not read'],
            'pool.checkinDetails': ['查看{name}的签到状态', 'View check-in status for {name}'],
            'pool.checkin.in_progress': ['签到处理中', 'Claim in progress'],
            'pool.checkin.cooling': ['等待重试', 'Waiting to retry'],
            'pool.checkin.ready': ['可重试', 'Ready to retry'],
            'pool.checkin.exhausted': ['已达今日上限', 'Daily retry limit reached'],
            'pool.checkin.skipped': ['已跳过', 'Skipped'],
            'pool.checkinAttempts': ['已尝试 {count}/{max} 次', '{count}/{max} attempts'],
            'pool.checkinRetryAt': ['下次可重试：{time}', 'Next retry: {time}'],
            'pool.checkinAll': ['一键签到', 'Check in now'],
            'pool.checkinAllHint': ['立刻为所有可签到账号领取一次', 'Claim once for each eligible account'],
            'pool.dailyCheckin': ['每天自动签到', 'Automatic daily check-in'],
            'pool.dailyCheckinHint': [
                '插件运行期间每天为所有账号领取每日签到；其他福利需手动一键领取。',
                'Claims daily check-ins for all accounts while the plugin is running. Claim other rewards manually.',
            ],
            'pool.dailyCheckinSaving': ['正在保存…', 'Saving…'],
            'pool.dailyCheckinFailed': ['保存自动签到设置失败', 'Could not save automatic check-in'],
            'pool.checkinClaiming': ['签到中…', 'Claiming…'],
            'pool.checkinNoneToday': ['今天已没有可领取的签到', 'Nothing left to claim today'],
            'pool.checkinResult': ['{claimed} 个账号已签到，{failed} 个失败', '{claimed} claimed, {failed} failed'],
            'pool.checkinFailed': ['签到失败', 'Check-in failed'],
            'pool.checkinPerCampaign': ['已签 {done}/{total}', '{done}/{total} claimed'],
            'pool.checkinAuto': ['系统自动发放', 'granted automatically'],
            'pool.checkinAlreadyClaimed': ['已领取', 'already claimed'],
            'pool.checkinNeedsCondition': ['需先满足条件', 'needs a prerequisite'],
            'chip.loading': ['读取中…', 'Reading…'],
            'chip.credits': ['积分', 'credits'],
            'chip.panelTitle': ['码道账号与积分', 'CodeArts accounts and credits'],
            'chip.refreshHint': ['重新读取所有账号的积分', 'Re-read every account\'s credits'],
            'chip.settings': ['设置', 'Settings'],
            'chip.switchTo': ['切换到 {account}', 'Switch to {account}'],
            'chip.current': ['当前选用', 'In use'],
            'chip.refresh': ['刷新', 'Refresh'],
            'chip.dataSource': ['额度数据来自华为云码道', 'Credit data from Huawei Cloud CodeArts'],
            'chip.updatedAt': ['更新于 {time}', 'Updated {time}'],
            'chip.noCredential': ['未配置凭证', 'No credentials'],
            'chip.noCredentialHint': [
                '还没有可用的码道凭证。到「设置 → 码道」填 AK/SK，或登录码道客户端。',
                'No usable 码道 credential yet. Add an AK/SK in Settings → 码道, or sign in to the CodeArts client.',
            ],
        };
        /**
         * Resolve a string for the active locale.
         *
         * Read from `document.documentElement.lang` rather than the Host's locale
         * service: this module renders inside the same document, and reading the
         * attribute avoids depending on a service whose signature may change.
         */
        /** Whether the surrounding document is in Chinese. */
        function isChinese() {
            const lang = ((typeof document !== 'undefined' && document.documentElement.lang) ||
                (typeof navigator !== 'undefined' && navigator.language) ||
                'en').toLowerCase();
            return lang.startsWith('zh');
        }
        function t(key) {
            const entry = STRINGS[key];
            if (!entry)
                return key;
            return isChinese() ? entry[0] : entry[1];
        }
        /** Fetch one plugin route, tolerating a non-JSON answer. */
        async function getRoute(path, options = {}) {
            const response = await fetch(`${ROUTE}${path}`, { ...options, headers: { accept: 'application/json' } });
            const text = await response.text();
            try {
                const payload = JSON.parse(text);
                if (!response.ok)
                    throw new Error(payload.error ?? `${path}: HTTP ${response.status}`);
                return payload;
            }
            catch (error) {
                if (error instanceof SyntaxError)
                    throw new Error(`${path}: ${response.status} ${text.slice(0, 120)}`);
                throw error;
            }
        }
        /** POST JSON to one plugin route. */
        async function postRoute(path, body, options = {}) {
            const response = await fetch(`${ROUTE}${path}`, {
                ...options,
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify(body ?? {}),
            });
            const text = await response.text();
            try {
                const payload = JSON.parse(text);
                if (!response.ok)
                    throw new Error(payload.error ?? `${path}: HTTP ${response.status}`);
                return payload;
            }
            catch (error) {
                if (error instanceof SyntaxError)
                    throw new Error(`${path}: ${response.status} ${text.slice(0, 120)}`);
                throw error;
            }
        }
        function promoColorStyle(value) {
            if (typeof value !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value))
                return undefined;
            const color = value.length === 4 ? `#${[...value.slice(1)].map((digit) => `${digit}${digit}`).join('')}` : value;
            return { color, borderColor: color, backgroundColor: `${color}18` };
        }
        /** The picker and settings page read this same local view of the catalog. */
        let promoCatalogCache = null;
        let promoCatalogCacheAt = 0;
        let promoCatalogRequest = null;
        async function loadPromoCatalog(force = false) {
            if (!force && promoCatalogCache && Date.now() - promoCatalogCacheAt < 60000)
                return promoCatalogCache;
            if (promoCatalogRequest)
                return promoCatalogRequest;
            promoCatalogRequest = getRoute('/models').then((response) => {
                promoCatalogCache = new Map((response.models ?? []).map((model) => [model.id, model.promo ?? null]));
                promoCatalogCacheAt = Date.now();
                return promoCatalogCache;
            }).finally(() => { promoCatalogRequest = null; });
            return promoCatalogRequest;
        }
        function ModelPromoLabel({ provider, model, placement, selected }) {
            const [promo, setPromo] = useState(null);
            useEffect(() => {
                let live = true;
                const update = async (force = false) => {
                    if (!selected || provider?.id !== PROVIDER_ID || !model?.id) {
                        setPromo(null);
                        return;
                    }
                    try {
                        const promotions = await loadPromoCatalog(force);
                        if (live)
                            setPromo(promotions.get(model.id) ?? null);
                    }
                    catch {
                        if (live)
                            setPromo(null);
                    }
                };
                void update();
                const timer = setInterval(() => void update(true), 60000);
                return () => { live = false; clearInterval(timer); };
            }, [provider?.id, model?.id, selected]);
            const isCodearts = provider?.id === PROVIDER_ID;
            const providerBadge = isCodearts ? null : model?.badge;
            const badgeTextValue = providerBadge?.text;
            const badgeText = typeof badgeTextValue === 'string'
                ? badgeTextValue
                : badgeTextValue && (badgeTextValue[isChinese() ? 'zh' : 'en'] ?? badgeTextValue.en ?? badgeTextValue.zh) || '';
            const providerBadgeNode = providerBadge && badgeText
                ? h('span', { className: `dca-picker-badge dca-picker-badge-${providerBadge.tone ?? 'info'}`, title: badgeText, 'aria-label': badgeText }, badgeText)
                : null;
            const promoText = promo
                ? placement === 'option' || placement === 'menu'
                    ? (isChinese() ? promo.shortLabel : promo.shortLabelEn) || promo.shortLabel || promo.label
                    : (isChinese() ? promo.label : promo.labelEn) || promo.label
                : '';
            const promoTitle = promo?.tooltip?.[isChinese() ? 'zh' : 'en'] || promo?.tooltip?.zh || promo?.tooltip?.en || promoText;
            const promoNode = promo && promoText
                ? h('span', {
                    className: 'dca-picker-promo',
                    style: promoColorStyle(promo.color),
                    title: promoTitle,
                    role: 'img',
                    'aria-label': promoText,
                }, promoText)
                : null;
            return h('span', { className: 'dca-picker-model-label', title: provider?.name }, placement === 'trigger' ? providerBadgeNode : null, model?.name ?? model?.id ?? '', promoNode, placement !== 'trigger' ? providerBadgeNode : null);
        }
        /** Format an epoch-ms instant in the browser's own zone. */
        function formatTime(ms) {
            if (!ms)
                return '—';
            try {
                return new Date(ms).toLocaleString();
            }
            catch {
                return String(ms);
            }
        }
        /** Relative labels stay short; the full local timestamp remains in the title. */
        function relativeTime(ms, now = Date.now()) {
            if (!Number.isFinite(ms) || ms <= 0)
                return '—';
            const minutes = Math.floor(Math.max(0, now - ms) / 60000);
            if (minutes < 1)
                return t('time.justNow');
            if (minutes < 60)
                return t('time.minutesAgo').replace('{count}', minutes);
            if (minutes < 1440)
                return t('time.hoursAgo').replace('{count}', Math.floor(minutes / 60));
            return t('time.daysAgo').replace('{count}', Math.floor(minutes / 1440));
        }
        /** Keep only the last successful value for the same credential identity. */
        function keepCredit(previous, next) {
            if (!next)
                return next;
            if (next.credit && Number.isFinite(next.credit.remain)) {
                return { ...next, creditCheckedAt: next.creditCheckedAt ?? Date.now(), creditStale: false };
            }
            const identity = (value) => value?.creditIdentity ?? value?.id ?? value?.accountId ?? value?.source;
            const key = identity(next);
            if (key && key === identity(previous) && previous.credit) {
                return { ...next, credit: previous.credit, creditCheckedAt: previous.creditCheckedAt, creditStale: true };
            }
            return { ...next, credit: null, creditCheckedAt: null, creditStale: false };
        }
        function mergeCredits(path, previous, next) {
            if (path === '/account')
                return keepCredit(previous, next);
            if (path === '/accounts') {
                const old = new Map((previous?.accounts ?? []).map((account) => [account.id, account]));
                return { ...next, accounts: (next.accounts ?? []).map((account) => keepCredit(old.get(account.id), account)) };
            }
            return next;
        }
        function staleCredits(path, previous) {
            if (!previous)
                return previous;
            if (path === '/account')
                return { ...previous, creditStale: !!previous.credit };
            if (path === '/accounts')
                return { ...previous, accounts: previous.accounts.map((account) => ({ ...account, creditStale: !!account.credit })) };
            return previous;
        }
        function CreditStatus({ account, now = Date.now() }) {
            if (!account?.creditStale)
                return null;
            return h('span', { className: 'dca-credit-status', title: t('credit.refreshFailed') }, t('credit.lastResult'), account.creditCheckedAt ? h('time', { dateTime: new Date(account.creditCheckedAt).toISOString(), title: `${t('credit.updated')} ${formatTime(account.creditCheckedAt)}` }, ` · ${relativeTime(account.creditCheckedAt, now)}`) : null);
        }
        /**
         * Render a credit balance.
         *
         * One format string per locale instead of gluing a translated noun between
         * two numbers: word order differs by language, and the previous shape
         * produced "7425.22 剩余 / 7600 共" in Chinese and "7425.22 remaining /
         * 7600 of" in English. Grouping separators keep five-figure balances
         * readable at a glance.
         */
        function formatBalance(credit) {
            if (!credit)
                return '';
            const remain = Number(credit.remain ?? 0).toLocaleString();
            const total = Number(credit.total ?? 0).toLocaleString();
            return t('account.creditBalance').replace('{remain}', remain).replace('{total}', total);
        }
        /** Compact a token count: 1048576 -> "1M". */
        function formatTokens(value) {
            if (typeof value !== 'number' || value <= 0)
                return '—';
            if (value >= 1_000_000)
                return `${Math.round(value / 100_000) / 10}M`;
            if (value >= 1000)
                return `${Math.round(value / 100) / 10}K`;
            return String(value);
        }
        /**
         * The plugin's stylesheet.
         *
         * The layout rules for the card, the section tabs, the account table and the
         * model rows are taken from dsh-connect-workbuddy (MIT, Copyright (c) 2026
         * LaoDing, https://github.com/dingminhua/dsh-connect-workbuddy) so that the
         * two connector cards read as siblings in the same settings panel. Class
         * names are this plugin's own (`dca-` prefix); the declarations, the values
         * and the reasoning behind them are that project's.
         *
         * Shipped through the Client `styles` builtin rather than as inline style
         * objects: the Client contract cannot import the design system, so the
         * design system is reproduced here in CSS. Inline styles cannot express
         * `:hover`, `:focus-visible`, `:has()` or media queries, which is exactly
         * the feedback a control needs to feel like part of the shell.
         *
         * Every colour is a theme token with a literal fallback, so the page also
         * survives a host that renames one.
         */
        const CSS = `
/* The app ships no global reset, so a padded, bordered element with width:100%
   overflows its container by exactly its padding plus border. Every box here
   opts in explicitly. */
.dca-page,.dca-page *{box-sizing:border-box}

/* ---- shared shell ------------------------------------------------------ */
.dca-page,.dca-chip{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.dca-settings{container:dca-settings / inline-size;width:100%;min-width:0;max-width:100%}
.dca-page{min-width:0;max-width:100%;display:flex;flex-direction:column;gap:18px;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;line-height:1.6}
.dca-head{display:flex;flex-direction:column;gap:4px}
.dca-title{margin:0;font-size:16px;font-weight:500;line-height:24px}
.dca-hint{margin:0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dca-brand{display:flex;align-items:center;justify-content:space-between;gap:18px;min-width:0;padding:8px 0 10px}
.dca-brand-main{display:flex;align-items:center;gap:18px;min-width:0}
.dca-brand-icon{display:block;width:72px;height:72px;flex:none;object-fit:cover;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:16px}
.dca-brand-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.dca-brand-title{margin:0;font-size:20px;font-weight:650;line-height:1.4;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-brand-subtitle{margin:0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dca-brand-actions{display:flex;align-items:center;gap:20px;flex:none}
.dca-brand-encourage{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-brand-primary,#5686fe);font-size:12px;font-weight:500;text-decoration:none;white-space:nowrap}
.dca-brand-encourage:hover{text-decoration:underline}
.dca-brand-star{font-size:14px;line-height:1;color:#f5b942}
.dca-brand-version{padding:3px 10px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px;color:var(--dsw-alias-label-secondary,#b6b8be);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:18px;white-space:nowrap}
.dca-card{
  box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:12px;background:var(--dsw-alias-bg-layer-3,#202126);
  padding:14px 16px;display:flex;flex-direction:column;gap:12px;
}

.dca-pool-member{flex:none;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe);cursor:pointer}
.dca-pool-member:disabled{cursor:default}
.dca-pool-auto-control{display:flex;align-items:center;gap:8px;font-size:12px}
.dca-pool-member-count{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary,#999)}
.dca-auth-methods{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dca-auth-methods .dca-btn-xs[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary,#5686fe);color:var(--dsw-alias-brand-primary,#5686fe);background:rgba(86,134,254,.08)}
.dca-auth-pending{display:flex;flex-direction:column;gap:12px}
.dca-link{color:var(--dsw-alias-brand-primary,#5686fe);font-size:12px;line-height:18px;text-decoration:underline;overflow-wrap:anywhere}
.dca-test-panel{margin-inline-start:22px;border-top:1px solid var(--dsw-alias-border-l2,#36373b);padding-top:12px;display:flex;flex-direction:column;gap:12px;min-width:0}
.dca-test-item{display:flex;align-items:flex-start;gap:8px;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#2c2d31);font-size:12px}
.dca-test-item input{flex:none;margin-top:3px;width:14px;height:14px;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dca-test-item-main{flex:1;min-width:0}.dca-test-item-reason{font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary,#b6b8be);overflow-wrap:anywhere;margin-top:4px}
.dca-test-status{font-size:11px;white-space:nowrap}.dca-test-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.dca-catalog-changes{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px;padding:10px 12px}
.dca-catalog-change{font-size:12px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);overflow-wrap:anywhere}
.dca-checkin-details{font-size:12px}.dca-checkin-detail-item{border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);padding-top:9px;display:flex;flex-direction:column;gap:4px}
@container dca-settings (max-width:420px){.dca-test-panel{margin-inline-start:0}.dca-test-status{white-space:normal;max-width:90px}}

/* ---- account pool rows ------------------------------------------------
   One row per account, two lines each: identity on the first, what the account
   can do right now on the second. The reference lays its pool out this way, so
   a long account name never pushes the figures out of alignment. */
.dca-pool-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.dca-pool-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dca-pool-card-title{margin:0;font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-pool-actions-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dca-pool-modebar{display:flex;flex-direction:column;padding:12px 14px;gap:8px;border:1px solid rgba(86,134,254,.36);border-radius:12px;background:linear-gradient(180deg,rgba(86,134,254,.10),rgba(86,134,254,.02)),var(--dsw-alias-bg-layer-2,#24262c)}
.dca-pool-modebar-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dca-pool-modebar-label{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-pool-modebar-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-pool-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dca-account-tools{display:flex;flex-direction:column;gap:10px}
.dca-account-tools-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px dashed var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;padding:6px 10px}
.dca-add-tools:not([open]){display:none}
.dca-add-tools>summary{display:none}
.dca-switch{
  appearance:none;position:relative;flex:none;width:38px;height:22px;margin:0;padding:0;
  border:0;border-radius:999px;background:var(--dsw-alias-border-l2,#3a3d45);cursor:pointer;
  transition:background .18s;
}
.dca-switch::after{
  content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;
  border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);
  transition:transform .18s;
}
.dca-switch-on{background:var(--dsw-alias-brand-primary,#5686fe)}
.dca-switch-on::after{transform:translateX(16px)}
.dca-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dca-switch:disabled{cursor:default;opacity:.4}
.dca-pool-account-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.dca-pool-account-name{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.dca-account-name-dialog{
  box-sizing:border-box;width:400px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);
  padding:24px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:12px;
  background:var(--dsw-alias-bg-overlay,#26282e);color:var(--dsw-alias-label-primary,#e6e6e6);
  box-shadow:0 16px 48px rgba(0,0,0,.24);font:inherit;
}
.dca-account-name-dialog::backdrop{background:rgba(0,0,0,.45)}
.dca-account-name-form{display:flex;flex-direction:column;gap:20px}
.dca-account-name-title{margin:0;font-size:16px;line-height:24px;font-weight:600}
.dca-account-name-field{display:flex;flex-direction:column;gap:8px;font-size:13px}
.dca-account-name-dialog .dca-account-name-input{box-sizing:border-box;width:100%;min-width:0;font-family:inherit}
.dca-account-name-actions{display:flex;justify-content:flex-end;gap:8px}
.dca-pool-switching{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-pool-probe{
  grid-area:probe;
  display:flex;align-items:center;gap:7px 12px;flex-wrap:wrap;
  font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);
  min-width:0;overflow-wrap:anywhere;
}
/* The check-in status spans both text rows of its column: a "1/2 个活动已签"
   line would otherwise sit on the probe row while its header sits on the name
   row. */
.dca-pool-probe-cell{grid-area:checkin;min-width:0;align-self:center;justify-self:start;text-align:left}
.dca-checkin-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border:1px solid transparent;border-radius:999px;font-size:12px;line-height:18px;font-weight:500;white-space:nowrap}
.dca-checkin-done{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:rgba(63,185,80,.3);background:rgba(63,185,80,.08)}
.dca-checkin-pending,.dca-checkin-progress{color:var(--dsw-alias-state-warn-primary,#e8b34b);border-color:rgba(210,153,34,.34);background:rgba(210,153,34,.08)}
.dca-checkin-error{color:var(--dsw-alias-state-error-primary,#e5534b);border-color:rgba(229,83,75,.3);background:rgba(229,83,75,.08)}
.dca-checkin-none,.dca-checkin-unknown{color:var(--dsw-alias-label-secondary,#b6b8be);border-color:var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-1,#1c1d21)}
.dca-pool-probe-main{
  display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;
  font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);
  min-width:0;overflow-wrap:anywhere;
}
.dca-checkin-details{max-width:100%}
.dca-checkin-details>summary{display:list-item;cursor:pointer}
.dca-checkin-details>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dca-checkin-details-body{max-width:260px;font-size:11px;line-height:17px;white-space:pre-line;overflow-wrap:anywhere;margin-top:6px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dca-pool-credits-row{
  grid-area:credits;align-self:center;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:flex-end;gap:0 6px;
  justify-self:end;text-align:right;font-variant-numeric:tabular-nums;
  display:flex;flex-direction:row;flex-wrap:wrap;align-items:baseline;
  justify-content:flex-end;gap:2px 6px;min-width:0;
  justify-self:end;text-align:right;font-variant-numeric:tabular-nums;
}
.dca-pool-credit-label{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary,#999)}
/* The chip gets its own line rather than sharing the amount's, so the figures
   stay flush right. */
.dca-pool-credits-row .dca-tag-row{
  /* Forced onto its own line: flex-wrap alone only wraps when the row is full,
     and a short balance left the chip sitting beside it, which moved the number
     off the header's edge. */
  flex:0 0 100%;display:flex;justify-content:flex-end;margin-top:2px;
}
/* A small state chip on the name line, and a filled pill for "current". */
.dca-pool-tag{
  flex:none;padding:1px 7px;border-radius:6px;
  background:var(--dsw-alias-bg-layer-3,#2a2c33);
  font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999);
}
.dca-badge{
  flex:none;padding:2px 9px;border-radius:999px;
  font-size:12px;line-height:18px;font-weight:500;
  color:var(--dsw-alias-brand-primary,#5686fe);
  background:rgba(86,134,254,.12);
  border:1px solid rgba(86,134,254,.32);
}

/* ---- switch row -------------------------------------------------------
   The platform checkbox, sized and drawn by the engine via accent-color. The
   reference never paints its own toggle: that is what makes the box match the
   reader's OS instead of looking like a painted square. */
/* The file input is visually hidden, not display:none: a display:none input
   cannot be opened by script in every engine, and this one is clicked by the
   button above it. */
.dca-file-input{
  position:absolute;width:1px;height:1px;padding:0;margin:-1px;
  overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;
}
.dca-transfer-dialog{
  margin-top:8px;padding:10px 12px;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  border-radius:10px;background:var(--dsw-alias-bg-secondary,transparent);
}
.dca-transfer-list{
  list-style:none;margin:0 0 8px;padding:0;
  max-height:180px;overflow-y:auto;
}
.dca-transfer-list li{
  font-size:12px;color:var(--dsw-alias-label-primary,#e8e9ed);
  padding:2px 0;overflow-wrap:anywhere;
}
.dca-transfer-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
/* ---- model rows -------------------------------------------------------
   Line one: enable box, name, ratio on the left; image/thinking flags on
   the right. Line two: facts, indented to the name (22px = the box plus its
   8px gap) so the two lines read as one block. */
.dca-model-head{
  display:flex;align-items:center;justify-content:space-between;
  flex-wrap:wrap;gap:12px;row-gap:8px;min-width:0;
}
.dca-model-controls{
  display:flex;align-items:center;flex-wrap:wrap;
  gap:8px;row-gap:6px;min-width:0;flex:none;margin-inline-start:auto;
}
.dca-model-details{
  display:flex;align-items:center;justify-content:space-between;
  gap:12px;min-width:0;padding-inline-start:22px;
}
.dca-model-check{
  margin:0;flex:none;width:16px;height:16px;
  accent-color:var(--dsw-alias-brand-primary,#5686fe);
}
.dca-model-ratio{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;font-weight:400;line-height:16px;flex:none}
.dca-model-flag{
  display:inline-flex;align-items:center;gap:5px;flex:none;
  font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-secondary,#c6c9d0);
  padding:2px 6px;border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:6px;background:var(--dsw-alias-bg-layer-1,#1c1d21);
  cursor:pointer;transition:border-color .15s,background .15s;
}
.dca-model-flag:hover:not(:has(input:disabled)){
  border-color:var(--dsw-alias-label-dimmed,#777);
}
.dca-model-flag input[type="checkbox"]{
  margin:0;width:13px;height:13px;flex:none;
  accent-color:var(--dsw-alias-brand-primary,#5686fe);cursor:pointer;
}
.dca-model-flag input[type="checkbox"]:disabled{cursor:default;opacity:.6}
.dca-model-flag-on{
  background:rgba(86,134,254,.08);
  color:var(--dsw-alias-brand-primary,#5686fe);
}
.dca-card-plain{border-color:transparent;background:transparent;padding:0}
.dca-card-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
.dca-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dca-fields{display:flex;gap:8px;flex-wrap:wrap}
/* Every field grows equally and may shrink: a fixed 220px basis forced the row to
   wrap on a narrow card even when the inputs would have fitted. */
.dca-fields .dca-input{flex:1 1 160px;min-width:120px}
.dca-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#999);line-height:18px}
.dca-input{
  box-sizing:border-box;width:100%;
  font-size:12px;line-height:20px;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  padding:4px 8px;border-radius:6px;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-l1,transparent);
  color:var(--dsw-alias-label-primary,#e8e9ed);
  transition:border-color .15s;
}
.dca-input:hover{border-color:var(--dsw-alias-label-dimmed,#777)}
.dca-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px;border-color:var(--dsw-alias-brand-primary,#5686fe)}

/* ---- buttons -----------------------------------------------------------
   A shared base plus one modifier per weight, so a row of buttons has one
   height, one radius and one transition instead of three copies. */
.dca-btn{
  box-sizing:border-box;appearance:none;font:inherit;font-size:12px;line-height:20px;
  padding:5px 14px;border-radius:8px;min-height:32px;font-weight:500;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-layer-2,#232529);
  color:var(--dsw-alias-label-primary,#e6e6e6);
  transition:background .15s,border-color .15s,opacity .15s;
  white-space:nowrap;
}
.dca-btn:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dca-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dca-btn:disabled{opacity:.55;cursor:default}
.dca-btn-primary{
  border-color:transparent;
  /* An INVERTED surface, not a brand fill — the reference's primary is
     label-primary on bg-layer-3, two tokens that are opposite by definition in
     every theme, so the label can never vanish into its own background. */
  background:var(--dsw-alias-label-primary,#e6e6e6);
  color:var(--dsw-alias-bg-layer-3,#2a2c33);
  font-weight:600;
}
.dca-btn-primary:hover:not(:disabled){opacity:.9}
/* If a host omits bg-base, the fallback must follow the theme too, or the
   light theme turns this into dark-on-dark. Inert when the token exists. */
@media (prefers-color-scheme: light){
  .dca-btn-primary{color:var(--dsw-alias-bg-base,#fff)}
}
.dca-btn-quiet{background:transparent;border-color:transparent;color:var(--dsw-alias-label-tertiary,#999)}
.dca-btn-quiet:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}

/* ---- tabs -------------------------------------------------------------
   A TABS STRIP pinned above scrolling content, matched to the reference: 7px
   11px tabs with a 2px transparent bottom border that the active tab fills with
   the accent, a hairline rule under the strip, and sticky positioning so the
   labels stay put while the panel scrolls. The opaque background is
   load-bearing — without it rows slide under the strip and show through the
   gaps between labels. (An earlier revision drew card-shaped cells here; the
   reference does not, and at four sections the cards read as buttons.) */
.dca-tabs{
  position:sticky;top:-1px;z-index:2;
  display:flex;align-items:stretch;gap:2px;margin:0;max-width:100%;overflow-x:auto;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  background:var(--dsw-alias-bg-layer-1,#17181b);
}
.dca-tab{
  appearance:none;font:inherit;cursor:pointer;border:0;background:transparent;
  padding:7px 11px;margin-bottom:-1px;
  border-bottom:2px solid transparent;
  color:var(--dsw-alias-label-tertiary,#999);
  font-size:13px;font-weight:600;line-height:20px;white-space:nowrap;
  transition:color .15s,border-color .15s;
}
.dca-tab:hover:not(.dca-tab-on){color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dca-tab-on{
  color:var(--dsw-alias-label-primary,#e6e6e6);
  border-bottom-color:var(--dsw-alias-brand-primary,#5686fe);
}
.dca-tab-content{display:inline-flex;align-items:center;gap:10px}
.dca-tab-icon{display:block;width:18px;height:18px;flex:none;color:currentColor}
.dca-tab-count{font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary,#999);font-variant-numeric:tabular-nums}
.dca-picker-model-label{display:inline-flex;align-items:center;gap:4px;min-width:0}
.dca-picker-promo{display:inline-flex;align-items:center;flex:none;padding:0 6px;border:1px solid currentColor;border-radius:999px;font-size:10px;line-height:15px;white-space:nowrap}

/* ---- data table -------------------------------------------------------
   Tabular figures so the multiplier column lines up digit for digit. */
/* Model rows are CARDS, not table rows — the reference lists models this way and
   a settings column cannot hold six nowrap columns. Each row is a surface on
   bg-layer-2, its facts on one 11px meta line, exactly like the reference. */
/* One bordered box; its first and last rows receive their own corner radii so
   contextual row menus can extend beyond the table without being clipped. */
.dca-model-page{min-height:100%;padding-bottom:60px;gap:12px}
.dca-models{
  display:flex;flex-direction:column;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:10px;overflow:hidden;
}
.dca-model{
  box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);gap:7px;
  padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#232529);
  transition:background-color .16s;
}
.dca-model + .dca-model{border-top:1px solid var(--dsw-alias-border-l2,#36373b)}
/* An unticked model stays visible but recedes: it is still a thing you can
   enable, so hiding it would make the catalog feel arbitrary. */
.dca-model-off{background:var(--dsw-alias-bg-layer-1,#1c1d21)}
/* The model panel's action bar: always present, disabled when clean. */
.dca-model-actions{
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;
  position:sticky;bottom:0;z-index:3;flex-shrink:0;
  gap:12px;row-gap:8px;
  background:var(--dsw-alias-bg-layer-1,#17181b);
  box-shadow:0 -6px 16px rgba(0,0,0,.04);
  border-top:1px solid var(--dsw-alias-border-l2,#36373b);
  padding:12px 0;
}
.dca-model-actions-buttons{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.dca-dirty{
  margin-left:8px;padding:0 6px;border-radius:6px;
  font-size:10px;line-height:16px;font-weight:600;
  color:var(--dsw-alias-state-warn-primary,#e8b34b);
  border:1px solid currentColor;
}
.dca-model-controls label{cursor:pointer}
.dca-model-controls input[type="checkbox"]:disabled{cursor:default}
.dca-model-name{
  display:inline-flex;align-items:center;gap:7px;flex-wrap:wrap;
  color:var(--dsw-alias-label-primary,#e6e6e6);
  font-size:13px;font-weight:500;line-height:19px;
  min-width:0;
}
.dca-model-name b{font-size:13px;font-weight:500;min-width:0;overflow-wrap:anywhere}
.dca-model-signals{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.dca-model-promo{
  display:inline-flex;align-items:center;gap:4px;flex:none;
  border:1px solid transparent;border-radius:999px;padding:1px 7px;
  font-size:10px;font-weight:500;line-height:15px;white-space:nowrap;
}
.dca-model-promo{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:rgba(63,185,80,.35);background:rgba(63,185,80,.1)}
.dca-model-promo-half{color:#ef4444;border-color:rgba(239,68,68,.38);background:rgba(239,68,68,.1)}
.dca-model-promo-info{color:var(--dsw-alias-brand-primary,#5686fe);border-color:rgba(86,134,254,.35);background:rgba(86,134,254,.1)}
.dca-model-promo-warning{color:var(--dsw-alias-state-warn-primary,#d29922);border-color:rgba(210,153,34,.38);background:rgba(210,153,34,.1)}
.dca-model-promo-neutral{color:var(--dsw-alias-label-secondary,#b6b8be);border-color:var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-1,#1c1d21)}
.dca-effort{display:inline-flex;align-items:center;gap:5px;cursor:pointer}
/* A quiet pill, not a boxed form control: the row already carries two checkboxes,
   and a third bordered control would make a settings table look like a form. */
.dca-effort-select{
  font:inherit;font-size:11px;line-height:15px;
  color:var(--dsw-alias-label-secondary,#c6c9d0);
  background:rgba(174,179,187,.11);
  border:1px solid transparent;border-radius:999px;
  padding:1px 6px;cursor:pointer;max-width:180px;
}
.dca-effort-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l2,#3a3d45)}
.dca-effort-select:focus-visible{
  outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px;
}
.dca-effort-select:disabled{opacity:.55;cursor:default}
.dca-model-meta{
  display:flex;align-items:center;gap:7px 12px;flex-wrap:wrap;
  color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px;
}
.dca-model-meta .dca-num{font-variant-numeric:tabular-nums}
.dca-model-tools{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;min-width:0;padding-inline-start:22px}
.dca-model-context{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-model-test{flex:none;white-space:nowrap}
.dca-model-feedback{margin:0;padding-inline-start:22px;overflow-wrap:anywhere;font-size:12px;line-height:18px}

/* ---- pills, key/value, messages --------------------------------------- */

/* DIAGNOSTICS: a two-column FACT TABLE, not prose. One row per thing the plugin
   actually read, so a bug report can quote a line instead of paraphrasing the
   UI. No control lives here on purpose — a diagnostics panel that can change
   settings is a settings panel with a worse name. */
.dca-diag{
  display:flex;flex-direction:column;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:10px;overflow:hidden;
  background:var(--dsw-alias-bg-layer-2,#232529);
}
.dca-diag-row{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:8px 12px}
.dca-diag-row + .dca-diag-row{border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
.dca-diag-label{flex:none;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dca-diag-value{
  min-width:0;color:var(--dsw-alias-label-primary,#e6e6e6);
  font-size:12px;line-height:18px;text-align:right;overflow-wrap:anywhere;
}
.dca-diag-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.dca-diag-bad{color:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dca-diag-hint{margin:10px 0 0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dca-msg{font-size:12px;line-height:18px;margin:0;white-space:pre-wrap}
.dca-msg-error{color:var(--dsw-alias-state-error-primary,#e5534b)}
.dca-msg-ok{color:var(--dsw-alias-state-success-primary,#3fb950)}
.dca-msg-warn{color:var(--dsw-alias-state-warn-primary,#d29922)}
.dca-pre{
  margin:0;padding:10px;border-radius:8px;
  background:var(--dsw-alias-bg-base,#121317);
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word;
  max-height:240px;overflow:auto;
}

/* ---- account pool -----------------------------------------------------
   A table of accounts, styled like the settings tables around it: one row per
   account, aligned columns, the current one marked rather than reordered.
   Every row is the same height so the check-in buttons line up. */
.dca-pool{display:flex;flex-direction:column;gap:12px;margin:0;padding:0 0 4px}
/* Rows carry their own labels: identity and credits first, then health,
   check-in and actions, matching WorkBuddy's account module. */
.dca-pool-table{
  box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  border-radius:12px;
  background:var(--dsw-alias-bg-layer-2,#24262c);
}
.dca-pool-row{
  display:grid;
  grid-template-columns:minmax(0,1fr) minmax(0,auto) 160px;
  grid-template-areas:
    "account account credits"
    "probe   checkin actions";
  column-gap:12px;row-gap:4px;align-items:center;
  padding:10px 14px;
  border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);
  font-size:13px;
}
.dca-pool-row:first-of-type{border-top:0}
/* The serving row, findable at a glance: a left accent bar plus a faint tint.
   The bar is what distinguishes it in a long table — a 7% wash alone reads as
   an alternating-row stripe. */
.dca-pool-row-current{
  /* The ONLY marker for the serving account now: a tint strong enough to read at
     a glance plus the accent bar. A 7% wash alone reads as an alternating-row
     stripe in a long table. */
  background:rgba(86,134,254,.07);
  box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary,#5686fe);
}
.dca-pool-col-account{grid-area:account;min-width:0}
.dca-pool-col-actions{grid-area:actions;justify-self:end;align-self:center}

.dca-pool-sub{display:block;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}
.dca-pool-actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;align-items:center}
.dca-btn-xs{
  box-sizing:border-box;appearance:none;font:inherit;font-size:12px;line-height:20px;font-weight:500;
  padding:3px 10px;border-radius:8px;cursor:pointer;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-layer-2,#232529);
  color:var(--dsw-alias-label-primary,#e6e6e6);
  transition:background .15s,border-color .15s,opacity .15s;
}
/* One height for the small button, whichever spelling is used. The base button
   sets min-height:32px, so "dca-btn dca-btn-xs" stood 6px taller than a plain
   dca-btn-xs and a row mixing both looked misaligned. */
.dca-btn-xs{min-height:26px}
.dca-btn-xs:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dca-btn-xs:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dca-btn-xs:disabled{opacity:.5;cursor:default}

.dca-tag{
  display:inline-flex;align-items:center;padding:1px 8px;border-radius:var(--dsw-radius-xl,20px);
  font-size:11px;line-height:16px;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  color:var(--dsw-alias-label-tertiary,#999);
}
.dca-tag-ok{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:currentColor}
.dca-tag-warn{color:var(--dsw-alias-state-warn-primary,#d29922);border-color:currentColor}

/* Compact controls share the host's colors in either theme. */
.dca-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dca-search{flex:1 1 200px;min-width:140px}
.dca-filter-group{display:inline-flex;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:9px}
.dca-filter{appearance:none;font:inherit;border:0;border-radius:6px;padding:3px 10px;cursor:pointer;background:transparent;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-filter[aria-pressed="true"]{background:var(--dsw-alias-label-primary,#e6e6e6);color:var(--dsw-alias-bg-layer-1,#17181b)}
.dca-filter:focus-visible,.dca-details > summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dca-sort{width:auto;max-width:100%;min-height:32px;font-family:inherit}
.dca-catalog-meta{display:flex;align-items:center;gap:6px 14px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-model-meta{color:var(--dsw-alias-label-secondary,#b6b8be)}
.dca-model-off .dca-model-controls,.dca-model-off .dca-effort{color:var(--dsw-alias-label-secondary,#b6b8be)}
.dca-model-controls input:disabled,.dca-effort-select:disabled,.dca-model-off .dca-model-flag{opacity:.75}
.dca-save-feedback{display:flex;flex-direction:column;gap:4px;flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.dca-save-status{font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-pool-feedback{grid-column:1 / -1;min-width:0;overflow-wrap:anywhere}
.dca-empty{padding:24px 16px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}
.dca-details > summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0);border-radius:4px}
.dca-details[open] > summary{margin-bottom:12px}
/* A collapsed <details> still lays out its card padding, so a closed section
   renders as a tall empty box — the collapsed sections at the bottom of the
   account page read as blanks rather than as things you can open. The padding
   belongs to the content, so it is applied only while open. */
.dca-card.dca-details:not([open]){padding-block:10px}
.dca-card.dca-details[open]{padding-block:14px}
.dca-details-body{display:flex;flex-direction:column;gap:12px;min-width:0}
.dca-add-tools > summary{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-form-field{display:flex;flex-direction:column;gap:5px;flex:1 1 180px;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dca-form-field .dca-input{width:100%;min-width:0;flex:none}
.dca-secret-field{display:flex;align-items:center;gap:6px}
.dca-secret-field .dca-input{flex:1;min-width:0}
.dca-form{display:flex;flex-direction:column;gap:12px}
.dca-form .dca-fields{align-items:flex-start}
.dca-danger{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dca-pool-row:first-child{border-radius:11px 11px 0 0}
.dca-pool-row:last-child{border-radius:0 0 11px 11px}
.dca-current-tag{display:inline-flex;font-size:11px;font-weight:500;color:var(--dsw-alias-brand-primary,#5686fe)}
.dca-diagnostic-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:10px}
.dca-summary-item{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:5px;min-width:0}
.dca-summary-item strong{font-size:13px;font-weight:500}
.dca-summary-item p{overflow-wrap:anywhere}
.dca-section-error{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dca-section-error .dca-msg{flex:1;min-width:0}
@container dca-settings (max-width:640px){
  .dca-brand{gap:12px}
  .dca-brand-main{gap:12px}
  .dca-brand-icon{width:58px;height:58px;border-radius:13px}
  .dca-brand-title{font-size:18px}
  .dca-brand-actions{gap:12px}
  .dca-model-head{align-items:flex-start;gap:8px}
  .dca-model-controls{flex:none;margin-inline-start:0;flex-wrap:wrap;gap:6px}
  .dca-toolbar .dca-search{flex-basis:100%}
  .dca-pool-col-actions{max-width:100%}
  .dca-model-actions{gap:8px}
  .dca-model-actions-buttons{margin-inline-start:auto}
  .dca-model-meta{gap:4px 10px}
  .dca-pool-row{
    column-gap:8px;row-gap:3px;padding:9px 12px;
  }
}

@container dca-settings (max-width:420px){
  .dca-brand{align-items:flex-start;flex-wrap:wrap}
  .dca-brand-main{flex:1 1 100%}
  .dca-brand-actions{margin-inline-start:auto}
  .dca-brand-title{font-size:18px}
  .dca-brand-subtitle{font-size:12px}
  .dca-tab{padding-inline:8px}
  .dca-tab-content{gap:6px}
  .dca-tab-icon{width:16px;height:16px}
  .dca-pool-row{
    grid-template-columns:minmax(0,1fr) minmax(60px,auto);
    grid-template-areas:
      "account credits"
      "probe   probe"
      "checkin actions";
    row-gap:8px;
  }
  .dca-pool-probe-cell{justify-self:start}
  .dca-pool-account-row{gap:4px 8px}
  .dca-model-name{white-space:normal;flex-wrap:wrap;overflow-wrap:anywhere}
  .dca-model-actions-buttons{width:100%}
  .dca-form-field{max-width:100%}
}
@container dca-settings (max-width:360px){
  .dca-tab{padding-inline:5px;font-size:12px}
  .dca-tab-content{gap:4px}
  .dca-tab-icon{width:14px;height:14px}
}
.dca-credit-status{display:block;flex-basis:100%;font-size:11px;line-height:16px;color:var(--dsw-alias-state-warn-primary,#d49937)}
.dca-pop-notice{margin:6px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#d49937)}
/* The balance is the one number on the row, but at 16px it outranked the
   account name it belongs to and the two read as parallel headings. The
   reference keeps it at the row's own size and leans on weight alone; matching
   that puts the name back in front, which is what the row is about. */
.dca-account-credits{font-size:14px;font-weight:600;line-height:20px}
.dca-account-error{max-width:100%;font-size:12px}
.dca-account-error > summary{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dca-account-error p{margin:6px 0 0;padding:8px 10px;border-inline-start:2px solid currentColor;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dca-capability-filters{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;font-size:12px}
.dca-capability-filters label{cursor:pointer;min-height:28px}
.dca-pop-dot-warn{background:var(--dsw-alias-state-warn-primary,#d49937)}

.dca-feature-stack{display:flex;flex-direction:column;gap:12px;min-width:0;padding-top:12px}
.dca-subtitle{font-size:13px;font-weight:600;margin:0}
.dca-health{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dca-health-bad{color:var(--dsw-alias-state-warn-primary,#d49937)}
.dca-activity-filters{display:flex;align-items:center;gap:8px 16px;flex-wrap:wrap}
.dca-activity-filters label{display:flex;align-items:center;gap:8px;font-size:12px}
.dca-activity-filters .dca-input{width:auto;max-width:100%;font-family:inherit}
.dca-activity-list{list-style:none;margin:0;padding:0;max-height:560px;overflow:auto}
.dca-activity-item{padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2,#36373b)}
.dca-activity-item:last-child{border-bottom:0}
.dca-activity-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;line-height:20px}
.dca-activity-time{margin-inline-start:auto;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}
.dca-activity-result{font-size:11px;line-height:16px;color:var(--dsw-alias-state-success-primary,#6fbd88)}
.dca-activity-result-warning{color:var(--dsw-alias-state-warn-primary,#d49937)}
.dca-activity-result-error{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dca-activity-detail{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#b6b8be);overflow-wrap:anywhere}

@media(prefers-reduced-motion:reduce){
  .dca-page *,.dca-pop *{animation:none!important;transition:none!important}
}

/* ---- composer pill ----------------------------------------------------
   Plain composer text, no border or fill at rest: this row is a strip of
   compact controls and a boxed pill among them reads as a form field. The
   padding is only the click target, revealed by hover. */
/* position:relative is load-bearing, not cosmetic: the popover is absolute, and
   without a positioned owner here it anchors to the nearest positioned ancestor
   — the composer card — so it appeared at the card's far-left edge rather than
   above the trigger the user just clicked. */
.dca-chip{position:relative;display:inline-flex;align-items:center;min-width:0}
.dca-chip-trigger{
  appearance:none;display:inline-flex;align-items:center;align-self:stretch;gap:5px;
  padding:2px 6px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;
  font-family:inherit;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#999);
  white-space:nowrap;cursor:pointer;font-variant-numeric:tabular-nums;
}
.dca-chip-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dca-chip-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dca-chip-trigger-on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}
.dca-chip-mark{opacity:.75;font-size:11px}
/* Anchored to .dca-chip. Right-aligned rather than left so a trigger sitting at
   the right edge of the composer does not push the panel off-screen. */
.dca-pop{
  position:absolute;bottom:calc(100% + 8px);right:0;z-index:20;
  box-sizing:border-box;width:360px;max-width:calc(100vw - 32px);max-height:min(480px,70vh);overflow:auto;
  padding:16px;border-radius:12px;
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));
  background:var(--dsw-alias-bg-overlay,#26282e);
  /* The reference account panel uses a white card even when the host app is dark. */
  --dsw-alias-bg-overlay:#fff;
  --dsw-alias-label-primary:#17191d;
  --dsw-alias-label-secondary:#666d75;
  --dsw-alias-label-tertiary:#697078;
  --dsw-alias-border-l1:#e5e7eb;
  --dsw-alias-interactive-bg-hover:rgba(15,23,42,.06);
  --dsw-alias-interactive-bg-pressed:rgba(15,23,42,.10);
  box-shadow:0 8px 28px rgba(0,0,0,.10),0 2px 6px rgba(0,0,0,.04);
  display:flex;flex-direction:column;gap:0;
  font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dca-pop-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.dca-pop-title{
  margin:0;min-width:0;font-size:16px;line-height:22px;font-weight:600;
  color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dca-pop-actions{display:flex;align-items:center;gap:8px;margin-inline-start:auto;flex:none}
.dca-pop-refresh,.dca-pop-settings{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;
  min-height:28px;padding:4px;border:0;border-radius:6px;background:transparent;
  color:var(--dsw-alias-label-secondary,#b6b8be);
  font:inherit;font-size:12px;line-height:20px;white-space:nowrap;cursor:pointer;
  transition:background-color .12s ease,color .12s ease;
}
.dca-pop-refresh:hover:not(:disabled),.dca-pop-settings:hover{
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10));
  color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dca-pop-refresh:focus-visible,.dca-pop-settings:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dca-pop-refresh:disabled{cursor:default;opacity:.6}
.dca-pop-refresh-icon,.dca-pop-settings-icon{flex:none;width:14px;height:14px}
.dca-pop-refresh-icon-spin{animation:dca-spin .9s linear infinite}
@keyframes dca-spin{to{transform:rotate(360deg)}}
.dca-pop-settings{color:var(--dsw-alias-label-primary,#e6e6e6)}
/* A real table so every balance lands in one right-aligned column. */
.dca-pop-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px;line-height:20px}
.dca-pop-table thead th{
  padding:0 0 6px;font-weight:500;text-align:left;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-secondary,#b6b8be);
  border-bottom:1px solid var(--dsw-alias-border-l1,#2c2d31);
}
.dca-pop-table thead th.dca-pop-num{text-align:right}
.dca-pop-table tbody td{padding:10px 0;vertical-align:top}
.dca-pop-num{width:43%;text-align:right;font-variant-numeric:tabular-nums}
.dca-pop-balance{display:block;font-size:14px;line-height:20px;font-weight:400;overflow-wrap:anywhere}
/* The row body is a button so switching accounts is one click, but it must read
   as a row: no border, no fill at rest, the whole cell as the target. */
.dca-pop-switch{
  appearance:none;display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;
  /* Negative inline margin so the hover fill reaches the panel's edge while the
     text stays aligned with the header above it — the padding does the inset. */
  padding:0 6px;margin-inline-start:-6px;
  border:0;border-radius:6px;background:transparent;font:inherit;text-align:left;
  color:var(--dsw-alias-label-primary,#e6e6e6);cursor:pointer;min-width:0;
  transition:background-color .12s ease;
}
/* Hover belongs to the SWITCH, not the row: the credits cell is not clickable, so
   lighting it up would promise an action it cannot perform. */
.dca-pop-switch:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dca-pop-switch:active:not(:disabled){background:var(--dsw-alias-interactive-bg-pressed,rgba(127,127,127,.20))}
/* Keyboard gets the same affordance as the pointer, plus an outline: tabbing to a
   row must show which one is about to be switched. */
.dca-pop-switch:focus-visible{
  outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:-1px;
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));
}
.dca-pop-switch:disabled{cursor:default}
/* The serving row is already in use, so it is the one row that must NOT look
   clickable: it keeps the underline-free quiet treatment. */
.dca-pop-row-current .dca-pop-name{font-weight:600}
.dca-pop-dot{flex:none;width:6px;height:6px;border-radius:50%;margin-top:7px}
.dca-pop-dot-ok{background:var(--dsw-alias-state-success-primary,#22a06b)}
.dca-pop-dot-bad{background:var(--dsw-alias-state-error-primary,#ef4444)}
.dca-pop-who{display:flex;flex-direction:column;min-width:0}
.dca-pop-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
/* Keep state details under the name so long reasons can wrap independently. */
.dca-pop-mark{display:flex;flex-direction:column;gap:2px;margin-top:2px;font-size:11px;line-height:16px}
.dca-pop-mark-current{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dca-pop-mark-reason{color:var(--dsw-alias-state-warn-primary,#f59e0b);min-width:0;overflow-wrap:anywhere}
/* Keep the expiry detail below the balance, allowing it to wrap on a narrow panel. */
.dca-pop-soon{
  display:block;margin-top:2px;overflow-wrap:anywhere;
  font-size:11px;line-height:16px;font-weight:400;
  color:var(--dsw-alias-state-warn-primary,#f59e0b);
}
.dca-pop-empty{margin:0;padding:6px 0;color:var(--dsw-alias-label-secondary,#b6b8be);font-size:13px;line-height:20px}
.dca-pop-meta{display:flex;flex-wrap:wrap;gap:0 5px;margin:8px 0 0;color:var(--dsw-alias-label-secondary,#b6b8be);font-size:11px;line-height:16px}
.dca-pop-meta time::before{content:'·';margin-inline-end:5px}
.dca-pop .dca-pop-notice{margin:0 0 8px}
@media(max-width:480px){
  .dca-pop{padding:14px}
  .dca-pop-head{margin-bottom:10px}
}
`;
        /**
         * The state every tab needs before it can show anything.
         *
         * Without this, a tab rendered while the first fetch is still in flight
         * shows an empty page with no hint that data is on its way — and a failed
         * fetch looked identical to an account with no data.
         */
        function Pending({ error, onRetry }) {
            if (error) {
                return h('div', { className: 'dca-card' }, h('p', { className: 'dca-msg dca-msg-error' }, `${t('common.retryHint')}（${error}）`), h('div', { className: 'dca-row' }, h('button', { type: 'button', className: 'dca-btn', onClick: onRetry }, t('common.retry'))));
            }
            return h('div', { className: 'dca-card' }, h('p', { className: 'dca-hint' }, t('common.loading')));
        }
        /** Share only known diagnostic fields. Error strings and labels can contain secrets or paths. */
        function diagnosticReport(status, account) {
            const catalog = status?.catalog;
            const credential = status?.credential;
            const credentialSources = ['env', 'file', 'codearts'];
            return {
                provider: PROVIDER_ID,
                catalog: {
                    source: ['gateway', 'cache', 'fallback'].includes(catalog?.source) ? catalog.source : null,
                    count: Number.isInteger(catalog?.models) ? catalog.models : null,
                    refreshedAt: Number.isFinite(catalog?.refreshedAt) ? catalog.refreshedAt : null,
                    hasError: Boolean(catalog?.error),
                },
                credential: {
                    configured: credential?.configured === true,
                    source: credentialSources.includes(credential?.source) ? credential.source : null,
                    savedAkSet: Boolean(credential?.savedAk),
                    savedSkSet: Boolean(credential?.savedSk),
                    hasError: Boolean(credential?.error),
                },
                registration: { configSchema: status?.registration?.configSchema === true },
                account: account ? {
                    ok: account.ok === true,
                    stage: ['credentials', 'gateway'].includes(account.stage) ? account.stage : null,
                    creditAvailable: Boolean(account.credit),
                } : null,
            };
        }
        function catalogSourceLabel(source) {
            if (source === 'gateway')
                return t('models.sourceGateway');
            if (source === 'cache')
                return t('models.sourceCache');
            if (source === 'fallback')
                return t('models.sourceFallback');
            return '—';
        }
        /** A small labelled value row. */
        function KV({ name, children }) {
            return h(React.Fragment, null, h('span', { className: 'dca-diag-label' }, name), h('span', { className: 'dca-diag-value' }, children));
        }
        /**
         * Add one account, import many, and export the pool.
         *
         * Import takes pasted text rather than a file picker: the browser can read
         * a dropped file, but a paste works for every source a user actually has
         * (the console's CSV contents, a chat message with a key in it, another
         * install's export).
         */
        /**
         * Add accounts.
         *
         * Two paths, both in the reference's shape: a pair typed by hand (this
         * plugin's own route has an AK/SK form, which WorkBuddy does not need
         * because it signs in), and a FILE IMPORT that opens the system picker
         * directly — no ceremony dialog in front of a dialog the OS is about to show
         * anyway. The confirmation appears after the file is read, which is the step
         * that actually needs the user's attention.
         *
         * Export downloads a JSON file rather than copying to the clipboard: the
         * card runs inside the settings panel, where `a[download]` on a same-origin
         * Blob is the reliable way out, and a file is what a user expects when the
         * button says 导出.
         */
        function AccountTools({ onChanged, onResult, hasAccounts, updateTarget, onExport, exportBusy, disabled }) {
            const [expanded, setExpanded] = useState(false);
            useEffect(() => {
                if (hasAccounts !== null)
                    setExpanded(!hasAccounts);
            }, [hasAccounts]);
            const [authMode, setAuthMode] = useState('keys');
            const [browserAuth, setBrowserAuth] = useState({ stage: 'idle', url: '', error: '', blocked: false, isolated: false });
            const browserFlow = useRef({ generation: 0, sessionId: '', starting: false, disposed: false, polling: false, timer: null, request: null });
            const browserCallbacks = useRef({ onChanged, onResult });
            browserCallbacks.current = { onChanged, onResult };
            const stopBrowserPoll = () => {
                const flow = browserFlow.current;
                if (flow.timer !== null)
                    clearInterval(flow.timer);
                flow.timer = null;
                flow.request?.abort();
                flow.request = null;
                flow.polling = false;
            };
            useEffect(() => {
                const flow = browserFlow.current;
                flow.disposed = false;
                return () => {
                    flow.disposed = true;
                    flow.generation += 1;
                    stopBrowserPoll();
                    const sessionId = flow.sessionId;
                    flow.sessionId = '';
                    flow.starting = false;
                    if (sessionId)
                        void postRoute('/auth/browser/cancel', { sessionId }).catch(() => { });
                };
            }, []);
            const cancelBrowser = async () => {
                const flow = browserFlow.current;
                flow.generation += 1;
                flow.starting = false;
                const sessionId = flow.sessionId;
                flow.sessionId = '';
                stopBrowserPoll();
                setBusy(null);
                setBrowserAuth({ stage: 'cancelled', url: '', error: '', blocked: false, isolated: false });
                if (sessionId) {
                    try {
                        await postRoute('/auth/browser/cancel', { sessionId });
                    }
                    catch { /* The Host deadline still releases a session if its cancel request fails. */ }
                }
            };
            const canUseIsolatedBrowser = () => {
                const location = window.location;
                if (location?.protocol === 'dsh-app:')
                    return true;
                return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(String(location?.hostname ?? '').toLowerCase());
            };
            const startBrowser = async (mode = 'normal') => {
                const flow = browserFlow.current;
                if (flow.disposed || flow.starting || flow.sessionId || disabled === true || busy !== null)
                    return;
                const isolated = mode === 'isolated';
                if (isolated && !canUseIsolatedBrowser()) {
                    setBrowserAuth({ stage: 'failed', url: '', error: t('auth.isolatedUnavailable'), blocked: false, isolated: true });
                    return;
                }
                flow.starting = true;
                const generation = ++flow.generation;
                // Harness denies new renderer windows and dispatches only HTTP(S) URLs
                // to the system browser. An about:blank reservation cannot work there.
                const nativeHost = window.location?.protocol === 'dsh-app:';
                let popup = null;
                if (!nativeHost && !isolated) {
                    try {
                        popup = window.open('about:blank', '_blank');
                        if (popup)
                            popup.opener = null;
                    }
                    catch { /* Retry with the real URL after validation. */ }
                }
                const closeBlank = () => { try {
                    if (popup && popup.location.href === 'about:blank')
                        popup.close();
                }
                catch { } };
                setBusy('browser');
                setBrowserAuth({ stage: 'opening', url: '', error: '', blocked: !popup, isolated });
                let createdSession = '';
                try {
                    const result = await postRoute('/auth/browser/start', isolated ? { mode: 'isolated' } : {});
                    createdSession = typeof result.sessionId === 'string' ? result.sessionId : '';
                    if (flow.disposed || generation !== flow.generation) {
                        closeBlank();
                        if (createdSession)
                            await postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                        return;
                    }
                    if (!result.ok || !createdSession || typeof result.authorizeUrl !== 'string') {
                        throw new Error(isolated ? String(result.error ?? t('auth.isolatedRequired')) : t('auth.failed'));
                    }
                    const url = new URL(result.authorizeUrl);
                    if (url.protocol !== 'https:' || url.hostname !== 'codearts.huaweicloud.com' || (url.port && url.port !== '443') || url.pathname !== '/portal/authorize' || url.username || url.password || url.hash)
                        throw new Error(t('auth.failed'));
                    const expiresAt = Number(result.expiresAt);
                    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
                        throw new Error(t('auth.timeout'));
                    flow.sessionId = createdSession;
                    let blocked = false;
                    try {
                        if (isolated) {
                            if (result.opened !== true || !['chrome', 'edge'].includes(result.browser))
                                throw new Error(t('auth.isolatedRequired'));
                        }
                        else if (popup) {
                            popup.location.href = url.href;
                            blocked = !!popup.closed;
                        }
                        else {
                            // Electron returns null even when shell.openExternal succeeds.
                            window.open(url.href, '_blank', 'noopener,noreferrer');
                            blocked = !nativeHost;
                        }
                    }
                    catch (error) {
                        if (isolated)
                            throw error;
                        blocked = true;
                        closeBlank();
                    }
                    setBrowserAuth({ stage: 'waiting_browser', url: isolated ? '' : url.href, error: '', blocked, isolated });
                    const poll = async () => {
                        if (flow.disposed || generation !== flow.generation || flow.polling || flow.sessionId !== createdSession)
                            return;
                        flow.polling = true;
                        const request = new AbortController();
                        flow.request = request;
                        try {
                            const reply = await getRoute(`/auth/browser/status?sessionId=${encodeURIComponent(createdSession)}`, { signal: request.signal });
                            if (flow.disposed || generation !== flow.generation || flow.sessionId !== createdSession)
                                return;
                            if (!reply.ok || reply.sessionId !== createdSession || !['waiting_browser', 'exchanging', 'complete', 'failed', 'cancelled', 'timeout'].includes(reply.stage))
                                throw new Error(t('auth.failed'));
                            if (reply.stage === 'waiting_browser' || reply.stage === 'exchanging') {
                                if (Date.now() >= expiresAt) {
                                    flow.sessionId = '';
                                    stopBrowserPoll();
                                    setBusy(null);
                                    setBrowserAuth({ stage: 'timeout', url: '', error: '', blocked: false, isolated });
                                    void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                                    return;
                                }
                                setBrowserAuth({ stage: reply.stage, url: isolated ? '' : url.href, error: '', blocked, isolated });
                                return;
                            }
                            flow.sessionId = '';
                            stopBrowserPoll();
                            setBusy(null);
                            setBrowserAuth({ stage: reply.stage === 'complete' && reply.added === false ? 'updated' : reply.stage, url: '', error: reply.stage === 'failed' ? String(reply.error ?? t('auth.failed')) : '', blocked: false, isolated });
                            if (reply.stage === 'complete') {
                                browserCallbacks.current.onResult({ kind: 'success', text: t(reply.added === false ? 'auth.updated' : 'auth.complete') });
                                creditsChanged();
                                try {
                                    await browserCallbacks.current.onChanged();
                                }
                                catch {
                                    if (!flow.disposed)
                                        browserCallbacks.current.onResult({ kind: 'success', text: t('auth.refreshFailed') });
                                }
                            }
                        }
                        catch (error) {
                            if (flow.disposed || generation !== flow.generation || request.signal.aborted)
                                return;
                            flow.sessionId = '';
                            stopBrowserPoll();
                            setBusy(null);
                            setBrowserAuth({ stage: 'failed', url: '', error: isolated ? t('auth.isolatedRequired') : t('auth.failed'), blocked: false, isolated });
                            void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                        }
                        finally {
                            if (flow.request === request) {
                                flow.request = null;
                                flow.polling = false;
                            }
                        }
                    };
                    flow.timer = setInterval(() => { void poll(); }, 1000);
                    void poll();
                }
                catch (error) {
                    closeBlank();
                    if (createdSession)
                        void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                    if (!flow.disposed && generation === flow.generation) {
                        flow.sessionId = '';
                        setBusy(null);
                        setBrowserAuth({ stage: 'failed', url: '', error: isolated ? (error?.message || t('auth.isolatedRequired')) : t('auth.failed'), blocked: false, isolated });
                    }
                }
                finally {
                    if (generation === flow.generation)
                        flow.starting = false;
                }
            };
            const [showSecret, setShowSecret] = useState(false);
            const [ak, setAk] = useState('');
            const [sk, setSk] = useState('');
            const [busy, setBusy] = useState(null);
            const actionBusy = busy !== null || disabled === true;
            const [preview, setPreview] = useState(null);
            const fileInput = useRef(null);
            /** The picked file's text, held here: the picker closes immediately, so
             *  there is no File on screen between preview and confirm. */
            const importText = useRef('');
            const akInput = useRef(null);
            useEffect(() => {
                if (!updateTarget)
                    return;
                setExpanded(true);
                setAuthMode(updateTarget.authType === 'browser' ? 'browser' : 'keys');
                setAk('');
                setSk('');
                if (updateTarget.authType !== 'browser')
                    akInput.current?.focus();
            }, [updateTarget]);
            const add = useCallback(async () => {
                if (ak.trim() === '' || sk.trim() === '') {
                    onResult({ kind: 'error', text: t('account.needBoth') });
                    return;
                }
                setBusy('add');
                try {
                    const result = await postRoute('/accounts/add', { ak, sk });
                    if (result.ok) {
                        setAk('');
                        setSk('');
                        setShowSecret(false);
                        setExpanded(false);
                        onResult({ kind: 'success', text: result.added ? t('pool.added') : t('pool.updated') });
                        await onChanged();
                    }
                    else {
                        onResult({ kind: 'error', text: result.error ?? t('account.saveFail') });
                    }
                }
                catch (error) {
                    onResult({ kind: 'error', text: `${t('account.saveFail')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [ak, sk, onChanged, onResult]);
            /** Read the picked file and show what it contains before writing. */
            const readFile = useCallback(async (file) => {
                setBusy('import');
                setPreview(null);
                try {
                    const text = await file.text();
                    importText.current = text;
                    const result = await postRoute('/accounts/preview', { text });
                    if (result.ok) {
                        setPreview({ total: result.total, accounts: result.accounts });
                    }
                    else {
                        onResult({ kind: 'error', text: result.error ?? t('pool.importEmpty') });
                    }
                }
                catch (error) {
                    onResult({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            }, [onResult]);
            const confirmImport = useCallback(async () => {
                setBusy('import');
                try {
                    const result = await postRoute('/accounts/import', { text: importText.current });
                    setPreview(null);
                    importText.current = '';
                    if (result.ok) {
                        onResult({
                            kind: 'success',
                            text: t('pool.importResult')
                                .replace('{added}', result.added)
                                .replace('{updated}', result.updated)
                                .replace('{skipped}', result.skipped),
                        });
                        await onChanged();
                    }
                    else {
                        onResult({ kind: 'error', text: result.error ?? t('pool.importEmpty') });
                    }
                }
                catch (error) {
                    onResult({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            }, [onChanged, onResult]);
            return h('div', { className: 'dca-account-tools' }, h('div', { className: 'dca-account-tools-bar' }, h('button', {
                type: 'button', className: 'dca-btn', disabled: actionBusy,
                'aria-expanded': expanded, 'aria-controls': 'dca-add-account',
                onClick: () => setExpanded((current) => !current),
            }, t('pool.addTitle')), h('button', {
                type: 'button', className: 'dca-btn', disabled: actionBusy,
                onClick: () => fileInput.current?.click(),
            }, busy === 'import' ? t('pool.importing') : t('pool.import')), hasAccounts ? h('button', {
                type: 'button', className: 'dca-btn', onClick: onExport, disabled: actionBusy,
                title: t('pool.exportHint'),
            }, exportBusy ? t('pool.exporting') : t('pool.export')) : null), h('details', {
                id: 'dca-add-account', className: 'dca-card dca-details dca-add-tools',
                open: expanded, onToggle: (event) => setExpanded(event.currentTarget.open),
            }, h('summary', null, t('pool.addTitle')), h('div', { className: 'dca-auth-methods', role: 'group', 'aria-label': t('pool.addTitle') }, ...[['keys', 'auth.keys'], ['browser', 'auth.browser']].map(([mode, label]) => h('button', { type: 'button', className: 'dca-btn-xs', 'aria-pressed': authMode === mode, onClick: () => setAuthMode(mode) }, t(label)))), authMode === 'browser' ? h('div', { className: 'dca-auth-pending' }, h('p', { className: 'dca-hint' }, t('auth.hint')), !canUseIsolatedBrowser() ? h('p', { className: 'dca-hint' }, t('auth.remotePrivateHint')) : null, browserAuth.stage !== 'idle' ? h('p', { className: 'dca-hint', role: 'status', 'aria-live': 'polite' }, browserAuth.error || (browserAuth.isolated && browserAuth.stage === 'waiting_browser' ? t('auth.isolatedWaiting') : t(`auth.${browserAuth.stage}`))) : null, browserAuth.blocked && browserAuth.url ? h('p', { className: 'dca-hint' }, t('auth.blocked')) : null, browserAuth.url && !browserAuth.isolated ? h('a', { className: 'dca-link', href: browserAuth.url, target: '_blank', rel: 'noopener noreferrer' }, t('auth.reopen')) : null, ['opening', 'waiting_browser', 'exchanging'].includes(browserAuth.stage)
                ? h('button', { type: 'button', className: 'dca-btn', onClick: cancelBrowser }, t('auth.cancel'))
                : h('div', { className: 'dca-account-tools-bar' }, h('button', { type: 'button', className: 'dca-btn', disabled: actionBusy, onClick: startBrowser }, t('auth.open')), h('button', { type: 'button', className: 'dca-btn', disabled: actionBusy || !canUseIsolatedBrowser(), title: !canUseIsolatedBrowser() ? t('auth.isolatedUnavailable') : t('auth.otherAccountHint'), onClick: () => startBrowser('isolated') }, t('auth.otherAccount')))) : null, authMode === 'keys' && updateTarget ? h('p', { className: 'dca-hint' }, t('health.updateHint').replace('{name}', updateTarget.label)) : null, authMode === 'keys' ? h('form', { className: 'dca-form', onSubmit: (event) => { event.preventDefault(); if (!actionBusy)
                    void add(); } }, h('div', { className: 'dca-fields' }, h('label', { className: 'dca-form-field', htmlFor: 'dca-ak2' }, t('account.ak'), h('input', {
                ref: akInput, id: 'dca-ak2', className: 'dca-input', value: ak, autoComplete: 'off',
                placeholder: t('account.placeholderAk'), disabled: actionBusy,
                'aria-label': t('account.ak'), onChange: (event) => setAk(event.target.value),
            })), h('label', { className: 'dca-form-field', htmlFor: 'dca-sk2' }, t('account.sk'), h('span', { className: 'dca-secret-field' }, h('input', {
                id: 'dca-sk2', className: 'dca-input', type: showSecret ? 'text' : 'password',
                value: sk, autoComplete: 'off', placeholder: t('account.placeholderSk'),
                disabled: actionBusy, 'aria-label': t('account.sk'),
                onChange: (event) => setSk(event.target.value),
            }), h('button', {
                type: 'button', className: 'dca-btn-xs', 'aria-controls': 'dca-sk2',
                'aria-pressed': showSecret, 'aria-label': t(showSecret ? 'pool.hideSecret' : 'pool.showSecret'), disabled: actionBusy,
                onClick: () => setShowSecret((current) => !current),
            }, t(showSecret ? 'pool.hideSecret' : 'pool.showSecret'))))), h('div', { className: 'dca-pool-actions-group' }, h('button', {
                type: 'submit', className: 'dca-btn dca-btn-primary',
                disabled: actionBusy || !ak.trim() || !sk.trim(),
            }, busy === 'add' ? t('account.saving') : t('pool.add')))) : null, authMode === 'keys' ? h('details', { className: 'dca-details' }, h('summary', null, t('account.whereToGet')), h('p', { className: 'dca-hint' }, t('account.whereToGetBody'))) : null), h('input', {
                ref: fileInput, type: 'file', accept: 'application/json,.json,.csv,.txt',
                className: 'dca-file-input',
                onChange: (event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file !== undefined)
                        void readFile(file);
                },
            }), preview !== null
                ? h('div', { className: 'dca-transfer-dialog', role: 'dialog', 'aria-label': t('pool.import') }, h('p', { className: 'dca-hint' }, t('pool.previewTotal').replace('{count}', preview.accounts.length)), h('ul', { className: 'dca-transfer-list' }, ...preview.accounts.map((entry) => h('li', { key: entry.index }, entry.label ?? entry.akMasked ?? `#${entry.index}`))), h('div', { className: 'dca-transfer-actions' }, h('button', {
                    type: 'button',
                    className: 'dca-btn',
                    onClick: () => { setPreview(null); importText.current = ''; },
                }, t('pool.cancel')), h('button', { type: 'button', className: 'dca-btn dca-btn-primary', onClick: confirmImport, disabled: actionBusy }, busy === 'import'
                    ? t('pool.importing')
                    : t('pool.importConfirm').replace('{count}', preview.accounts.length))))
                : null);
        }
        /**
         * The check-in cell text for one account.
         *
         * Two daily campaigns run at once, so a single "done / due" word would hide
         * half the state. Show the campaign count when there is more than one, and
         * keep the old single word otherwise so the cell stays as terse as before.
         */
        function checkinCampaignsOf(checkin) {
            return Array.isArray(checkin?.campaigns) ? checkin.campaigns : [];
        }
        function checkinRetryState(item, now) {
            if (!item || item.claimedToday)
                return null;
            const state = item.retryState;
            if (state === 'cooling' && Number.isFinite(item.nextRetryAt) && item.nextRetryAt <= now)
                return 'ready';
            return ['in_progress', 'cooling', 'ready', 'exhausted', 'skipped'].includes(state) ? state : null;
        }
        function checkinRetrySummary(checkin, now) {
            const campaigns = checkinCampaignsOf(checkin);
            const states = (campaigns.length ? campaigns : [checkin]).map(item => checkinRetryState(item, now));
            return ['in_progress', 'ready', 'cooling', 'exhausted', 'skipped'].find(state => states.includes(state)) ?? null;
        }
        function checkinCellText(checkin, t, now = Date.now()) {
            // A bare dash here sits one column away from the credit column's own dash,
            // and two dashes side by side read as a rendering fault rather than as
            // "there is nothing to say". Every "nothing" state says what it means.
            if (!checkin)
                return t('pool.checkinUnknown');
            // A failed read is a failure, not "no campaign": misreporting it as one
            // hides the reason and invites a pointless "nothing to sign" conclusion.
            const retry = checkinRetrySummary(checkin, now);
            if (checkin.reason)
                return `${t('pool.checkinFailedRead')}${retry ? ` · ${t(`pool.checkin.${retry}`)}` : ''}`;
            if (retry)
                return t(`pool.checkin.${retry}`);
            const campaigns = checkinCampaignsOf(checkin);
            if (campaigns.length === 0) {
                return checkin.claimedToday
                    ? t('pool.checkinDone')
                    : checkin.claimable
                        ? t('pool.checkinPending')
                        : t('pool.checkinNone');
            }
            const done = campaigns.filter((campaign) => campaign.claimedToday).length;
            if (done === campaigns.length)
                return t('pool.checkinDone');
            // Nothing claimable and nothing done usually means no campaign upstream.
            // A bare dash reads as a rendering glitch next to the credit column's own
            // dash, so say what it means instead.
            if (done === 0 && !checkin.claimable)
                return t('pool.checkinNone');
            return t('pool.checkinPerCampaign')
                .replace('{done}', String(done))
                .replace('{total}', String(campaigns.length));
        }
        /** A visual state derived from check-in data, never from translated copy. */
        function checkinCellState(checkin, now = Date.now()) {
            if (!checkin)
                return 'unknown';
            if (checkin.reason)
                return 'error';
            const retry = checkinRetrySummary(checkin, now);
            if (retry)
                return ['exhausted', 'skipped'].includes(retry) ? 'error' : 'progress';
            const campaigns = checkinCampaignsOf(checkin);
            if (campaigns.length === 0) {
                if (checkin.claimedToday)
                    return 'done';
                return checkin.claimable ? 'pending' : 'none';
            }
            const done = campaigns.filter((campaign) => campaign.claimedToday).length;
            if (done === campaigns.length)
                return 'done';
            if (done === 0 && !checkin.claimable)
                return 'none';
            return done === 0 ? 'pending' : 'progress';
        }
        /** The tooltip listing each campaign, so the count is never a mystery. */
        function checkinTitle(checkin, t, now = Date.now()) {
            const campaigns = checkinCampaignsOf(checkin);
            const unavailable = Array.isArray(checkin?.unavailable) ? checkin.unavailable : [];
            const attempted = item => Number.isInteger(item?.attemptCount) && item.attemptCount > 0;
            if (!checkin?.reason && campaigns.length <= 1 && unavailable.length === 0 &&
                !attempted(checkin) && !campaigns.some(attempted))
                return null;
            const describe = item => {
                const lines = [];
                const retry = checkinRetryState(item, now);
                if (retry)
                    lines.push(t(`pool.checkin.${retry}`));
                if (attempted(item))
                    lines.push(t('pool.checkinAttempts').replace('{count}', String(item.attemptCount)).replace('{max}', String(item.maxAttempts ?? 3)));
                if (retry === 'cooling' && Number.isFinite(item.nextRetryAt))
                    lines.push(t('pool.checkinRetryAt').replace('{time}', formatTime(item.nextRetryAt)));
                if (item.lastError || item.reason)
                    lines.push(String(item.lastError || item.reason));
                return lines;
            };
            const lines = campaigns.map(campaign => {
                const mark = campaign.claimedToday ? '✓' : campaign.claimable ? '·' : '✕';
                return [`${mark} ${campaign.label}`, ...describe(campaign)].join(' · ');
            });
            if (checkin?.reason)
                lines.unshift(String(checkin.reason));
            if (!campaigns.length)
                lines.push(...describe(checkin).filter(line => line !== checkin?.reason));
            // Say why the others are missing instead of silently dropping them.
            for (const item of unavailable) {
                const key = item.reason === 'auto' ? 'pool.checkinAuto' : item.reason === 'claimed' ? 'pool.checkinAlreadyClaimed' : 'pool.checkinNeedsCondition';
                lines.push(`✕ ${item.label}（${t(key)}）`);
            }
            return lines.join('\n');
        }
        /** Edit one account name in the browser's modal layer. */
        function AccountNameDialog({ account, busy, notice, onSave, onClose }) {
            const [draftName, setDraftName] = useState(account.renameable ? account.label : '');
            const [submitted, setSubmitted] = useState(false);
            const dialog = useRef(null);
            const input = useRef(null);
            const saving = useRef(false);
            const titleId = React.useId();
            const inputId = React.useId();
            useEffect(() => {
                const element = dialog.current;
                if (!element)
                    return;
                const previousFocus = document.activeElement;
                element.showModal();
                input.current?.select();
                return () => {
                    if (element.open)
                        element.close();
                    if (previousFocus?.isConnected)
                        previousFocus.focus();
                };
            }, []);
            function close() {
                dialog.current?.close();
                onClose();
            }
            function dismiss() {
                if (!busy && !saving.current)
                    close();
            }
            async function submit(event) {
                event.preventDefault();
                if (busy || saving.current)
                    return;
                saving.current = true;
                setSubmitted(true);
                try {
                    if (await onSave(account, draftName))
                        close();
                }
                finally {
                    saving.current = false;
                }
            }
            return h('dialog', {
                ref: dialog, className: 'dca-account-name-dialog',
                'aria-labelledby': titleId, 'aria-modal': true, 'aria-busy': busy,
                onCancel: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    dismiss();
                },
                onKeyDown: (event) => {
                    if (event.key === 'Escape')
                        event.stopPropagation();
                },
            }, h('form', { className: 'dca-account-name-form', onSubmit: submit }, h('h3', { id: titleId, className: 'dca-account-name-title' }, t('pool.editName')), h('div', { className: 'dca-account-name-field' }, h('label', { htmlFor: inputId }, t('pool.namePlaceholder')), h('input', {
                ref: input, id: inputId, type: 'text', autoFocus: true,
                className: 'dca-input dca-account-name-input',
                value: draftName, placeholder: t('pool.namePlaceholder'),
                'aria-label': t('pool.namePlaceholder'), disabled: busy,
                onChange: (event) => { setDraftName(event.target.value); setSubmitted(false); },
            })), submitted && notice?.kind === 'error' ? h(FeatureNotice, { notice }) : null, h('div', { className: 'dca-account-name-actions' }, h('button', { type: 'button', className: 'dca-btn', disabled: busy, onClick: dismiss }, t('pool.cancelName')), h('button', { type: 'submit', className: 'dca-btn dca-btn-primary', disabled: busy }, busy ? t('pool.savingName') : t('pool.saveName')))));
        }
        /**
         * The account pool.
         *
         * Batch checks and check-in sit above the account rows. Each row provides
         * manual switching and keeps identity, balances and health aligned.
         */
        function AccountPool({ pool, rowAction, rowNotice, busy, onActivate, onRename, onRemove, onCheckAll, onCheckinAll, onTest, dailyCheckinEnabled, dailyCheckinSaving, onDailyCheckinChange, onUpdateCredentials, routingPreferences, routingSaving, onRoutingChange, onRetryCheckin, }) {
            const [now, setNow] = useState(Date.now);
            const [editingId, setEditingId] = useState(null);
            useEffect(() => {
                const timer = setInterval(() => setNow(Date.now()), 30000);
                return () => clearInterval(timer);
            }, []);
            const accounts = pool?.accounts ?? [];
            const editingAccount = accounts.find((account) => account.id === editingId);
            const busyId = rowAction?.id ?? null;
            // `busy` is the KIND ('checkin' | 'test' | null); most checks only care
            // whether anything is running.
            const anyBusy = routingSaving || dailyCheckinSaving || (busy !== null && busy !== undefined && busy !== false);
            // Something to claim right now? The button is disabled otherwise, so a
            // press that cannot do anything never looks like a broken button.
            const anyClaimable = accounts.some((account) => account.checkin?.claimable);
            const allSigned = accounts.length > 0 && accounts.every((account) => account.checkin?.claimedToday === true);
            const active = accounts.find((account) => account.active || account.id === pool?.activeId);
            const poolMembers = accounts.filter(account => routingPreferences.memberIds.includes(account.id));
            const hasPoolMember = poolMembers.length > 0;
            return h('div', { className: 'dca-pool' }, h('div', { className: 'dca-pool-card-head' }, h('div', { className: 'dca-pool-head' }, h('h2', { className: 'dca-pool-card-title' }, t('pool.title')), routingPreferences.enabled ? h('span', { className: 'dca-pool-member-count' }, t('pool.memberCount').replace('{selected}', String(poolMembers.length)).replace('{total}', String(accounts.length))) : null), h('div', { className: 'dca-pool-auto-control' }, h('span', null, t('pool.autoSwitch')), h('button', { type: 'button', className: `dca-switch${routingPreferences.enabled ? ' dca-switch-on' : ''}`, role: 'switch', 'aria-label': t('pool.autoSwitchLabel'), 'aria-checked': routingPreferences.enabled, 'aria-busy': routingSaving, 'aria-describedby': 'dca-pool-routing-description dca-pool-routing-hint', disabled: anyBusy || busyId !== null || !accounts.length || pool?.routing?.environmentOverride === true, onClick: () => onRoutingChange(routingPreferences.enabled
                    ? { accountAutoSwitchEnabled: false }
                    : { accountAutoSwitchEnabled: true, ...(!hasPoolMember ? { accountPoolIds: [(active ?? accounts[0]).id] } : { accountPoolIds: poolMembers.map(account => account.id) }) }) }))), h('div', { className: 'dca-pool-modebar' }, h('div', { className: 'dca-pool-modebar-row' }, h('button', {
                type: 'button',
                className: `dca-switch${dailyCheckinEnabled === true ? ' dca-switch-on' : ''}`,
                role: 'switch',
                'aria-checked': dailyCheckinEnabled === true,
                'aria-busy': dailyCheckinSaving,
                'aria-describedby': 'dca-daily-checkin-hint',
                disabled: anyBusy || busyId !== null,
                'aria-label': t('pool.dailyCheckin'),
                onClick: () => onDailyCheckinChange(dailyCheckinEnabled !== true),
            }), h('b', { className: 'dca-pool-modebar-label' }, t('pool.dailyCheckin')), dailyCheckinSaving ? h('span', { className: 'dca-pool-modebar-note', role: 'status' }, t('pool.dailyCheckinSaving')) : null), h('p', { id: 'dca-daily-checkin-hint', className: 'dca-pool-modebar-note' }, t('pool.dailyCheckinHint'))), accounts.length > 0 ? h('div', { className: 'dca-pool-toolbar' }, h('button', {
                type: 'button', className: 'dca-btn dca-btn-xs',
                disabled: anyBusy || busyId !== null,
                onClick: onCheckAll,
            }, busy === 'check-all' ? t('pool.checkAllLoading') : t('pool.checkAll')), h('button', {
                type: 'button', className: 'dca-btn dca-btn-xs',
                disabled: anyBusy || busyId !== null || !anyClaimable,
                title: anyClaimable ? t('pool.checkinAllHint') : t('pool.checkinNoneToday'),
                onClick: onCheckinAll,
            }, busy === 'checkin' ? t('pool.checkinClaiming') : allSigned ? t('pool.allSigned') : t('pool.checkinAll')), onTest ? h('button', {
                type: 'button', className: 'dca-btn dca-btn-xs',
                onClick: onTest, disabled: anyBusy || busyId !== null,
            }, busy === 'test' ? t('account.testing') : t('account.test')) : null) : null, h('p', { id: 'dca-pool-routing-description', className: 'dca-hint' }, t('pool.autoWhat')), h('p', { id: 'dca-pool-routing-hint', className: `dca-hint${routingPreferences.enabled && !hasPoolMember ? ' dca-msg-warn' : ''}`, role: 'status' }, routingSaving ? t('pool.autoSaving') : pool?.routing?.environmentOverride ? t('pool.autoEnvironment') : !accounts.length ? t('pool.autoNoAccounts') : !routingPreferences.enabled ? t('pool.autoOff') : !hasPoolMember ? t('pool.autoEmpty') : !routingPreferences.memberIds.includes(active?.id) ? t('pool.autoExcluded') : t('pool.autoOn')), pool?.routing?.lastSwitch && ['selection', 'insufficient', 'rate_limited'].includes(pool.routing.lastSwitch.reason) ? h('p', { className: 'dca-hint', role: 'status', title: formatTime(pool.routing.lastSwitch.at) }, t('pool.lastSwitch').replace('{from}', accounts.find(a => a.id === pool.routing.lastSwitch.fromId)?.label ?? t('pool.unknownAccount')).replace('{to}', accounts.find(a => a.id === pool.routing.lastSwitch.toId)?.label ?? t('pool.unknownAccount')).replace('{reason}', t(`pool.reason.${pool.routing.lastSwitch.reason}`))) : null, accounts.length === 0
                ? h('p', { className: 'dca-hint' }, t('pool.empty'))
                : h('div', { className: 'dca-pool-table' }, ...accounts.map((account) => {
                    const rowBusy = busyId === account.id;
                    const checkin = account.checkin;
                    const checkinState = checkinCellState(checkin, now);
                    const checkinDetail = checkinTitle(checkin, t, now);
                    const checkinBadge = h('span', { className: `dca-checkin-badge dca-checkin-${checkinState}` }, checkinState === 'done' ? h('span', { 'aria-hidden': true }, '✓') : null, checkinCellText(checkin, t, now));
                    return h('div', {
                        key: account.id,
                        className: `dca-pool-row${account.active ? ' dca-pool-row-current' : ''}`,
                        'aria-busy': rowBusy,
                    }, h('div', { className: 'dca-pool-col-account' }, h('div', { className: 'dca-pool-account-row' }, routingPreferences.enabled ? h('input', { type: 'checkbox', className: 'dca-pool-member', checked: routingPreferences.memberIds.includes(account.id), disabled: anyBusy || busyId !== null || pool?.routing?.environmentOverride === true || (poolMembers.length === 1 && routingPreferences.memberIds.includes(account.id)), 'aria-label': t('pool.member').replace('{name}', account.label), 'aria-describedby': 'dca-pool-routing-description dca-pool-routing-hint', onChange: (event) => {
                            const nextIds = event.target.checked ? [...new Set([...routingPreferences.memberIds, account.id])] : routingPreferences.memberIds.filter(id => id !== account.id);
                            if (!accounts.some(candidate => nextIds.includes(candidate.id)))
                                return;
                            onRoutingChange({ accountPoolIds: nextIds });
                        } }) : null, account.active ? h('span', { className: 'dca-current-tag' }, t('pool.current')) : null, h('b', { className: 'dca-pool-account-name' }, account.label), h('button', {
                        type: 'button', className: 'dca-btn-xs',
                        disabled: rowBusy || anyBusy || busyId !== null,
                        'aria-label': `${t('pool.editName')}：${account.label}`,
                        onClick: () => setEditingId(account.id),
                    }, t('pool.editName')))), h('div', { className: 'dca-pool-probe' }, h('div', { className: `dca-health${account.health?.state && account.health.state !== 'available' ? ' dca-health-bad' : ''}` }, h('span', null, t(`health.${account.health?.state ?? 'unknown'}`)), account.health?.checkedAt ? h('time', {
                        dateTime: new Date(account.health.checkedAt).toISOString(),
                        title: `${t('health.checked')} ${formatTime(account.health.checkedAt)}`,
                    }, relativeTime(account.health.checkedAt, now)) : null),
                    // The masked AK is only a second identity line when the
                    // name above is something the user chose. For an unnamed
                    // account `label` IS the masked AK, and printing it twice
                    // in one row just looks like a rendering bug.
                    account.renameable
                        ? h('span', null, account.akMasked)
                        : account.accountName && account.accountName !== account.label
                            ? h('span', null, account.accountName)
                            : null, account.error ? h('details', { className: 'dca-details dca-account-error' }, h('summary', null, t('health.details')), h('p', null, account.error)) : null), h('div', { className: 'dca-pool-credits-row' }, h('span', { className: 'dca-pool-credit-label' }, t('pool.colCredits')), h('span', { className: 'dca-account-credits' }, account.credit ? formatCredits(account.credit.remain) : '—'), h(CreditStatus, { account, now }), account.credit?.plan ? h('span', { className: 'dca-pool-sub' }, account.credit.plan) : null,
                    // Warn about credits that lapse. The amount is real; the
                    // deadline is not knowable from this gateway, so the chip
                    // states the amount and never a date it would have to invent.
                    // It sits on its own line so the amount keeps the header's
                    // right edge.
                    account.credit?.expiring > 0
                        ? h('span', { className: 'dca-tag-row' }, h('span', {
                            className: 'dca-tag dca-tag-warn',
                            title: t('pool.expiringHint'),
                        }, t('pool.expiring').replace('{amount}', Number(account.credit.expiring).toLocaleString())))
                        : null), h('div', { className: 'dca-pool-probe-cell' }, checkinDetail === null
                        ? h('div', { className: 'dca-pool-probe-main' }, checkinBadge)
                        : h('details', { className: 'dca-checkin-details' }, h('summary', { className: 'dca-pool-probe-main', title: checkinDetail, 'aria-label': t('pool.checkinDetails').replace('{name}', account.label) }, checkinBadge), h('div', { className: 'dca-checkin-details-body' }, checkinDetail))), h('div', { className: 'dca-pool-col-actions' }, h('div', { className: 'dca-pool-actions' }, account.health?.state === 'credentials' ? h('button', { type: 'button', className: 'dca-btn-xs', disabled: rowBusy || anyBusy || busyId !== null, onClick: () => onUpdateCredentials(account) }, t('health.update')) : null, account.health?.state === 'insufficient' ? h('span', { className: 'dca-hint' }, t('health.switch')) : null, h('button', {
                        type: 'button', className: 'dca-btn-xs',
                        disabled: account.id === active?.id || anyBusy || busyId !== null,
                        'aria-busy': rowBusy && rowAction?.kind === 'activate',
                        'aria-label': t('chip.switchTo').replace('{account}', account.label),
                        onClick: () => onActivate(account),
                    }, t('pool.activate')), h('button', {
                        type: 'button', className: 'dca-btn-xs dca-danger',
                        disabled: rowBusy || anyBusy || busyId !== null,
                        onClick: () => void onRemove(account),
                    }, t('pool.remove')))), rowBusy && rowAction?.kind === 'activate'
                        ? h('div', { className: 'dca-pool-feedback dca-pool-switching', role: 'status' }, t('pool.switching'))
                        : rowNotice?.id === account.id
                            ? h('div', { className: 'dca-pool-feedback' }, h(FeatureNotice, { notice: rowNotice }))
                            : null);
                })), editingAccount ? h(AccountNameDialog, {
                key: editingAccount.id, account: editingAccount,
                busy: anyBusy || busyId !== null,
                notice: rowNotice?.id === editingAccount.id ? rowNotice : null,
                onSave: onRename, onClose: () => setEditingId(null),
            }) : null);
        }
        // ── credentials tab ────────────────────────────────────────────────────
        function AccountTab({ status, pool, onChanged }) {
            const [busy, setBusy] = useState(null);
            const [rowAction, setRowAction] = useState(null);
            const [rowNotice, setRowNotice] = useState(null);
            const [notice, setNotice] = useState(null);
            const [updateTarget, setUpdateTarget] = useState(null);
            const preferencesPending = useRef(false);
            const [dailyCheckinEnabled, setDailyCheckinEnabled] = useState(status?.settings?.dailyCheckinEnabled === true);
            const [dailyCheckinSaving, setDailyCheckinSaving] = useState(false);
            const [routingPreferences, setRoutingPreferences] = useState(() => ({ enabled: (status?.settings?.accountAutoSwitchEnabled ?? pool?.routing?.enabled) === true, memberIds: status?.settings?.accountPoolIds ?? pool?.routing?.memberIds ?? [] }));
            const [routingSaving, setRoutingSaving] = useState(false);
            useEffect(() => {
                if (!preferencesPending.current)
                    setRoutingPreferences({ enabled: (status?.settings?.accountAutoSwitchEnabled ?? pool?.routing?.enabled) === true, memberIds: status?.settings?.accountPoolIds ?? pool?.routing?.memberIds ?? [] });
            }, [status?.settings?.accountAutoSwitchEnabled, status?.settings?.accountPoolIds, pool?.routing?.enabled, pool?.routing?.memberIds]);
            useEffect(() => {
                setDailyCheckinEnabled(status?.settings?.dailyCheckinEnabled === true);
            }, [status?.settings?.dailyCheckinEnabled]);
            const credential = status?.credential;
            const reload = onChanged;
            /** One place to report an outcome, so every action gets the same voice. */
            const report = useCallback((next) => setNotice(next), []);
            /** Download the store as a JSON file. */
            const doExport = useCallback(async () => {
                setBusy('export');
                try {
                    // POST: this route returns plaintext credentials, so it refuses GET.
                    const result = await postRoute('/accounts/export', {});
                    if (!result.ok || typeof result.text !== 'string') {
                        report({ kind: 'error', text: result.error ?? t('pool.exportFailed') });
                        return;
                    }
                    if (typeof document === 'undefined' || typeof Blob === 'undefined') {
                        report({ kind: 'error', text: t('pool.exportFailed') });
                        return;
                    }
                    const stamp = new Date();
                    const pad = (n) => String(n).padStart(2, '0');
                    const name = `codearts-accounts-${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}.json`;
                    const blob = new Blob([result.text], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const anchor = document.createElement('a');
                    anchor.href = url;
                    anchor.download = name;
                    document.body.appendChild(anchor);
                    anchor.click();
                    anchor.remove();
                    URL.revokeObjectURL(url);
                    report({ kind: 'success', text: `${t('pool.exported').replace('{name}', name)} · ${t('pool.exportHint')}` });
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            }, [report]);
            const activate = useCallback(async (account) => {
                setRowAction({ id: account.id, kind: 'activate' });
                setRowNotice(null);
                setNotice(null);
                try {
                    const result = await postRoute('/accounts/activate', { id: account.id });
                    if (!result.ok)
                        throw new Error(result.error ?? t('common.retryHint'));
                    // The composer's reading belongs to whichever account serves, so
                    // switching accounts makes it show the previous account's balance —
                    // a different number that looks like a stale one.
                    creditsChanged();
                    await reload();
                    setRowNotice({ id: account.id, kind: 'success', text: t('pool.switched').replace('{account}', account.label) });
                }
                catch (error) {
                    setRowNotice({ id: account.id, kind: 'error', text: t('pool.switchFailed').replace('{account}', account.label).replace('{error}', error.message) });
                }
                finally {
                    setRowAction(null);
                }
            }, [reload]);
            const rename = useCallback(async (account, label) => {
                setRowAction({ id: account.id, kind: 'rename' });
                setRowNotice(null);
                try {
                    const result = await postRoute('/accounts/rename', { id: account.id, label });
                    if (!result.ok)
                        throw new Error(result.error ?? t('common.retryHint'));
                    await reload();
                    setRowNotice({ id: account.id, kind: 'success', text: t('pool.nameSaved') });
                    return true;
                }
                catch (error) {
                    setRowNotice({ id: account.id, kind: 'error', text: `${t('pool.nameSaveFailed')}：${error.message}` });
                    return false;
                }
                finally {
                    setRowAction(null);
                }
            }, [reload]);
            const remove = useCallback(async (account) => {
                const ask = t('pool.removeConfirm');
                if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(ask))
                    return;
                setRowAction({ id: account.id, kind: 'remove' });
                setRowNotice(null);
                try {
                    await postRoute('/accounts/remove', { id: account.id });
                    report({ kind: 'success', text: t('pool.remove') });
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    setRowAction(null);
                }
            }, [reload, report]);
            /** Claim once for the pool after an explicit click. */
            const checkinAll = useCallback(async () => {
                setBusy('checkin');
                try {
                    const result = await postRoute('/checkin/claim-all', {});
                    const summary = result.summary;
                    if (summary) {
                        report({
                            kind: summary.failures.length === 0 ? 'success' : 'warn',
                            text: t('pool.checkinResult')
                                .replace('{claimed}', summary.claimed)
                                .replace('{failed}', summary.failures.length),
                        });
                        // A claimed bonus moves the balance, so the reading beside the
                        // composer is stale from here on. Announce only when something was
                        // actually claimed: a run that claimed nothing changed no credits,
                        // and re-reading anyway would show a spinner for no reason.
                        if (summary.claimed > 0)
                            creditsChanged();
                    }
                    else if (result.error) {
                        report({ kind: 'error', text: result.error });
                    }
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: `${t('pool.checkinFailed')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [reload, report]);
            const changeDailyCheckin = useCallback(async (enabled) => {
                if (preferencesPending.current)
                    return;
                preferencesPending.current = true;
                setDailyCheckinSaving(true);
                try {
                    const result = await postRoute('/preferences/save', { dailyCheckinEnabled: enabled });
                    if (!result.ok || typeof result.preferences?.dailyCheckinEnabled !== 'boolean')
                        throw new Error(result.error ?? t('pool.dailyCheckinFailed'));
                    setDailyCheckinEnabled(result.preferences.dailyCheckinEnabled);
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: `${t('pool.dailyCheckinFailed')}：${error.message}` });
                }
                finally {
                    preferencesPending.current = false;
                    setDailyCheckinSaving(false);
                }
            }, [dailyCheckinEnabled, reload, report]);
            const changeRouting = useCallback(async (patch) => {
                if (preferencesPending.current)
                    return;
                preferencesPending.current = true;
                setRoutingSaving(true);
                try {
                    const result = await postRoute('/preferences/save', patch);
                    const preferences = result.preferences;
                    if (!result.ok || typeof preferences?.accountAutoSwitchEnabled !== 'boolean' || !Array.isArray(preferences.accountPoolIds))
                        throw new Error(result.error ?? t('pool.autoFailed'));
                    setRoutingPreferences({ enabled: preferences.accountAutoSwitchEnabled, memberIds: preferences.accountPoolIds });
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: `${t('pool.autoFailed')}：${error.message}` });
                }
                finally {
                    preferencesPending.current = false;
                    setRoutingSaving(false);
                }
            }, [reload, report]);
            const test = useCallback(async () => {
                setBusy('test');
                setNotice(null);
                try {
                    const result = await getRoute('/test');
                    const lines = (result.steps ?? []).map((step) => `${step.ok ? '✓' : '✗'} ${step.step}：${step.detail}`);
                    setNotice({ kind: result.ok ? 'success' : 'error', text: lines.join('\n') || t('diag.none'), pre: true });
                    await onChanged();
                }
                catch (error) {
                    setNotice({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            }, [onChanged]);
            const checkAllAccounts = async () => {
                setBusy('check-all');
                setNotice(null);
                try {
                    const result = await postRoute('/accounts/check-all', {});
                    if (!result.ok || !Array.isArray(result.accounts))
                        throw new Error(result.error ?? t('common.retry'));
                    const available = result.accounts.filter((account) => account.health?.state === 'available').length;
                    const unavailable = result.accounts.length - available;
                    report({
                        kind: unavailable === 0 ? 'success' : 'warn',
                        text: t('pool.checkAllResult')
                            .replace('{total}', String(result.accounts.length))
                            .replace('{available}', String(available))
                            .replace('{unavailable}', String(unavailable)),
                    });
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            };
            const accounts = pool?.accounts ?? [];
            return h('div', { className: 'dca-page' },
            // One line for every outcome of every action on this tab, announced.
            notice
                ? h('p', {
                    className: `dca-msg dca-msg-${notice.kind === 'error' ? 'error' : notice.kind === 'success' ? 'ok' : 'warn'}`,
                    role: notice.kind === 'error' ? 'alert' : 'status',
                    'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
                }, notice.text)
                : null,
            // Keep account choice, pool preferences, batch tools and account rows
            // together; account adding and transfer controls follow the list.
            h(AccountPool, {
                pool,
                rowAction,
                rowNotice,
                // The pool takes the raw kind, not a collapsed boolean: the check-in
                // button must know whether IT is the one running so it can show
                // 「签到中…」 — a boolean cannot express that.
                busy,
                dailyCheckinEnabled,
                dailyCheckinSaving,
                routingPreferences, routingSaving, onRoutingChange: changeRouting,
                onActivate: activate,
                onRename: rename,
                onRemove: remove,
                onCheckAll: checkAllAccounts,
                onCheckinAll: checkinAll,
                onTest: accounts.length > 0 && !credential?.error ? test : null,
                onDailyCheckinChange: changeDailyCheckin,
                onUpdateCredentials: (account) => setUpdateTarget({ ...account }),
            }), h(AccountTools, {
                onChanged, onResult: report, hasAccounts: pool ? accounts.length > 0 : null, updateTarget,
                onExport: doExport, exportBusy: busy === 'export',
                disabled: busy !== null || rowAction !== null || dailyCheckinSaving || routingSaving,
            }));
        }
        function FeatureNotice({ notice }) {
            if (!notice)
                return null;
            return h('p', { className: `dca-msg dca-msg-${notice.kind === 'error' ? 'error' : 'ok'}`, role: notice.kind === 'error' ? 'alert' : 'status' }, notice.text);
        }
        // ── models tab ─────────────────────────────────────────────────────────
        /**
         * The model catalog.
         *
         * Row layout follows the reference: line one carries the enable checkbox,
         * the name, its ratio and any badge on the left, with the row's own flags on
         * the right; line two carries the facts on the left, indented to the name so
         * the two lines read as one block rather than a checkbox beside two toppled
         * fragments.
         */
        /**
         * The model catalog.
         *
         * Each row carries its own selection checkbox, live activity/load signals,
         * and capability switches. Edits are local until saved; the panel keeps
         * selection changes separate from the live catalog refresh.
         */
        const CONTEXT_OPTIONS = [
            [32768, '32K'], [65536, '64K'], [131072, '128K'], [204800, '200K'],
            [262144, '256K'], [524288, '512K'], [1048576, '1M'], [2097152, '2M'],
        ];
        function modelContextLimit(model) {
            const limit = model.defaults?.context ?? model.context;
            return Number.isSafeInteger(limit) && limit >= 1024 ? limit : null;
        }
        /** The same context choice is displayed, saved, and sent for a test. */
        function normalizeModelOverride(model, draft) {
            const override = { ...model.overrides, ...draft };
            const limit = modelContextLimit(model);
            if (override.context !== null && override.context !== undefined &&
                (!Number.isSafeInteger(override.context) || override.context < 1024 || limit === null || override.context > limit)) {
                override.context = null;
            }
            return override;
        }
        function capabilityItems(model, override) {
            const images = (model.declaredImages ?? model.supportsImages) === true && (override.images ?? model.supportsImages) === true;
            return [
                { key: 'text', label: t('cap.text'), supported: true },
                { key: 'images', label: t('cap.images'), supported: images, reason: images ? null : (model.declaredImages ?? model.supportsImages) !== true ? t('cap.unsupported') : t('cap.draftOff') },
                { key: 'tools', label: t('cap.tools'), supported: true },
                { key: 'tool-result', label: t('cap.tool-result'), supported: true, reason: t('cap.dependency') },
                ...(model.strengths?.length ? model.strengths.map(level => ({ key: `thinking:${level}`, label: `${t('cap.thinking')} · ${level}`, supported: true })) : [{ key: 'thinking', label: t('cap.thinking'), supported: false, reason: t('cap.unsupported') }]),
            ];
        }
        function capabilityConfigurationKey(model, override) {
            return JSON.stringify([model.id, override, model.declaredImages, model.supportsImages, model.strengths, model.context, model.maxOutput, model.defaultStrength]);
        }
        function ModelCapabilityTests({ model, override, disabled, onResult, onRunning, onClose }) {
            const items = capabilityItems(model, override);
            const [selected, setSelected] = useState(() => items.filter(item => item.supported).map(item => item.key));
            const [results, setResults] = useState([]);
            const [running, setRunning] = useState(false);
            const [notice, setNotice] = useState('');
            const request = useRef(null);
            const configurationKey = capabilityConfigurationKey(model, override);
            useEffect(() => {
                if (request.current) {
                    const controller = request.current;
                    request.current = null;
                    controller.abort();
                    setRunning(false);
                    onRunning(false);
                }
                setResults([]);
                setNotice('');
                setSelected(current => current.filter(key => items.some(item => item.key === key && item.supported)));
            }, [configurationKey]);
            useEffect(() => () => {
                if (!request.current)
                    return;
                const controller = request.current;
                request.current = null;
                controller.abort();
                onRunning(false);
            }, []);
            const stop = () => {
                request.current?.abort();
                request.current = null;
                setResults([]);
                setRunning(false);
                onRunning(false);
                setNotice(t('cap.cancelled'));
            };
            const run = async () => {
                if (request.current || disabled)
                    return;
                const keys = selected.filter(key => items.some(item => item.key === key && item.supported));
                if (!keys.length)
                    return;
                const controller = new AbortController();
                request.current = controller;
                setRunning(true);
                onRunning(true);
                setResults([]);
                setNotice('');
                try {
                    const result = await postRoute('/models/test', { modelId: model.id, overrides: override, capabilities: true, items: keys }, { signal: controller.signal });
                    if (request.current !== controller || controller.signal.aborted)
                        return;
                    if (!Array.isArray(result.results))
                        throw new Error(result.error ?? t('cap.invalid'));
                    const replies = result.results;
                    const seen = new Set();
                    if (replies.length !== keys.length || !replies.every(item => {
                        if (!item || !keys.includes(item.key) || seen.has(item.key) || !['passed', 'failed', 'skipped'].includes(item.status) || (item.reason !== undefined && typeof item.reason !== 'string'))
                            return false;
                        seen.add(item.key);
                        return true;
                    }))
                        throw new Error(t('cap.invalid'));
                    setResults(replies);
                    const elapsedMs = Number.isFinite(result.elapsedMs) ? Math.max(0, Math.round(result.elapsedMs)) : 0;
                    const summary = t('cap.summary').replace('{passed}', String(replies.filter(item => item.status === 'passed').length)).replace('{total}', String(replies.length)).replace('{elapsedMs}', String(elapsedMs));
                    setNotice(summary);
                    onResult({ ok: result.ok === true && replies.every(item => item.status === 'passed'), elapsedMs, results: replies, configurationKey });
                    creditsChanged();
                }
                catch (error) {
                    if (request.current === controller && !controller.signal.aborted)
                        setNotice(`${t('models.testFailed')}：${error.message}`);
                }
                finally {
                    if (request.current === controller) {
                        request.current = null;
                        setRunning(false);
                        onRunning(false);
                    }
                }
            };
            return h('section', { className: 'dca-test-panel', 'aria-label': `${t('cap.title')} — ${model.name}`, 'aria-busy': running }, h('div', { className: 'dca-pool-card-head' }, h('h3', { className: 'dca-subtitle' }, t('cap.title')), h('button', { type: 'button', className: 'dca-btn-xs', onClick: () => { if (request.current)
                    stop(); onClose(); } }, t('cap.close'))), h('p', { className: 'dca-hint' }, t('cap.hint')), h('div', null, ...items.map(item => {
                const result = results.find(entry => entry.key === item.key);
                const status = result?.status ?? (!item.supported ? 'skipped' : running && selected.includes(item.key) ? 'pending' : 'untested');
                const elapsed = Number.isFinite(result?.elapsedMs) ? ` · ${Math.max(0, Math.round(result.elapsedMs))} ms` : '';
                return h('div', { key: item.key, className: 'dca-test-item' }, h('input', { type: 'checkbox', 'data-capability-key': item.key, 'aria-label': `${t('models.test')} — ${item.label}`, checked: item.supported && selected.includes(item.key), disabled: running || !item.supported || disabled,
                    onChange: event => setSelected(current => {
                        const next = new Set(current);
                        if (event.target.checked) {
                            next.add(item.key);
                            if (item.key === 'tool-result')
                                next.add('tools');
                        }
                        else {
                            next.delete(item.key);
                            if (item.key === 'tools')
                                next.delete('tool-result');
                        }
                        return [...next];
                    }) }), h('div', { className: 'dca-test-item-main' }, h('span', null, item.label), (result?.reason || item.reason) ? h('p', { className: 'dca-test-item-reason' }, result?.reason || item.reason) : null), h('span', { className: `dca-test-status${status === 'passed' ? ' dca-msg-ok' : status === 'failed' ? ' dca-msg-error' : ' dca-hint'}` }, t(`cap.${status}`), elapsed));
            })), h('div', { className: 'dca-test-actions' }, h('span', { className: 'dca-hint', role: 'status', 'aria-live': 'polite' }, running ? t('cap.running') : notice || t('models.testHint')), running ? h('button', { type: 'button', className: 'dca-btn', onClick: stop }, t('cap.stop')) : h('button', { type: 'button', className: 'dca-btn dca-btn-primary', disabled: disabled || !selected.length, onClick: run }, t('cap.run'))));
        }
        function CatalogChanges({ changes }) {
            if (!changes?.hasChanges)
                return null;
            const added = changes.added ?? [], removed = changes.removed ?? [], changed = changes.changed ?? [];
            const value = item => item === null || item === undefined ? '—' : typeof item === 'boolean' ? t(item ? 'changes.yes' : 'changes.no') : Array.isArray(item) ? item.join(' / ') || '—' : String(item);
            return h('details', { className: 'dca-details dca-catalog-changes' }, h('summary', null, t('changes.title').replace('{added}', String(added.length)).replace('{removed}', String(removed.length)).replace('{changed}', String(changed.length)), changes.at ? ` · ${formatTime(changes.at)}` : ''), h('div', { className: 'dca-details-body' }, h('p', { className: 'dca-hint' }, t('changes.hint')), ...added.map(model => h('p', { key: `add:${model.id}`, className: 'dca-catalog-change' }, `${t('changes.added')} · ${model.name}`)), ...removed.map(model => h('p', { key: `remove:${model.id}`, className: 'dca-catalog-change' }, `${t('changes.removed')} · ${model.name}`)), ...changed.map(model => h('div', { key: `change:${model.id}`, className: 'dca-catalog-change' }, h('b', null, model.name), ...(model.fields ?? []).map(field => h('p', { key: field.field, className: 'dca-hint' }, `${t(`changes.${field.field}`)}：${value(field.before)} → ${value(field.after)}`))))));
        }
        function ModelsTab({ models, onRefresh, onSaved }) {
            const [busy, setBusy] = useState(null);
            const [query, setQuery] = useState('');
            const [filter, setFilter] = useState('all');
            const [sort, setSort] = useState('default');
            const [imagesOnly, setImagesOnly] = useState(false);
            const [reasoningOnly, setReasoningOnly] = useState(false);
            const [notice, setNotice] = useState(null);
            /** Local draft: null means "no unsaved edits". */
            const [enabledIds, setEnabledIds] = useState(null);
            const [overrides, setOverrides] = useState({});
            const [testResults, setTestResults] = useState({});
            const [capabilityId, setCapabilityId] = useState(null);
            const list = models?.models ?? [];
            const selectionIsDefault = models?.enabledIds === null || models?.enabledIds === undefined;
            // The rows as they should LOOK: the draft when there is one, the saved
            // state otherwise. Without this the first paint after an edit would snap
            // back to the saved state.
            const isEnabled = (id) => {
                if (enabledIds !== null)
                    return enabledIds.includes(id);
                // No draft: trust what the Host said about the saved selection. When it
                // sent no list at all, everything is offered.
                const saved = models?.enabledIds;
                if (Array.isArray(saved))
                    return saved.includes(id);
                return true;
            };
            const dirty = (enabledIds !== null && list.some((model) => enabledIds.includes(model.id) !== (selectionIsDefault || models.enabledIds.includes(model.id)))) ||
                Object.entries(overrides).some(([id, patch]) => {
                    const model = list.find((entry) => entry.id === id);
                    if (!model)
                        return false;
                    const saved = { images: model.supportsImages, allowOff: model.allowOff !== false, defaultStrength: model.defaultStrength, ...model.overrides };
                    return Object.entries(patch).some(([key, value]) => (value ?? undefined) !== (saved[key] ?? undefined));
                });
            const selectedIds = list.filter((model) => isEnabled(model.id)).map((model) => model.id);
            const selectedCount = selectedIds.length;
            const normalizedQuery = query.trim().toLowerCase();
            const visibleModels = list.filter((model) => (filter !== 'enabled' || isEnabled(model.id)) &&
                (!imagesOnly || (overrides[model.id]?.images ?? model.supportsImages) === true) &&
                (!reasoningOnly || model.strengths?.length > 0) &&
                (!normalizedQuery || `${model.name} ${model.id}`.toLowerCase().includes(normalizedQuery)));
            if (sort === 'ratio') {
                const ratioOf = (model) => {
                    const value = Number.parseFloat(String(model.ratio ?? '').trim().replace(/^x/i, ''));
                    return Number.isFinite(value) ? value : Infinity;
                };
                visibleModels.sort((left, right) => ratioOf(left) - ratioOf(right));
            }
            else if (sort === 'name') {
                visibleModels.sort((left, right) => left.name.localeCompare(right.name));
            }
            const toggle = useCallback((id, next) => {
                setNotice(null);
                setEnabledIds((current) => {
                    const base = current ?? (selectionIsDefault ? list.map((m) => m.id) : (models?.enabledIds ?? []));
                    return next ? [...new Set([...base, id])] : base.filter((entry) => entry !== id);
                });
            }, [list, models, selectionIsDefault]);
            const setOverride = useCallback((id, patch) => {
                setNotice(null);
                setTestResults((current) => {
                    const next = { ...current };
                    delete next[id];
                    return next;
                });
                setOverrides((current) => ({
                    ...current,
                    [id]: { ...(current[id] ?? {}), ...patch },
                }));
            }, []);
            const save = useCallback(async () => {
                setBusy('save');
                setNotice(null);
                try {
                    const payload = {
                        // A draft that matches the whole roster is the same thing as "all",
                        // and storing `null` keeps the user's intent ("everything") intact
                        // so a model the upstream adds later still appears.
                        enabledIds: enabledIds === null
                            ? (selectionIsDefault ? null : (models?.enabledIds ?? []))
                            : selectedIds.length === list.length
                                ? null
                                : selectedIds,
                        overrides: Object.fromEntries(list.map((model) => [model.id, normalizeModelOverride(model, overrides[model.id])])),
                    };
                    const result = await postRoute('/models/select', payload);
                    // NOT just `result.ok`: a mis-routed request can land on a read route
                    // that also answers `ok: true`, which makes a save look successful
                    // while nothing was written. The acknowledgement carries the counts.
                    if (result.ok && typeof result.enabled === 'number') {
                        const reloaded = await onSaved();
                        if (reloaded) {
                            setEnabledIds(null);
                            setOverrides({});
                        }
                        setNotice(reloaded
                            ? { kind: 'success', text: t('models.saved') }
                            : { kind: 'error', text: t('models.savedReloadFailed') });
                    }
                    else {
                        setNotice({ kind: 'error', text: result.error ?? t('models.saveFailed') });
                    }
                }
                catch (error) {
                    setNotice({ kind: 'error', text: `${t('models.saveFailed')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [enabledIds, overrides, list, models, onSaved, selectedIds, selectionIsDefault]);
            const discard = useCallback(() => {
                setEnabledIds(null);
                setOverrides({});
                setTestResults({});
                setNotice(null);
            }, []);
            const refresh = useCallback(async () => {
                setBusy('refresh');
                try {
                    const result = await getRoute('/refresh');
                    const reloaded = await onRefresh();
                    setNotice(result.ok && reloaded
                        ? { kind: 'success', text: t('models.refreshed') }
                        : { kind: 'error', text: result.error ?? t('models.refreshFailed') });
                }
                catch (error) {
                    setNotice({ kind: 'error', text: `${t('models.refreshFailed')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [onRefresh]);
            const source = catalogSourceLabel(models.source);
            return h('div', { className: 'dca-page dca-model-page' }, h('div', { className: 'dca-pool-card-head' }, h('div', null, h('h2', { className: 'dca-title' }, t('models.title'), dirty ? h('span', { className: 'dca-dirty' }, t('models.dirty')) : null)), h('div', { className: 'dca-pool-actions-group' }, h('span', { className: 'dca-pool-tag' }, source), h('button', { type: 'button', className: 'dca-btn', onClick: refresh, disabled: busy !== null }, busy === 'refresh' ? t('account.refreshing') : t('models.refresh')))), h('div', { className: 'dca-catalog-meta' }, h('span', null, t('models.selectedCount').replace('{enabled}', selectedCount).replace('{total}', list.length)), h('span', null, `${t('models.refreshedAt')}：${formatTime(models?.refreshedAt)}`)), h('p', { className: 'dca-hint' }, t('models.saveHint')), h(CatalogChanges, { changes: models.changes }), h('div', { className: 'dca-toolbar' }, h('input', {
                type: 'search', className: 'dca-input dca-search', value: query,
                placeholder: t('models.search'), 'aria-label': t('models.search'),
                onChange: (event) => setQuery(event.target.value),
            }), h('div', { className: 'dca-filter-group', role: 'group', 'aria-label': t('models.title') }, ...[['all', 'models.all'], ['enabled', 'models.enabledOnly']].map(([value, key]) => h('button', { type: 'button', key: value, className: 'dca-filter',
                'aria-pressed': filter === value, onClick: () => setFilter(value),
            }, t(key)))), h('select', { className: 'dca-input dca-sort', value: sort, 'aria-label': t('models.sort'),
                onChange: (event) => setSort(event.target.value),
            }, ...[['default', 'models.sortDefault'], ['ratio', 'models.sortRatio'], ['name', 'models.sortName']].map(([value, key]) => h('option', { key: value, value }, t(key))))), h('div', { className: 'dca-capability-filters' }, h('label', { className: 'dca-row' }, h('input', { type: 'checkbox', checked: imagesOnly, onChange: (event) => setImagesOnly(event.target.checked) }), t('models.imagesOnly')), h('label', { className: 'dca-row' }, h('input', { type: 'checkbox', checked: reasoningOnly, onChange: (event) => setReasoningOnly(event.target.checked) }), t('models.reasoningOnly'))), h('details', { className: 'dca-details' }, h('summary', null, t('models.about')), h('div', { className: 'dca-details-body' }, h('p', { className: 'dca-hint' }, t('models.hint')), h('p', { className: 'dca-hint' }, t('models.pickerHint')))), models?.error ? h('p', { className: 'dca-msg dca-msg-warn' }, models.error) : null, h('div', { className: 'dca-models' }, list.length === 0
                ? h('p', { className: 'dca-hint' }, t('models.empty'))
                : visibleModels.length === 0
                    ? h('div', { className: 'dca-empty', role: 'status' }, h('p', { className: 'dca-hint' }, t('models.noMatches')), h('button', { type: 'button', className: 'dca-btn', onClick: () => { setQuery(''); setFilter('all'); setImagesOnly(false); setReasoningOnly(false); } }, t('models.clearFilters')))
                    : h(React.Fragment, null, ...visibleModels.map((model) => {
                        const on = isEnabled(model.id);
                        const override = normalizeModelOverride(model, overrides[model.id]);
                        const images = typeof override.images === 'boolean' ? override.images : model.supportsImages;
                        const strengths = model.strengths ?? [];
                        const preferredStrength = override.defaultStrength ?? model.defaultStrength;
                        const defaultStrength = strengths.includes(preferredStrength) ? preferredStrength : strengths[0];
                        const savedTestResult = testResults[model.id];
                        const testResult = savedTestResult?.configurationKey === capabilityConfigurationKey(model, override) ? savedTestResult : null;
                        const contextLimit = modelContextLimit(model);
                        const contextChoices = new Map(CONTEXT_OPTIONS.filter(([value]) => contextLimit !== null && value <= contextLimit));
                        if (contextLimit !== null) {
                            if (!contextChoices.has(contextLimit))
                                contextChoices.set(contextLimit, formatTokens(contextLimit));
                            if (typeof override.context === 'number' && !contextChoices.has(override.context)) {
                                contextChoices.set(override.context, formatTokens(override.context));
                            }
                        }
                        const contextOptions = [...contextChoices].sort((left, right) => left[0] - right[0]);
                        const promo = model.promo;
                        const promoTone = ['success', 'info', 'warning', 'neutral'].includes(promo?.tone) ? promo.tone : 'neutral';
                        const promoIsHalfPrice = promo?.label === '限时半价' || promo?.labelEn === 'Limited-time half price';
                        const promoLabel = promoIsHalfPrice
                            ? t('models.promo.halfPrice')
                            : isChinese() ? promo?.label : (promo?.labelEn || promo?.label);
                        const promoTitle = promo?.tooltip?.[isChinese() ? 'zh' : 'en'] || promo?.tooltip?.zh || promo?.tooltip?.en || promoLabel;
                        return h('div', { key: model.id, className: `dca-model${on ? '' : ' dca-model-off'}` }, h('div', { className: 'dca-model-head' }, h('div', { className: 'dca-model-name' }, h('input', {
                            type: 'checkbox',
                            checked: on,
                            'aria-label': model.name,
                            className: 'dca-model-check',
                            disabled: busy !== null,
                            onChange: (event) => toggle(model.id, event.target.checked),
                        }), h('b', null, model.name), model.ratio
                            ? h('span', { className: 'dca-model-ratio' }, `x${String(model.ratio).replace(/x$/i, '')}`)
                            : null, promo ? h('span', { className: 'dca-model-signals' }, h('span', {
                            className: `dca-model-promo dca-model-promo-${promoTone}${promoIsHalfPrice ? ' dca-model-promo-half' : ''}`,
                            style: promoColorStyle(promo.color),
                            title: promoTitle,
                        }, promoLabel)) : null), h('div', { className: 'dca-model-controls' }, h('label', { className: `dca-model-flag${images === true ? ' dca-model-flag-on' : ''}` }, h('input', {
                            type: 'checkbox',
                            checked: images === true,
                            disabled: !on || busy !== null,
                            onChange: (event) => setOverride(model.id, { images: event.target.checked }),
                        }), t('models.images')), strengths.length
                            ? h('label', { className: `dca-model-flag${(override.allowOff ?? model.allowOff) !== false ? ' dca-model-flag-on' : ''}` }, h('input', {
                                type: 'checkbox',
                                checked: (override.allowOff ?? model.allowOff) !== false,
                                disabled: !on || busy !== null,
                                onChange: (event) => setOverride(model.id, { allowOff: event.target.checked }),
                            }), t('models.allowOff'))
                            : null)), h('div', { className: 'dca-model-details' }, h('div', { className: 'dca-model-meta' }, h('span', { className: 'dca-num' }, `${t('models.colContext')} ${formatTokens(model.context)}`), h('span', { className: 'dca-num' }, `${t('models.colOutput')} ${formatTokens(model.maxOutput)}`),
                        // The default thinking level is a CHOICE, not a caption:
                        // a user running a reasoning model wants to decide how
                        // much it thinks before each request, and the picker
                        // cannot express a per-model default on its own.
                        strengths.length
                            ? h('label', { className: 'dca-effort' }, h('span', null, t('models.effort')), h('select', {
                                className: 'dca-effort-select',
                                value: defaultStrength,
                                disabled: !on || busy !== null,
                                'aria-label': `${t('models.effort')} — ${model.name}`,
                                onChange: (event) => setOverride(model.id, { defaultStrength: event.target.value }),
                            }, ...strengths.map((level) => h('option', { key: level, value: level }, effortLabel(level)))))
                            : null)), h('div', { className: 'dca-model-tools' }, h('label', { className: 'dca-model-context' }, h('span', null, t('models.contextLength')), h('select', {
                            className: 'dca-effort-select',
                            value: override.context ?? '',
                            'aria-label': `${t('models.contextLength')} — ${model.name}`,
                            disabled: busy !== null,
                            onChange: (event) => setOverride(model.id, { context: event.target.value === '' ? null : Number(event.target.value) }),
                        }, h('option', { value: '' }, contextLimit === null ? t('models.contextDefault') : `${t('models.contextDefault')}（${formatTokens(contextLimit)}）`), ...contextOptions.map(([value, label]) => h('option', { key: value, value }, label)))), h('button', {
                            type: 'button', className: 'dca-btn dca-model-test',
                            'aria-label': `${t('models.test')} — ${model.name}`,
                            title: t('models.testHint'),
                            disabled: busy !== null,
                            onClick: () => { if (busy === null)
                                setCapabilityId(current => current === model.id ? null : model.id); },
                        }, busy === `test:${model.id}` ? t('account.testing') : t('models.test'))), testResult ? h('p', {
                            className: `dca-model-feedback dca-msg-${testResult.ok ? 'ok' : 'error'}`,
                            role: testResult.ok ? 'status' : 'alert',
                        }, testResult.ok
                            ? testResult.results ? t('cap.summary').replace('{passed}', String(testResult.results.filter(item => item.status === 'passed').length)).replace('{total}', String(testResult.results.length)).replace('{elapsedMs}', String(testResult.elapsedMs)) : t('models.testSuccess').replace('{elapsedMs}', testResult.elapsedMs)
                            : testResult.results ? t('cap.summary').replace('{passed}', String(testResult.results.filter(item => item.status === 'passed').length)).replace('{total}', String(testResult.results.length)).replace('{elapsedMs}', String(testResult.elapsedMs)) : `${t('models.testFailed')}：${testResult.error}`) : null, capabilityId === model.id ? h(ModelCapabilityTests, { key: model.id, model, override, disabled: busy !== null && busy !== `test:${model.id}`, onRunning: running => setBusy(running ? `test:${model.id}` : null), onResult: result => setTestResults(current => ({ ...current, [model.id]: result })), onClose: () => setCapabilityId(null) }) : null);
                    }))), h('p', { className: 'dca-hint' }, t('models.footnote')),
            // The action bar is ALWAYS present and merely disabled when there is
            // nothing to save. A bar that appears only once something is dirty moves
            // under the pointer exactly when the user is looking for it.
            h('div', { className: 'dca-model-actions' }, h('div', { className: 'dca-save-feedback' }, h('span', { className: 'dca-save-status', role: 'status', 'aria-live': 'polite' }, busy === 'save' ? t('account.saving') : selectedCount === 0 ? t('models.needOne') : t(dirty ? 'models.unsaved' : 'models.clean')), h(FeatureNotice, { notice })), h('div', { className: 'dca-model-actions-buttons' }, h('button', {
                type: 'button',
                className: 'dca-btn',
                disabled: !dirty || busy !== null,
                onClick: discard,
            }, t('models.discard')), h('button', {
                type: 'button',
                className: 'dca-btn dca-btn-primary',
                // Never let the last enabled model be removed: an empty picker
                // has no model to select and no way back from inside the picker.
                disabled: !dirty || busy !== null || selectedCount === 0,
                onClick: save,
            }, busy === 'save' ? t('account.saving') : t('models.save')))));
        }
        // ── activity tab ───────────────────────────────────────────────────────
        function ActivityTab({ active }) {
            const [records, setRecords] = useState(null);
            const [limit, setLimit] = useState(200);
            const [category, setCategory] = useState('all');
            const [result, setResult] = useState('all');
            const [busy, setBusy] = useState(null);
            const [error, setError] = useState(null);
            const [notice, setNotice] = useState(null);
            const request = useRef(null);
            const operation = useRef({ clearing: false, generation: 0 });
            const load = useCallback(async () => {
                if (operation.current.clearing)
                    return;
                request.current?.abort();
                const controller = new AbortController();
                const generation = operation.current.generation;
                request.current = controller;
                setBusy('refresh');
                setError(null);
                setNotice(null);
                try {
                    const value = await getRoute('/activities', { signal: controller.signal });
                    if (controller.signal.aborted || generation !== operation.current.generation)
                        return;
                    if (!value?.ok || !Array.isArray(value.records))
                        throw new Error();
                    setRecords(value.records);
                    setLimit(Number.isInteger(value.limit) && value.limit > 0 ? value.limit : 200);
                }
                catch {
                    if (!controller.signal.aborted)
                        setError(t('activity.failed'));
                }
                finally {
                    if (request.current === controller) {
                        request.current = null;
                        setBusy(null);
                    }
                }
            }, []);
            useEffect(() => {
                if (active)
                    void load();
                return () => request.current?.abort();
            }, [active, load]);
            const clear = async () => {
                if (busy || operation.current.clearing || !records?.length || !window.confirm(t('activity.clearConfirm')))
                    return;
                operation.current.clearing = true;
                operation.current.generation += 1;
                request.current?.abort();
                request.current = null;
                setBusy('clear');
                setError(null);
                setNotice(null);
                try {
                    const value = await postRoute('/activities/clear', {});
                    if (!value?.ok)
                        throw new Error();
                    setRecords([]);
                    setNotice({ kind: 'success', text: t('activity.cleared') });
                }
                catch {
                    setError(t('activity.failed'));
                }
                finally {
                    operation.current.clearing = false;
                    setBusy(null);
                }
            };
            const visible = (records ?? []).filter((entry) => (category === 'all' || entry.category === category) && (result === 'all' || entry.status === result));
            const detailText = (details = {}) => {
                const parts = ['added', 'updated', 'skipped', 'total', 'enabled', 'claimed', 'failed', 'available', 'unavailable', 'attempted']
                    .filter((key) => Number.isInteger(details[key]) && details[key] >= 0)
                    .map((key) => t(`activity.detail.${key}`).replace('{count}', String(details[key])));
                if (['credentials', 'network', 'rate_limited', 'insufficient', 'gateway', 'unknown'].includes(details.reason))
                    parts.push(t(`health.${details.reason}`));
                return parts.join(' · ');
            };
            return h('div', { className: 'dca-page' }, h('div', { className: 'dca-pool-card-head' }, h('h2', { className: 'dca-title' }, t('activity.title')), h('div', { className: 'dca-row' }, h('button', { type: 'button', className: 'dca-btn', disabled: busy !== null, onClick: load }, busy === 'refresh' ? t('common.loading') : t('activity.refresh')), h('button', { type: 'button', className: 'dca-btn dca-danger', disabled: busy !== null || !records?.length, onClick: clear }, busy === 'clear' ? t('common.loading') : t('activity.clear')))), h('p', { className: 'dca-hint' }, t('activity.hint').replace('{limit}', String(limit))), h(FeatureNotice, { notice }), records === null ? h(Pending, { error, onRetry: load }) : h(React.Fragment, null, error ? h('p', { className: 'dca-msg dca-msg-error', role: 'alert' }, error) : null, h('div', { className: 'dca-activity-filters' }, h('label', null, t('activity.category'), h('select', { className: 'dca-input', value: category, onChange: (event) => setCategory(event.target.value) }, ...['all', 'account', 'models', 'checkin', 'system'].map((value) => h('option', { key: value, value }, t(`activity.${value}`))))), h('label', null, t('activity.status'), h('select', { className: 'dca-input', value: result, onChange: (event) => setResult(event.target.value) }, ...['all', 'success', 'warning', 'error'].map((value) => h('option', { key: value, value }, t(`activity.${value}`)))))), h('p', { className: 'dca-hint', role: 'status' }, t('activity.count').replace('{shown}', String(visible.length)).replace('{total}', String(records.length))), visible.length ? h('ol', { className: 'dca-activity-list', 'aria-label': t('activity.title'), 'aria-busy': busy === 'refresh' }, ...visible.map((entry) => {
                const detail = detailText(entry.details);
                return h('li', { key: entry.id, className: 'dca-activity-item' }, h('div', { className: 'dca-activity-head' }, h('strong', null, t(STRINGS[`activity.action.${entry.action}`] ? `activity.action.${entry.action}` : 'activity.unknown')), h('span', { className: `dca-activity-result dca-activity-result-${entry.status}` }, t(`activity.${entry.status}`)), h('time', { className: 'dca-activity-time', dateTime: new Date(entry.at).toISOString() }, formatTime(entry.at))), detail ? h('p', { className: 'dca-activity-detail' }, detail) : null);
            })) : h('p', { className: 'dca-hint' }, t(records.length ? 'activity.noMatch' : 'activity.empty'))));
        }
        // ── diagnostics tab ────────────────────────────────────────────────────
        function DiagnosticsTab({ status, account, accountError }) {
            const [copyNotice, setCopyNotice] = useState(null);
            const [reportOpen, setReportOpen] = useState(false);
            const reportText = JSON.stringify(diagnosticReport(status, account), null, 2);
            const catalogSummary = status.catalog?.source === 'fallback' ? 'diag.catalogFallback'
                : status.catalog?.source === 'cache' ? 'diag.catalogCached'
                    : status.catalog?.source === 'gateway' && !status.catalog.error ? 'diag.catalogSynced'
                        : 'diag.catalogIssue';
            const errors = [status?.credential?.error, status?.catalog?.error, account?.error, accountError].filter(Boolean);
            const copyReport = async () => {
                try {
                    if (!navigator.clipboard?.writeText)
                        throw new Error('clipboard unavailable');
                    await navigator.clipboard.writeText(reportText);
                    setCopyNotice({ kind: 'success', text: t('diag.copied') });
                }
                catch {
                    setReportOpen(true);
                    setCopyNotice({ kind: 'error', text: t('diag.copyFailed') });
                }
            };
            // `mono` marks a machine value a user copies verbatim; `bad` marks a field
            // that is reporting a failure, so a wall of same-coloured rows still shows
            // where the problem is. Both are the reference's own conventions.
            const rows = [
                { label: t('diag.provider'), value: status?.provider ?? '—' },
                { label: t('diag.gateway'), value: status?.settings?.gateway ?? t('diag.gatewayDefault'), mono: true },
                { label: t('diag.credentialPath'), value: status?.credential?.pathInUse ?? status?.credential?.path ?? '—', mono: true },
                { label: t('models.source'), value: catalogSourceLabel(status?.catalog?.source) },
                { label: t('models.count'), value: String(status?.catalog?.models ?? 0) },
                { label: t('models.refreshedAt'), value: formatTime(status?.catalog?.refreshedAt) },
                {
                    label: t('diag.catalogError'),
                    value: status?.catalog?.error ?? t('diag.none'),
                    bad: Boolean(status?.catalog?.error),
                },
                {
                    label: t('diag.credentialError'),
                    value: status?.credential?.error ?? t('diag.none'),
                    bad: Boolean(status?.credential?.error),
                },
                // The settings-page gates, reported rather than guessed: without a Config
                // schema the Host emits no namespace, and Settings → Models then hides
                // this provider's row with no error anywhere.
                {
                    label: t('diag.configSchema'),
                    value: status?.registration?.configSchema
                        ? (status.registration.settingsNs ?? t('diag.none'))
                        : t('diag.schemaMissing'),
                    bad: status?.registration?.configSchema !== true,
                    mono: status?.registration?.configSchema === true,
                },
            ];
            return h('div', { className: 'dca-page' }, h('div', { className: 'dca-pool-card-head' }, h('h2', { className: 'dca-title' }, t('diag.title')), h('button', { type: 'button', className: 'dca-btn', onClick: copyReport }, t('diag.copy'))), copyNotice ? h('p', { className: `dca-msg dca-msg-${copyNotice.kind === 'error' ? 'error' : 'ok'}`, role: 'status' }, copyNotice.text) : null, h('div', { className: 'dca-diagnostic-summary' }, h('div', { className: 'dca-summary-item' }, h('strong', null, t(status?.credential?.error ? 'diag.credentialIssue' : status?.credential?.configured ? 'diag.configured' : 'diag.notConfigured')), h('p', { className: 'dca-hint' }, status?.credential?.sourceLabel ?? t('account.sourceNone'))), h('div', { className: 'dca-summary-item' }, h('strong', null, t(catalogSummary)), h('p', { className: 'dca-hint' }, `${t('models.count')}：${status?.catalog?.models ?? 0}`), h('p', { className: 'dca-hint' }, `${t('models.refreshedAt')}：${formatTime(status?.catalog?.refreshedAt)}`)), h('div', { className: 'dca-summary-item' }, h('strong', null, t('diag.errors')), h('p', { className: errors.length ? 'dca-hint dca-danger' : 'dca-hint' }, errors.join('；') || t(account || accountError ? 'diag.noErrors' : 'common.loading')))), h('details', { className: 'dca-card dca-details' }, h('summary', null, t('diag.details')), h('div', { className: 'dca-diag' }, ...rows.map((row) => h('div', { key: row.label, className: 'dca-diag-row' }, h('span', { className: 'dca-diag-label' }, row.label), h('span', { className: `dca-diag-value${row.mono ? ' dca-diag-mono' : ''}${row.bad ? ' dca-diag-bad' : ''}` }, row.value))))), h('details', { className: 'dca-card dca-details', open: reportOpen, onToggle: (event) => setReportOpen(event.currentTarget.open) }, h('summary', null, t('diag.reportTitle')), h('p', { className: 'dca-hint' }, t('diag.reportHint')), h('pre', { className: 'dca-pre', tabIndex: 0 }, reportText)));
        }
        // ── the settings nav glyph ────────────────────────────────────────────
        /**
         * The row's icon.
         *
         * The shell asks for a square edge and says whether this row is selected;
         * honouring both keeps the glyph on the same rhythm as the built-in rows'
         * own icons. It is registered under the SAME id as the settings section —
         * that pairing is how the shell knows which row the glyph belongs to, and an
         * unmatched id never renders at all.
         */
        function NavIcon(props) {
            const edge = typeof props?.size === 'number' ? props.size : 16;
            return h('img', {
                src: NAV_ICON,
                alt: '',
                'aria-hidden': true,
                width: edge,
                height: edge,
                style: {
                    display: 'block',
                    borderRadius: '4px',
                    flexShrink: 0,
                    opacity: props?.active === false ? 0.75 : 1,
                },
            });
        }
        /** Small line icons that follow each tab's active text colour. */
        function SettingsTabIcon({ kind }) {
            const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
            const shapes = {
                account: [
                    h('circle', { cx: 9, cy: 7, r: 3.5, ...common }),
                    h('path', { d: 'M2.5 20v-1.2a6.5 6.5 0 0 1 13 0V20M17 4.2a3.5 3.5 0 0 1 0 6.6M18.5 14a5.2 5.2 0 0 1 3 4.8V20', ...common }),
                ],
                models: [
                    h('path', { d: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5', ...common }),
                ],
                activity: [
                    h('path', { d: 'M2 12h4l3-8 4 16 3-8h6', ...common }),
                ],
                diagnostics: [
                    h('path', { d: 'M9.9 2.8a3 3 0 0 1 4.2 0l7.1 7.1a3 3 0 0 1 0 4.2l-7.1 7.1a3 3 0 0 1-4.2 0l-7.1-7.1a3 3 0 0 1 0-4.2l7.1-7.1Z', ...common }),
                    h('path', { d: 'M12 8v5m0 3h.01', ...common }),
                ],
            };
            return h('svg', { className: 'dca-tab-icon', viewBox: '0 0 24 24', 'aria-hidden': true }, ...(shapes[kind] ?? []));
        }
        // ── the settings page ──────────────────────────────────────────────────
        function SettingsPage() {
            const [tab, setTab] = useState('account');
            const [data, setData] = useState({});
            const [errors, setErrors] = useState({});
            const requests = useRef(new Map());
            const tabButtons = useRef({});
            const panelId = React.useId();
            const loadRoute = useCallback(async (path, background = false) => {
                const previous = requests.current.get(path);
                if (previous && background)
                    return false;
                previous?.abort();
                const controller = new AbortController();
                requests.current.set(path, controller);
                setErrors((current) => ({ ...current, [path]: null }));
                try {
                    const value = await getRoute(path, { signal: controller.signal });
                    if (controller.signal.aborted)
                        return false;
                    if (!value || (path !== '/account' && value.ok !== true)) {
                        throw new Error(value?.error ?? t('common.retryHint'));
                    }
                    setData((current) => ({ ...current, [path]: mergeCredits(path, current[path], value) }));
                    return true;
                }
                catch (error) {
                    if (!controller.signal.aborted) {
                        setData((current) => ({ ...current, [path]: staleCredits(path, current[path]) }));
                        setErrors((current) => ({ ...current, [path]: `${path}：${error.message}` }));
                    }
                    return false;
                }
                finally {
                    if (requests.current.get(path) === controller)
                        requests.current.delete(path);
                }
            }, []);
            const loadAll = useCallback((background = false) => Promise.all(['/status', '/models', '/account', '/accounts'].map((path) => loadRoute(path, background))), [loadRoute]);
            const loadModels = useCallback(() => loadRoute('/models'), [loadRoute]);
            const refreshModels = useCallback(() => {
                void loadRoute('/status', true);
                return loadModels();
            }, [loadModels, loadRoute]);
            useEffect(() => {
                void loadAll(true);
                const timer = setInterval(() => void loadAll(true), 5 * 60 * 1000);
                const activeRequests = requests.current;
                return () => {
                    clearInterval(timer);
                    for (const controller of activeRequests.values())
                        controller.abort();
                    activeRequests.clear();
                };
            }, [loadAll]);
            const status = data['/status'];
            const models = data['/models'];
            const account = data['/account'];
            const pool = data['/accounts'];
            const tabs = [
                { id: 'account', count: Array.isArray(pool?.accounts) ? pool.accounts.length : null, paths: ['/accounts'], content: pool && h(AccountTab, { status, pool, onChanged: loadAll }) },
                { id: 'models', count: Array.isArray(models?.models) ? models.models.length : null, paths: ['/models'], content: models && h(ModelsTab, { models, onRefresh: refreshModels, onSaved: loadModels }) },
                { id: 'activity', count: null, paths: [], content: h(ActivityTab, { active: tab === 'activity' }) },
                { id: 'diagnostics', count: null, paths: ['/status', '/account'], content: status && h(DiagnosticsTab, { status, account, accountError: errors['/account'] }) },
            ];
            return h('div', { className: 'dca-page dca-settings' }, h('header', { className: 'dca-brand' }, h('div', { className: 'dca-brand-main' }, h('img', { className: 'dca-brand-icon', src: NAV_ICON, alt: '' }), h('div', { className: 'dca-brand-copy' }, h('h1', { className: 'dca-brand-title' }, t('brand.title')), h('p', { className: 'dca-brand-subtitle' }, t('brand.subtitle')))), h('div', { className: 'dca-brand-actions' }, h('a', { className: 'dca-brand-encourage', href: 'https://github.com/Jensen0925/dsh-codearts-dock', target: '_blank', rel: 'noopener noreferrer' }, t('brand.encourage'), h('span', { className: 'dca-brand-star', 'aria-hidden': true }, '★')), h('span', { className: 'dca-brand-version' }, t('brand.version')))), h('div', { role: 'tablist', className: 'dca-tabs', 'aria-label': t('nav.label') }, ...tabs.map(({ id, count }, index) => h('button', {
                key: id,
                type: 'button',
                role: 'tab',
                id: `${panelId}-tab-${id}`,
                ref: (button) => { tabButtons.current[id] = button; },
                'aria-selected': tab === id,
                'aria-controls': `${panelId}-panel-${id}`,
                tabIndex: tab === id ? 0 : -1,
                className: `dca-tab${tab === id ? ' dca-tab-on' : ''}`,
                onClick: () => setTab(id),
                onKeyDown: (event) => {
                    let nextIndex;
                    switch (event.key) {
                        case 'ArrowRight':
                            nextIndex = (index + 1) % tabs.length;
                            break;
                        case 'ArrowLeft':
                            nextIndex = (index - 1 + tabs.length) % tabs.length;
                            break;
                        case 'Home':
                            nextIndex = 0;
                            break;
                        case 'End':
                            nextIndex = tabs.length - 1;
                            break;
                        default: return;
                    }
                    event.preventDefault();
                    const next = tabs[nextIndex].id;
                    setTab(next);
                    tabButtons.current[next]?.focus();
                },
            }, h('span', { className: 'dca-tab-content' }, h(SettingsTabIcon, { kind: id }), h('span', null, t(`tab.${id}`)), count !== null ? h('span', { className: 'dca-tab-count' }, String(count)) : null)))),
            // Keep the panels mounted so navigation preserves edits and filters.
            ...tabs.map(({ id, paths, content }) => {
                const error = paths.map((path) => errors[path]).filter(Boolean).join('；');
                const retry = () => Promise.all(paths.filter((path) => !data[path] || errors[path]).map((path) => loadRoute(path)));
                return h('div', { key: id, role: 'tabpanel', id: `${panelId}-panel-${id}`, 'aria-labelledby': `${panelId}-tab-${id}`, hidden: tab !== id, tabIndex: 0 }, content ?? h(Pending, { error, onRetry: retry }), content && error ? h('div', { className: 'dca-section-error' }, h('p', { className: 'dca-msg dca-msg-error', role: 'alert' }, error), h('button', { type: 'button', className: 'dca-btn', onClick: retry }, t('common.retry'))) : null);
            }));
        }
        // ── the composer chip ──────────────────────────────────────────────────
        /**
         * The credit reading beside the composer.
         *
         * Rendered as a slot entry inside the composer dock, so it takes the
         * space the Host allocates instead of floating over other controls.
         */
        /**
         * Display names for reasoning levels.
         *
         * The picker already localises these via the adapter's reasoning metadata;
         * the model page printed the raw id, so the same level read `high` in one
         * place and 高 in the other.
         */
        const EFFORT_LABELS = {
            off: ['关闭', 'Off'],
            low: ['低', 'Low'],
            medium: ['中', 'Medium'],
            high: ['高', 'High'],
            max: ['最高', 'Max'],
            xhigh: ['极高', 'Extra high'],
        };
        /** One reasoning level in the active language, falling back to its id. */
        function effortLabel(id) {
            const pair = EFFORT_LABELS[id];
            if (!pair)
                return id;
            return isChinese() ? pair[0] : pair[1];
        }
        /** Credits with the grouping a balance deserves: 7,424.92. */
        function formatCredits(value) {
            const n = Number(value);
            if (!Number.isFinite(n))
                return '—';
            return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
        }
        /**
         * Which colour the row's dot takes.
         *
         * Red marks a known credential or balance problem. Amber marks a probe
         * error or unconfirmed health; healthy accounts need no extra status text.
         */
        function dotTone(account) {
            const state = account.health?.state;
            if (state === 'credentials' || state === 'insufficient')
                return ' dca-pop-dot-bad';
            if (account.creditStale || account.error || (state && state !== 'available'))
                return ' dca-pop-dot-warn';
            return ' dca-pop-dot-ok';
        }
        function ComposerChip(props) {
            const [accountInfo, setAccountInfo] = useState(null);
            const [open, setOpen] = useState(false);
            const [busy, setBusy] = useState(false);
            const container = useRef(null);
            const panel = useRef(null);
            const [panelOffset, setPanelOffset] = useState(0);
            const loadSequence = useRef(0);
            const [now, setNow] = useState(Date.now());
            const [actionNotice, setActionNotice] = useState(null);
            const [switchingId, setSwitchingId] = useState(null);
            const openSettings = props?.openSettings;
            // Only speak up when this session is actually pointed at a 码道 model.
            // Without this the readout would sit in every session's composer,
            // including sessions that can never route a request here — noise for
            // anyone not using this provider, and a misleading figure for anyone
            // who is using a different one.
            //
            // `next` wins over `lastUsed`: a selection that has landed but not yet
            // been sent is still the one the composer is displaying. Both are
            // optional, so a host without this projection simply renders the pill
            // (fail-open) rather than hiding a working readout.
            const projection = props?.useProjection ? props.useProjection('modelSelection') : undefined;
            const selected = projection?.next ?? projection?.lastUsed;
            const selectedProvider = typeof selected?.provider === 'string' ? selected.provider : undefined;
            const ownsSelection = selectedProvider === undefined || selectedProvider === PROVIDER_ID;
            const load = useCallback(async () => {
                const sequence = ++loadSequence.current;
                const [accountR, poolR] = await Promise.allSettled([getRoute('/account'), getRoute('/accounts')]);
                if (sequence !== loadSequence.current)
                    return;
                setNow(Date.now());
                setAccountInfo((previous) => {
                    const accountOk = accountR.status === 'fulfilled' && (accountR.value?.ok === true || accountR.value?.stage === 'credentials');
                    const poolOk = poolR.status === 'fulfilled' && poolR.value?.ok === true && Array.isArray(poolR.value.accounts);
                    const account = accountOk
                        ? mergeCredits('/account', previous, accountR.value)
                        : staleCredits('/account', previous) ?? { ok: false, stage: 'gateway' };
                    return {
                        ...account,
                        pool: poolOk ? mergeCredits('/accounts', previous?.pool, poolR.value) : staleCredits('/accounts', previous?.pool),
                        accountReadFailed: !accountOk || accountR.value?.ok !== true || !accountR.value?.credit,
                        poolReadFailed: !poolOk,
                    };
                });
            }, []);
            useEffect(() => {
                // Nothing is fetched while another provider is selected: the readout is
                // hidden then, and a 5-minute poll would ask the gateway on behalf of
                // every session in the app.
                if (!ownsSelection)
                    return undefined;
                void load();
                const timer = setInterval(() => void load(), 5 * 60 * 1000);
                // Claiming a bonus on the settings page changes the balance; without
                // this the figure here would stay wrong until the next poll.
                const unsubscribe = onCreditsChanged(() => { void load(); });
                return () => {
                    clearInterval(timer);
                    unsubscribe();
                    loadSequence.current += 1;
                };
            }, [load, ownsSelection]);
            useEffect(() => {
                if (!open)
                    return undefined;
                setNow(Date.now());
                const timer = setInterval(() => setNow(Date.now()), 30000);
                return () => clearInterval(timer);
            }, [open]);
            // Keep the right-aligned panel inside the viewport when the composer
            // wraps its controls or the trigger sits near the left edge.
            useEffect(() => {
                if (!open)
                    return undefined;
                const reposition = () => {
                    const anchor = container.current?.getBoundingClientRect?.();
                    const bounds = panel.current?.getBoundingClientRect?.();
                    if (!anchor || !bounds)
                        return;
                    const preferredLeft = anchor.right - bounds.width;
                    const left = Math.max(16, Math.min(preferredLeft, window.innerWidth - bounds.width - 16));
                    setPanelOffset(left - preferredLeft);
                };
                reposition();
                window.addEventListener?.('resize', reposition);
                return () => window.removeEventListener?.('resize', reposition);
            }, [open]);
            // Closing on an outside click keeps the panel from being modal: it is a
            // reading, not a task.
            useEffect(() => {
                if (!open)
                    return undefined;
                const onDown = (event) => {
                    if (container.current && !container.current.contains(event.target))
                        setOpen(false);
                };
                const onKey = (event) => {
                    if (event.key === 'Escape')
                        setOpen(false);
                };
                document.addEventListener('mousedown', onDown);
                document.addEventListener('keydown', onKey);
                return () => {
                    document.removeEventListener('mousedown', onDown);
                    document.removeEventListener('keydown', onKey);
                };
            }, [open]);
            const refresh = useCallback(async () => {
                setBusy(true);
                setActionNotice(null);
                try {
                    await load();
                }
                finally {
                    setBusy(false);
                }
            }, [load]);
            /** Move the pool to another account; the panel's rows call this. */
            const activateAccount = useCallback(async (account) => {
                setBusy(true);
                setActionNotice(null);
                setSwitchingId(account.id);
                loadSequence.current += 1;
                try {
                    const result = await postRoute('/accounts/activate', { id: account.id });
                    if (!result.ok)
                        throw new Error(result.error ?? t('common.retry'));
                    // The previous headline belongs to another account, even if the next read fails.
                    setAccountInfo((previous) => previous ? { ...previous, credit: null, creditCheckedAt: null, creditStale: false, creditIdentity: null, accountId: account.id, source: undefined,
                        pool: previous.pool ? { ...previous.pool, accounts: previous.pool.accounts.map((entry) => ({ ...entry, active: entry.id === account.id })) } : null,
                    } : previous);
                    await load();
                    setActionNotice({ kind: 'success', text: t('pool.switched').replace('{account}', account.label) });
                }
                catch (error) {
                    setActionNotice({ kind: 'error', text: t('pool.switchFailed').replace('{account}', account.label).replace('{error}', error.message) });
                }
                finally {
                    setBusy(false);
                    setSwitchingId(null);
                }
            }, [load]);
            const accounts = accountInfo?.pool?.accounts ?? [];
            const refreshing = busy && switchingId === null;
            const refreshFailed = accountInfo?.accountReadFailed || accountInfo?.poolReadFailed || accountInfo?.creditStale || accounts.some((account) => account.creditStale);
            // Nothing to show until the Host answers, and nothing to show when no
            // credential is configured: an empty pill on every composer would be
            // noise for anyone not using this provider.
            if (!accountInfo || accountInfo.composerChip === false)
                return null;
            if (!ownsSelection)
                return null;
            // With a 码道 model selected but no usable credential, saying nothing was
            // the worst option: the user picked this provider and the readout simply
            // is not there. Show the state and where to fix it instead.
            const hasCredential = accountInfo?.ok === true || accountInfo?.source || accountInfo?.account || accountInfo?.stage === 'gateway';
            if (!hasCredential) {
                const body = [
                    h('span', { key: 'm', 'aria-hidden': true, className: 'dca-chip-mark' }, '◈'),
                    h('span', { key: 'l' }, t('chip.noCredential')),
                ];
                // No credential: the pill becomes the way to fix that. The jump is
                // soft-probed at press time, so it works whenever the settings shell is
                // present and does nothing when it is not.
                return h('div', { className: 'dca-chip' }, h('button', {
                    type: 'button',
                    className: 'dca-chip-trigger',
                    title: accountInfo?.error ?? t('chip.noCredentialHint'),
                    onClick: openSettings,
                }, ...body));
            }
            const credits = accountInfo.credit;
            const label = credits
                ? `${t(accountInfo.creditStale ? 'chip.lastCredits' : 'chip.credits')} ${formatCredits(credits.remain)}`
                : t('account.creditUnread');
            const creditReadings = (accounts.length ? accounts : [accountInfo])
                .filter((account) => account.credit && Number.isFinite(account.creditCheckedAt) && account.creditCheckedAt > 0);
            const updatedAt = creditReadings.length
                ? Math.min(...creditReadings.map((account) => account.creditCheckedAt))
                : null;
            return h('div', { ref: container, className: 'dca-chip' }, h('button', {
                type: 'button',
                title: accountInfo.creditStale ? t('credit.refreshFailed') : t('chip.panelTitle'),
                'aria-haspopup': 'dialog',
                'aria-expanded': open,
                onClick: () => setOpen((value) => !value),
                // Borderless at rest (see .dca-chip-trigger): this row is a strip of
                // compact controls, and a boxed pill among them reads as a form
                // field. Hover and focus come from the stylesheet, which inline
                // styles cannot express.
                className: `dca-chip-trigger${open ? ' dca-chip-trigger-on' : ''}`,
            }, h('span', { 'aria-hidden': true, className: 'dca-chip-mark' }, '◈'), h('span', null, label)), open
                ? h('div', {
                    role: 'dialog',
                    'aria-label': t('chip.panelTitle'),
                    className: 'dca-pop',
                    ref: panel,
                    style: panelOffset ? { transform: `translateX(${panelOffset}px)` } : undefined,
                }, h('div', { className: 'dca-pop-head' }, h('h2', { className: 'dca-pop-title' }, t('chip.panelTitle')), h('div', { className: 'dca-pop-actions' }, h('button', {
                    type: 'button',
                    className: 'dca-pop-refresh',
                    disabled: busy,
                    title: t('chip.refreshHint'),
                    'aria-label': t('chip.refreshHint'),
                    onClick: refresh,
                }, h('svg', {
                    className: `dca-pop-refresh-icon${refreshing ? ' dca-pop-refresh-icon-spin' : ''}`,
                    viewBox: '0 0 16 16',
                    width: 16,
                    height: 16,
                    fill: 'none',
                    'aria-hidden': 'true',
                    focusable: 'false',
                }, h('path', {
                    d: 'M13.3 8a5.3 5.3 0 1 1-1.55-3.75',
                    stroke: 'currentColor',
                    strokeWidth: 1.5,
                    strokeLinecap: 'round',
                }), h('path', {
                    d: 'M13.3 2.2v3.1h-3.1',
                    stroke: 'currentColor',
                    strokeWidth: 1.5,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                })), refreshFailed ? t('common.retry') : t('chip.refresh')), h('button', {
                    type: 'button',
                    className: 'dca-pop-settings',
                    onClick: () => {
                        openSettings();
                        setOpen(false);
                    },
                }, h('svg', { className: 'dca-pop-settings-icon', viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'm9.5 3-.6 2.2-2 .9-2-.6-2.4 4.1 1.5 1.6v2l-1.5 1.6 2.4 4.1 2-.6 2 .9.6 2.2h5l.6-2.2 2-.9 2 .6 2.4-4.1-1.5-1.6v-2l1.5-1.6-2.4-4.1-2 .6-2-.9-.6-2.2h-5Z' }), h('circle', { cx: 12, cy: 12.2, r: 3 })), t('chip.settings')))), h(FeatureNotice, { notice: actionNotice }), refreshFailed ? h('p', { className: 'dca-pop-notice', role: 'status' }, accountInfo.credit || accounts.some((account) => account.credit) ? t('credit.refreshFailed') : t('credit.unavailable')) : null, accounts.length === 0 ? h(CreditStatus, { account: accountInfo, now }) : null,
                // One row per account, in a real table so the balances line up in a
                // single right-aligned column. The serving account is a row, not a
                // header: "which account" and "how many credits" are the same fact
                // about the same thing, and splitting them made the panel read as
                // two unrelated blocks.
                accounts.length === 0
                    ? h('p', { className: 'dca-pop-empty' }, accountInfo.credit ? formatBalance(accountInfo.credit) : t('account.creditUnread'))
                    : h('table', { className: 'dca-pop-table' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('pool.colAccount')), h('th', { scope: 'col', className: 'dca-pop-num' }, t('pool.colCredits')))), h('tbody', null, ...accounts.map((account) => h('tr', {
                        key: account.id,
                        // The serving row: bold name, and its switch is
                        // disabled, so it never takes the hover fill either.
                        className: account.active ? 'dca-pop-row-current' : undefined,
                    }, h('td', null, h('button', {
                        type: 'button',
                        className: 'dca-pop-switch',
                        disabled: busy || account.active,
                        'aria-busy': switchingId === account.id,
                        title: t('chip.switchTo').replace('{account}', account.label),
                        'aria-label': t('chip.switchTo').replace('{account}', account.label),
                        onClick: () => void activateAccount(account),
                    }, h('span', {
                        className: `dca-pop-dot${dotTone(account)}`,
                        'aria-hidden': 'true',
                    }), h('span', { className: 'dca-pop-who' }, h('span', { className: 'dca-pop-name', title: account.label }, account.label), switchingId === account.id || account.active || account.error || (account.health?.state && account.health.state !== 'available')
                        ? h('span', { className: 'dca-pop-mark' }, switchingId === account.id ? h('span', { role: 'status' }, t('pool.switching')) : null, account.active ? h('span', { className: 'dca-pop-mark-current' }, t('chip.current')) : null, account.error || (account.health?.state && account.health.state !== 'available')
                            ? h('span', { className: 'dca-pop-mark-reason', title: account.error || undefined }, t(`health.${account.health?.state && account.health.state !== 'available' ? account.health.state : 'unknown'}`))
                            : null)
                        : null))), h('td', { className: 'dca-pop-num' }, h('span', { className: 'dca-pop-balance' }, account.credit ? formatCredits(account.credit.remain) : '—'), h(CreditStatus, { account, now }), account.credit?.expiring > 0
                        ? h('span', { className: 'dca-pop-soon' }, t('pool.expiring').replace('{amount}', Number(account.credit.expiring).toLocaleString()))
                        : null))))), h('p', { className: 'dca-pop-meta' }, h('span', null, t('chip.dataSource')), updatedAt ? h('time', {
                    dateTime: new Date(updatedAt).toISOString(),
                    title: `${t('credit.updated')} ${formatTime(updatedAt)}`,
                }, t('chip.updatedAt').replace('{time}', new Date(updatedAt).toLocaleString(isChinese() ? 'zh-CN' : 'en-GB', {
                    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
                }))) : null))
                : null);
        }
        // ── registration ───────────────────────────────────────────────────────
        const name = 'dsh-codearts-dock-client';
        const inject = ['slots'];
        /**
         * Register both surfaces.
         *
         * Every registration is installed through `ctx.slots.inject`, so the Host
         * disposes it when the owning declaration collapses, and re-installs it
         * when the declaration returns.
         *
         * The stylesheet is mounted FIRST, as a tagged <style> element.
         *
         * NOT through a `styles.insert(css)` builtin: that symbol belongs to the
         * dynamic client-runner lane, which evaluates a definition with
         * `new Function('React','console','styles',…)`. This file is a Module
         * Loader bundle — `window.__ModuleLoader__.load({ factory(require) })` —
         * and no such binding exists here. A `typeof styles` guard would have made
         * that mistake silent: markup would render with class names that no rule
         * matches, giving unstyled buttons and a popover in normal flow.
         *
         * The tag is claimed by data attributes and re-written in place rather than
         * appended twice, so a hot reload refreshes the rules instead of stacking
         * copies of them.
         */
        function apply(ctx) {
            if (typeof document !== 'undefined') {
                ctx.effect(() => {
                    const cssId = 'dsh-codearts-dock/client.css';
                    const selector = `style[data-plugin-css="${cssId}"]`;
                    const existing = document.querySelector(selector);
                    if (existing !== null) {
                        existing.textContent = CSS;
                    }
                    else {
                        const tag = document.createElement('style');
                        tag.dataset.plugin = 'dsh-codearts-dock';
                        tag.dataset.pluginCss = cssId;
                        tag.textContent = CSS;
                        document.head.appendChild(tag);
                    }
                    return () => {
                        const owned = document.querySelector(selector);
                        if (owned !== null)
                            owned.remove();
                    };
                }, 'dsh-codearts-dock: stylesheet');
            }
            // The page and its glyph come from ONE callback: the section's
            // declaration is what makes the glyph addressable, and registering both
            // here means neither can outlive the other. The glyph is decoration — a
            // host that declares the section but not its icon seat must still get the
            // page — so its failure is logged, not thrown.
            ctx.slots.inject('settings.section', () => {
                const disposers = [
                    ctx.slots.register({
                        name: 'settings.section',
                        id: 'dsh-codearts-dock',
                        order: 36,
                        label: () => t('nav.label'),
                    }, SettingsPage),
                ];
                try {
                    const iconInject = ctx.slots.inject('settings.section.icon', () => {
                        const dispose = ctx.slots.register({ name: 'settings.section.icon', id: 'dsh-codearts-dock' }, NavIcon);
                        disposers.push(dispose);
                        return dispose;
                    });
                    if (typeof iconInject === 'function')
                        disposers.push(iconInject);
                }
                catch (error) {
                    console.error('[dsh-codearts-dock] settings nav icon failed to register (page unaffected):', error);
                }
                return () => {
                    for (const dispose of disposers) {
                        try {
                            dispose();
                        }
                        catch {
                            // Already disposed by the slot service.
                        }
                    }
                };
            });
            // Where the panel's 「设置」 button goes: this plugin's own section INSIDE
            // the settings dialog.
            //
            // The old route called `pluginNavigation.openBundle(...)`, which asks the
            // Plugins page to select a bundle — it lands on that bundle's page, not on
            // this plugin's section, and it only works while that page's own service
            // exists. The supported route is the settings shell's store seat: read the
            // `settings.section` entry's store, create its handle, and ask it to open
            // the section by id. Everything here is soft-probed and wrapped, because it
            // is another bundle's service on a composed profile.
            const softGet = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined);
            /**
             * The shipped slot whose STORE SEAT is the settings shell's state handle.
             *
             * Verified against the shipped client, not assumed: ui-settings-general
             * registers `{ name: 'sidebar.settings', store: shellStore, ... }`, and that
             * store's actions are `{ open, close, select, openSection }`. NOT
             * `settings.section` — that slot lists the PAGES and carries no store.
             *
             * `openSection` is otherwise handed only to onboarding steps and section
             * owner props (`close`), so reading a seat the shell published is the
             * supported way in rather than registering a fake first-run step.
             */
            const SETTINGS_SLOT = 'sidebar.settings';
            /**
             * The panel container. `data-shortcut-modal="settings"` is the shell's OWN
             * attribute — its shortcut router keys off it — so it is far more stable
             * than any class name, which is a CSS-module hash.
             */
            const SETTINGS_PANEL_SELECTOR = '[data-shortcut-modal="settings"]';
            /** The sidebar's settings trigger: dialog semantics plus an expanded state. */
            const TRIGGER_SELECTOR = 'button[aria-haspopup="dialog"][aria-expanded]';
            /**
             * Budget for "panel mounted + nav row rendered". The panel mounts
             * synchronously on the click, but the nav rows' labels wait for a locale
             * snapshot, so a same-frame query is often one tick too early.
             */
            const RETRY_DELAYS_MS = [0, 60, 70, 80, 90];
            const schedule = (run, ms) => {
                try {
                    window.setTimeout(run, ms);
                }
                catch {
                    run();
                }
            };
            /**
             * Route 1: the shell's own store seat — one call, exact, no timing.
             *
             * @returns 'opened' when the dialog is on the right section, 'shell' when
             *   the dialog opened but without preselection (route 2 can still click the
             *   row), and undefined when the seat is absent or unusable.
             */
            const openThroughStoreSeat = (get, sectionId) => {
                let slots;
                try {
                    slots = get('slots');
                }
                catch {
                    return undefined;
                }
                if (slots === undefined || typeof slots.entries !== 'function')
                    return undefined;
                let seat;
                try {
                    // A plain ledger read, but it is another bundle's service: a composed
                    // profile can replace `slots` with something that throws here.
                    seat = slots.entries(SETTINGS_SLOT)[0]?.store;
                }
                catch {
                    return undefined;
                }
                if (seat === null || typeof seat !== 'object')
                    return undefined;
                if (typeof seat.create !== 'function')
                    return undefined;
                try {
                    // The shell pins `create()` to its ONE live instance. A bare handle
                    // would mint a private copy per call, and `openSection` on that copy
                    // would move a dialog nobody renders.
                    const instance = seat.create();
                    const openSection = instance?.actions?.openSection;
                    if (typeof openSection === 'function') {
                        openSection(sectionId);
                        return 'opened';
                    }
                    // A shell whose store predates `openSection`. Pressing still opens the
                    // dialog, so hand back 'shell' and let route 2 click the nav row.
                    const open = instance?.actions?.open;
                    if (typeof open === 'function') {
                        open();
                        return 'shell';
                    }
                }
                catch {
                    // `create()` or a baked action threw. Nothing left here.
                }
                return undefined;
            };
            /** Find the nav-row button whose label is this plugin's. */
            const findSectionRow = (scope, label) => {
                const want = String(label ?? '').trim();
                if (want === '')
                    return undefined;
                return Array.from(scope.querySelectorAll('button')).find((button) => (button.textContent ?? '').trim() === want);
            };
            /**
             * Route 2: drive the chrome — click the trigger, then this plugin's nav row.
             * Kept for a shell whose store predates the seat: deleting it would trade a
             * working route for nothing on those hosts.
             */
            const openThroughChrome = () => {
                try {
                    // The panel may ALREADY be open (the user was on another section).
                    // Clicking the trigger then would CLOSE it — the jump would turn into a
                    // disappearing act — so only drive the trigger when it is absent.
                    if (document.querySelector(SETTINGS_PANEL_SELECTOR) === null) {
                        const triggers = Array.from(document.querySelectorAll(TRIGGER_SELECTOR));
                        const collapsed = triggers.find((button) => button.getAttribute('aria-expanded') !== 'true');
                        // No trigger at all: this host has no settings panel to open. Do not
                        // guess — report that nothing was driven.
                        if (collapsed === undefined)
                            return false;
                        collapsed.click();
                    }
                    let clicked = false;
                    for (const delay of RETRY_DELAYS_MS) {
                        schedule(() => {
                            if (clicked)
                                return;
                            try {
                                const scope = document.querySelector(SETTINGS_PANEL_SELECTOR) ?? document;
                                const row = findSectionRow(scope, t('nav.label'));
                                if (row !== undefined) {
                                    clicked = true;
                                    row.click();
                                }
                            }
                            catch {
                                // Shell shaped differently: this attempt is done, the next runs.
                            }
                        }, delay);
                    }
                    return true;
                }
                catch {
                    return false;
                }
            };
            /**
             * Open Settings on this plugin's section.
             *
             * Two routes, best first. Every step is wrapped: this runs from a RENDER
             * path (a click handler in the composer panel), so a throw here would take
             * out the whole readout rather than one button. A shell of a different shape
             * degrades to a silent no-op.
             *
             * Probed PER PRESS rather than captured during apply: the seat belongs to
             * another bundle whose apply order is not ours to assume, and a captured
             * `undefined` would leave the button dead for the whole session.
             */
            const openSettings = () => {
                let seatResult;
                try {
                    seatResult = openThroughStoreSeat(softGet, 'dsh-codearts-dock');
                }
                catch {
                    seatResult = undefined;
                }
                if (seatResult === 'opened')
                    return;
                try {
                    openThroughChrome();
                }
                catch {
                    // A navigation failure must not break the composer row.
                }
            };
            ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
                name: 'conversation.input.right',
                id: 'dsh-codearts-dock-chip',
                order: 6,
                inject: () => ({ openSettings }),
            }, ComposerChip));
        }
        exports.name = name;
        exports.inject = inject;
        exports.apply = apply;
        exports.STRINGS = STRINGS;
        // The credit-notification pair, exported so a test can assert the semantics
        // the two slots rely on without depending on how a host mounts them.
        exports.__credits = { onCreditsChanged, creditsChanged };
        return module.exports;
    },
});
