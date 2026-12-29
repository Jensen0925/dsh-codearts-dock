/**
 * Visual-contract checks against the authored client and host sources.
 *
 * The two plugins are both connector cards in the same settings panel, so a
 * user sees them side by side and expects the same visual language. This test
 * pins the VALUES, not just the class names: an earlier audit passed because it
 * matched `.dcad-btn` existing while the rule underneath had drifted back to the
 * old padding. Every assertion here is a number or a token taken from the
 * reference's stylesheet.
 *
 * It reads the authored sources as text, so it runs without a DOM. Runtime
 * behavior is exercised separately against the built client bundle.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'

const check = (name: string, fn: () => void | Promise<void>) => test(name, fn)

const readSource = (rel) => {
  const ts = rel.replace(/\.js$/, '.ts')
  const url = existsSync(new URL(ts, import.meta.url))
    ? new URL(ts, import.meta.url)
    : new URL(rel, import.meta.url)
  return readFileSync(url, 'utf8')
}

const source = readSource('../src/client.js')
const prototype = readSource('../docs/prototypes/plugin-settings.html')

check('Dock client styles and DOM identifiers do not share the legacy namespace', () => {
  assert.ok(!/\bdca-/.test(source), 'coinstalled legacy styles cannot target Dock markup or identifiers')
  assert.ok(source.includes("id: 'dsh-codearts-dock'"), 'the module loader identity remains distinct')
  assert.ok(source.includes("const PROVIDER_ID = 'codearts-dock'"), 'only the Dock provider owns account and promotion UI')
})

/** Assert one exact declaration substring appears in the stylesheet. */
const has = (needle, why) => {
  assert.ok(source.includes(needle), `${why}\n    missing: ${needle}`)
}

check('buttons use the reference geometry and its inverted primary', () => {
  has('padding:5px 14px;border-radius:8px;min-height:32px', 'button box')
  has('background:var(--dsw-alias-label-primary,#e6e6e6)', 'primary is an inverted surface, not a brand fill')
  // Inline row actions are one step smaller, not a different shape.
  has('font-size:12px;line-height:20px;font-weight:500;\n  padding:3px 10px', 'small button')
})

check('inputs are monospace 12/20 on bg-l1', () => {
  has('padding:4px 8px;border-radius:6px', 'input box')
  has('font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace', 'input is monospace')
  has('background:var(--dsw-alias-bg-l1,var(--dsw-alias-bg-layer-1,#1c1d21))', 'input rests on bg-l1 with an opaque themed fallback')
})

check('cards sit on bg-layer-3 with a border-l2 frame at radius 12', () => {
  has('border-radius:12px;background:var(--dsw-alias-bg-layer-3', 'card surface')
  assert.ok(!source.includes('.dcad-card:hover'), 'passive cards do not imply a click action')
})

check('the section switcher is a sticky underlined tab strip, not cards', () => {
  for (const styles of [source, prototype]) {
    assert.match(styles, /\.dcad?-tab\{[^}]*padding:7px 11px;margin:0;/, 'keep tab buttons within the strip')
    assert.match(styles, /\.dcad?-tabs\{[^}]*overflow-x:auto;overflow-y:hidden;scrollbar-width:none;/, 'allow narrow tabs to scroll horizontally without a scrollbar')
  }
  has('border-bottom:2px solid transparent', 'tab underline is the state carrier')
  assert.ok(source.includes('position:sticky'), 'the strip must pin above scrolling content')
  assert.ok(
    !source.includes('dcad-tab-cell'),
    'card-shaped tab cells are not the reference shape and must not come back',
  )
})

check('account rows match the reference two-line layout without a column header', () => {
  has('grid-template-columns:minmax(100px,1fr) minmax(0,auto) minmax(160px,min-content);', 'longer actions can widen the last column without squeezing out health')
  has('"account account credits"\n    "probe   checkin actions"', 'identity and credits precede health, check-in and actions')
  assert.ok(!source.includes('dcad-pool-row-head'), 'self-describing values replace the column header')
  has('.dcad-pool-credit-label{font-size:12px', 'credits carry a readable label')
  has('padding:10px 14px', 'row rhythm')
})

check('one bulk claim button serves the account pool', () => {
  assert.ok(source.includes("'pool.checkinAll': ['一键签到'"), 'the bulk button exists')
  // The guard's intent is "no per-row CLAIM BUTTON". A read-only check-in
  // column is fine; only a button that claims for one row would break it.
  // It used to match the class name `dcad-pool-col-checkin`, which the status
  // column legitimately introduced — assert on the control, not the column.
  assert.ok(
    !/dcad-pool-col-checkin[\s\S]{0,200}checkinClaim/.test(source),
    'never a per-row claim control',
  )
  // Disabled when there is nothing to claim, so a press that cannot act never
  // looks like a broken button.
  assert.ok(source.includes('disabled: !anyClaimable, onClick: onCheckinAll'), 'disabled with nothing to claim')
  assert.ok(source.includes('disabled: disabled || !!action.disabled'), 'the toolbar also respects pending account operations')
  assert.ok(source.includes("allSigned ? 'pool.allSigned'"), 'explains when the whole pool is already done')
})

check('import lives inside the add-account card, revealed on demand', () => {
  assert.ok(source.includes("className: 'dcad-card dcad-details dcad-add-tools'"), 'the add form is a disclosure when accounts already exist')
  // One card component owns both, so the user never picks a method up front.
  const tools = source.slice(source.indexOf('function AccountTools('))
  const body = tools.slice(0, tools.indexOf('\n    /**', 10))
  assert.ok(body.includes("postRoute('/accounts/add'"), 'the pair form')
  assert.ok(body.includes("postRoute('/accounts/import'"), 'the bulk form, same component')
})

check('models render as cards on bg-layer-2, not nowrap table columns', () => {
  has('padding:10px 12px;background:var(--dsw-alias-bg-layer-2', 'model row surface')
  assert.ok(source.includes('.dcad-model-off{background:'), 'disabled models keep readable text rather than fading the whole row')
  assert.ok(!source.includes('.dcad-model-off{opacity:'), 'the whole model row is not dimmed')
  has('.dcad-model-meta{', 'facts collapse onto one meta line')
  assert.ok(!source.includes('dcad-table'), 'the six-column table is gone')
})

check('hints and row metadata use the reference type scale', () => {
  has('color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px', 'hint line')
  has('font-size:11px;line-height:16px', 'row metadata line')
})

check('daily automatic check-in has an accessible switch and keeps the manual action', () => {
  assert.ok(source.includes("postRoute('/checkin/claim-all', {})"), 'manual claim uses a dedicated route')
  assert.ok(source.includes("role: 'switch'"), 'the automatic check-in control exposes switch semantics')
  assert.match(source, /type: 'button',\s+className: `dcad-switch/, 'the switch is a button control, not a checkbox')
  assert.ok(source.includes("'aria-checked': dailyCheckinEnabled === true"), 'the button reports its state accessibly')
  assert.ok(source.includes('.dcad-switch::after{'), 'the switch button draws a movable thumb')
  assert.ok(source.includes('dailyCheckinEnabled'), 'the switch reads and saves the persisted preference')
  assert.ok(source.includes("postRoute('/preferences/save'"), 'the switch saves through the preferences route')
  assert.ok(!source.includes('/checkin/auto'), 'automatic check-in is scheduled by the host, not a browser timer route')
})

check('every class the markup uses has a rule in the stylesheet', () => {
  // THE BUG THIS CATCHES: after a component rebuild the markup kept its class
  // names while the rules for them were gone. `node --check` passes, the client
  // loads, and the page renders unstyled — three separate audits missed it
  // because they asked whether a class was *named*, never whether it was
  // *styled*.
  const css = source.slice(source.indexOf('const CSS = `'), source.indexOf('`\n\n    /**'))
  const used = new Set<string>()
  for (const m of source.matchAll(/className: '([^']+)'/g)) {
    for (const cls of m[1].split(/\s+/)) if (cls) used.add(cls)
  }
  const defined = new Set([...css.matchAll(/\.(dcad-[a-z0-9-]+)/g)].map((m) => m[1]))
  const unstyled = [...used].filter((cls) => cls.startsWith('dcad-') && !defined.has(cls))
  assert.deepEqual(unstyled, [], `classes used but never styled: ${unstyled.join(', ')}`)
})

check('the account row is two lines: identity, then a probe line', () => {
  has('.dcad-pool-account-row{', 'identity line')
  has('.dcad-pool-probe{', 'probe line')
  has('justify-self:end;text-align:right;font-variant-numeric:tabular-nums', 'credits hug the right')
})

check('account actions and check-in status stay clear on narrow and touch layouts', () => {
  assert.ok(!source.includes('dcad-pool-checkin-label'), 'the redundant check-in label is removed')
  has('.dcad-checkin-badge{display:inline-flex;align-items:center', 'check-in results use compact status badges')
  has('.dcad-checkin-done{color:var(--dsw-alias-state-success-primary,#3fb950)', 'completed check-ins read as success')
  has('.dcad-checkin-pending,.dcad-checkin-progress{color:var(--dsw-alias-state-warn-primary,#e8b34b)', 'pending check-ins stay noticeable')
  has('.dcad-checkin-error{color:var(--dsw-alias-state-error-primary,#e5534b)', 'failed reads stand apart from completed states')
  assert.ok(!source.includes('dcad-account-menu'), 'account rows do not have an edit menu')
  assert.ok(source.includes("'pool.checkAll': ['检查全部账号'"), 'all accounts can be checked from the pool toolbar')
  has('.dcad-pool-actions{display:flex;flex-wrap:nowrap;', 'the frequent account action remains compact')
  has('.dcad-pool-col-actions:has(>.dcad-btn-xs){flex-direction:row;', 'reauthorization shares the action line')
  has('.dcad-pool-col-actions{margin-inline-start:auto;max-width:100%;flex-wrap:wrap}', 'credential edits can wrap separately on narrow panels')
  assert.ok(!source.includes('dcad-pool-row-menu'), 'account removal is directly available beside switching')
  assert.ok(!source.includes("t('pool.moreActions')"), 'removal is not hidden behind a more-actions disclosure')
  assert.ok(source.includes("onClick: () => onRemove(account)"), 'the direct removal button keeps the existing confirmation flow')
  has('.dcad-pool-row{display:flex;flex-wrap:wrap}', 'on narrow panels the pair can move below check-in together')
  assert.ok(!source.includes("t('health.recheck'))"), 'single-account recheck is absent from the row menu')
})

check('narrow settings layouts follow panel width, not viewport width', () => {
  has('.dcad-settings{container:dcad-settings / inline-size;', 'the settings root defines the query container')
  has('@container dcad-settings (max-width:420px)', 'the narrow rules query the panel')
  const viewportRules = [...source.matchAll(/@media\s*\(\s*max-width[^)]*\)\s*\{([^}]*)\}/gs)]
  assert.ok(viewportRules.every(([, body]) => !body.includes('dcad-settings')), 'settings must adapt inside a wide window')
})

check('activity stays inline at both desktop settings widths, with and without a scrollbar', () => {
  // 824px dialog minus the navigation rail, side padding and optional scrollbar.
  const available = 824 - 212 - 2 * 24 - 5
  has('grid-template-areas:"time result body action"', 'desktop rows keep their actions and details together')
  has('.dcad-activity-filters{display:flex;', 'desktop filters share a row')
  for (const rule of ['grid-template-areas:"time result action" "body body body"', '.dcad-activity-filters{display:grid;']) {
    const index = source.indexOf(rule)
    assert.ok(index >= 0, 'keep the narrow activity layout')
    const query = source.slice(source.lastIndexOf('@container', index), index)
    const width = query.match(/^@container dcad-settings \(max-width:(\d+)px\)/)
    assert.ok(width && Number(width[1]) < available, 'the desktop scrollbar must not trigger the stacked layout')
  }
})

check('settings header matches the branded reference and adapts to narrow panels', () => {
  has('.dcad-brand{display:flex;align-items:center;justify-content:space-between', 'brand row')
  has('.dcad-brand-icon{display:block;width:72px;height:72px', 'brand icon')
  has('.dcad-brand-encourage{display:inline-flex;align-items:center', 'project encouragement link')
  assert.ok(source.includes("t('brand.title')"), 'the page shows its product name')
  assert.ok(!source.includes('dcad-brand-version'), 'the header has no persistent version badge')
  assert.ok(source.includes("{ id: 'activity', count: null"), 'activity appears before diagnostics')
  assert.ok(source.includes("{ id: 'diagnostics', count: null"), 'diagnostics remains available as the final tab')
})

check('selection controls retain native checkbox styling', () => {
  has('.dcad-model-controls input[type="checkbox"]', 'a real model checkbox input')
  has('accent-color:var(--dsw-alias-brand-primary,#5686fe)', 'sized and drawn by the engine')
})

check('model capability labels stay transparent in the client and prototype', () => {
  for (const styles of [source, prototype]) {
    assert.match(styles, /\.dcad?-model-flag\{[^}]*background:transparent;/)
    assert.doesNotMatch(styles, /\.dcad?-model-flag-on\{[^}]*background(?:-color)?:/)
  }
})

check('model rows indent their second line to the name', () => {
  has('padding-inline-start:22px', '22px = the checkbox box plus its gap')
})

check('model tab keeps promotion colors and details without busy indicators', () => {
  has("className: `dcad-model-promo", 'promotion badge remains present')
  has('style: promoColorStyle(promo.color)', 'promotion color comes from its metadata')
  has('title: promoTitle', 'promotion details remain available on hover')
  assert.ok(!source.includes('dcad-model-busy'), 'model load indicators and their styling are removed')
  assert.ok(!source.includes("'models.busy."), 'model load translations are removed')
})

check('model labels avoid duplicating CodeArts promotions and preserve other providers badges', () => {
  has('const providerBadge = isCodearts ? null : model?.badge', 'CodeArts renders one promotional badge')
  has("placement === 'trigger' ? providerBadgeNode : null", 'other providers keep their trigger badge')
  has("placement !== 'trigger' ? providerBadgeNode : null", 'other providers keep their menu badge')
})

check('model picker omits the separate busy-level row', () => {
  assert.ok(!source.includes('dcad-picker-busy-option'), 'the model menu does not add a busy-level row')
  assert.ok(!source.includes('dcad-picker-busy-pane'), 'the busy-level detail pane is not registered')
})

check('import opens the system picker, and export downloads a file', () => {
  // The reference opens the OS picker straight from the button: a ceremony
  // dialog in front of a dialog the OS is about to show is one click of
  // nothing. Export writes a file rather than a clipboard string, because a
  // button labelled 导出 that leaves nothing on disk is a lie.
  assert.ok(source.includes("fileInput.current?.click()"), 'the import button opens the picker')
  assert.ok(source.includes('type: \'file\''), 'a real file input exists')
  assert.ok(source.includes('anchor.download = name'), 'export triggers a download')
  assert.ok(source.includes('URL.createObjectURL'), 'export builds a Blob URL')
})

check('the import preview shows what will be written before writing it', () => {
  assert.ok(source.includes("postRoute('/accounts/preview'"), 'a preview route is called')
  assert.ok(source.includes('pool.previewTotal'), 'the confirmation states the count')
})

check('the settings nav glyph is registered under the section\'s own id', () => {
  // The shell addresses the glyph by id: an id that does not equal the
  // settings.section id never renders, and nothing reports it. Both come from
  // one inject callback so the pairing cannot drift.
  assert.ok(source.includes("'settings.section.icon'"), 'the icon seat is used')
  assert.ok(
    source.includes("name: 'settings.section.icon', id: 'dsh-codearts-dock'"),
    'the glyph id must equal the section id',
  )
  assert.ok(source.includes('NAV_ICON'), 'the glyph has artwork')
  assert.ok(source.includes("data:image/png;base64,"), 'embedded as a data URL, not fetched at paint time')
  assert.ok(
    source.includes('settings nav icon failed to register (page unaffected)'),
    'a host without the icon seat must still get the page',
  )
})

check('account rows expose manual switch buttons', () => {
  assert.ok(!source.includes("'pool.enabled':"), 'the retired automatic-selection switch is removed')
  assert.ok(!source.includes("'pool.chooseAccount':"), 'the account dropdown is removed')
  assert.ok(source.includes("t(account.needsJoin ? 'pool.joinActivate' : 'pool.activate')"), 'manual switching is available on each row')
  assert.ok(source.includes("postRoute('/checkin/claim-all'"), 'manual check-in remains')
})

check('automatic check-in uses a compact settings bar with expandable details', () => {
  has('.dcad-pool-modebar{display:flex;flex-wrap:wrap;align-items:center;', 'the compact settings block can wrap on narrow screens')
  has('.dcad-pool-modebar details[open]{flex:1 1 100%;order:1}', 'expanded guidance uses the available width below the controls')
  has('width:38px;height:22px', 'reference switch geometry')
  has('top:3px;left:3px;width:16px;height:16px', 'reference thumb geometry')
  has('.dcad-switch-on::after{transform:translateX(16px);', 'thumb travel matches the compact track')
  has('.dcad-pool-modebar-label{font-size:13px;font-weight:600;', 'reference label type')
  assert.ok(!source.includes('width:72px;height:40px'), 'the oversized switches are removed')
})

check('the provider is declared, so Settings → Models renders a card for it', () => {
  // THE BUG THIS CATCHES: `registerAdapter` alone makes the route routable and
  // feeds the model picker, but Settings → Models builds its rows from the
  // configurable-provider DIRECTORY. With only an adapter the plugin is
  // half-installed: models selectable, no card in the page where a user manages
  // providers. The two symptoms look unrelated and have one cause.
  const host = readSource('../src/index.js')
  assert.ok(host.includes('registerConfigurableProviders'), 'the directory entry is declared')
  assert.ok(host.includes('registerModelDiscovery'), 'discovery is offered to that page')
  assert.ok(
    host.includes('registerAdapter'),
    'the adapter is registered too — all three, or the plugin is half-installed',
  )
})

check('a model row carries its own selection and capability switches', () => {
  // The row is where a user decides what this provider may send, so the controls
  // live on the row: selection checkbox, image, and "can disable thinking".
  assert.ok(source.includes('dcad-model-check'), 'per-row selection checkbox')
  assert.match(source, /onChange:\s*\(event\)\s*=>\s*setOverride\(model, \{ images: event\.target\.checked \}\)/, 'per-row image switch')
  assert.match(source, /onChange:\s*\(event\)\s*=>\s*setOverride\(model, \{ allowOff: event\.target\.checked \}\)/, 'per-row thinking switch')
  assert.ok(source.includes('dcad-model-off'), 'an unticked model recedes but stays visible')
})

check('an unticked CodeArts model leaves the picker, a reset restores everything', () => {
  // `null` restores the full CodeArts catalog. Its save route requires at
  // least one compatible selection when the list is set explicitly.
  const host = readSource('../src/index.js')
  assert.ok(host.includes("route('/models/select'"), 'a save route exists')
  const features = readSource('../src/features.js')
  assert.ok(host.includes('enabledModelIds: body.enabledIds') && host.includes('applyPreferences({ ...deps, isCurrent, userSave: true }, selection)'),
    'the save route submits the selected ids for shared user-save validation')
  assert.ok(features.includes('validatePreferences(patch)') && features.includes('model.context >= MIN_CONTEXT_WINDOW'),
    'the shared save path checks model compatibility')
  const preferences = readSource('../src/preferences.js')
  assert.ok(preferences.includes('ids !== null') && preferences.includes('!ids.length'), 'null is distinguished from an empty list')
  assert.ok(host.includes("emit('llm/models-updated'"), 'the picker is told to reload, without a restart')
})

check('edits are a draft until saved, with a visible dirty marker', () => {
  assert.ok(source.includes('models.dirty'), 'unsaved edits are marked')
  assert.ok(source.includes('models.discard'), 'they can be discarded')
  assert.ok(source.includes("postRoute('/models/select'"), 'saving writes them')
})

check('account names open a native modal and replace imported cloud names when customized', () => {
  assert.ok(source.includes("h('b', { className: 'dcad-pool-account-name' }, account.label)"), 'saved account names remain visible as text')
  assert.ok(!source.includes('dcad-account-name-editor'), 'editing does not expand the account row')
  assert.match(source, /h\(\s*'dialog',\s*\{[^}]*className: 'dcad-account-name-dialog'/, 'the editor uses a native dialog')
  assert.match(source, /\.showModal\s*(?:\?\.)?\(/, 'the name dialog opens in the browser modal layer')
  has('.dcad-account-name-dialog::backdrop{', 'the name popup has a modal backdrop')
  assert.ok(source.includes("postRoute('/accounts/rename', { id: account.id, label })"), 'saving calls the existing rename route')
  assert.ok(source.includes('account.renameable\n                      ? h(\'span\', null, account.akMasked)'), 'a custom name hides the original cloud name')
  assert.ok(!source.includes("'pool.addLabel'"), 'the add form has no name field')
  assert.ok(source.includes("postRoute('/accounts/add', { ak, sk })"), 'new accounts submit only their credentials')
  assert.ok(source.includes("t(account.needsJoin ? 'pool.joinActivate' : 'pool.activate')"), 'manual switching remains available in each account row')
})

check('save and discard live in a persistent action bar', () => {
  // A bar that appears only once something is dirty moves under the pointer at
  // the exact moment the user is looking for it. The reference keeps it present
  // and disables it, which is also what the shared `.dcad-btn` disabled style is
  // for.
  assert.ok(source.includes('dcad-model-actions'), 'the bar exists')
  assert.ok(source.includes('dcad-model-actions-buttons'), 'buttons sit together at the end')
  assert.ok(source.includes('disabled: !dirty || busy !== null'), 'disabled when there is nothing to save')
  assert.ok(source.includes('position:sticky;bottom:0;z-index:3'), 'the save bar remains at the viewport edge')
  assert.ok(source.includes('dcad-save-status'), 'the persistent bar explains saved and unsaved state')
})

check('the composer panel lists every account, not just the serving one', () => {
  // The reference's panel is a table of the whole pool: "which account" and "how
  // many credits" are the same fact about the same thing, so splitting them made
  // the panel read as two unrelated blocks.
  assert.ok(source.includes('dcad-pop-table'), 'a real table, so balances align in one column')
  assert.ok(source.includes('dcad-pop-num'), 'the figure column is right-aligned and tabular')
  assert.ok(source.includes('dcad-pop-dot'), 'each row carries a state dot')
  assert.ok(source.includes('dcad-pop-mark-reason'), 'a reason sits UNDER the name, not beside it')
  assert.ok(source.includes("postRoute('/accounts/activate'"), 'a row switches the pool on click')
  assert.match(source, /getRoute\('\/accounts',\s*\{\s*signal:\s*request\.signal\s*\}\)/, 'the panel reads the pool with its cancellation signal')
})

check('the panel header carries refresh and settings, in that order', () => {
  // Refresh acts on the table right below it (local, repeatable); settings leaves
  // the panel. A navigating control goes LAST so a press meant for "bring this up
  // to date" cannot land on "leave".
  const head = source.slice(source.indexOf("className: 'dcad-pop-head'"))
  const refreshAt = head.indexOf('dcad-pop-refresh')
  const settingsAt = head.indexOf('dcad-pop-settings')
  assert.ok(refreshAt > 0, 'refresh is in the header')
  assert.ok(settingsAt > refreshAt, 'settings comes after refresh')
  assert.ok(source.includes('dcad-pop-refresh-icon-spin'), 'refresh spins while it runs')
  assert.ok(source.includes('dcad-pop-soon'), 'a lapsing balance warns on its own line')
})

check('reasoning levels are shown in the reader\'s language, not their ids', () => {
  // The model page printed `model.defaultStrength` raw, so the same level read
  // `high` there and 高 in the picker. One fact must read the same everywhere.
  assert.ok(source.includes('EFFORT_LABELS'), 'a label table exists')
  assert.ok(source.includes('function effortLabel('), 'and a resolver reads it')
  assert.ok(source.includes('isChinese() ? pair[0] : pair[1]'), 'it follows the document language')
  assert.ok(!source.includes('${t(\'models.effort\')} ${model.defaultStrength'), 'the raw id is not printed')
  for (const zh of ['关闭', '低', '中', '高', '最高']) {
    assert.ok(source.includes(`'${zh}'`), `${zh} must be in the label table`)
  }
})

check('the add-account fields are one row, named by their placeholders', () => {
  // Form labels remain visible after input. The drawer is compact when closed,
  // while helper text is revealed only when a user asks for it.
  assert.ok(source.includes("className: 'dcad-fields'"), 'the fields share a row')
  assert.ok(source.includes("className: 'dcad-form-field'"), 'visible labels remain after typing')
  assert.ok(source.includes("placeholder: t('account.placeholderAk')"), 'the AK field has a useful hint')
  assert.ok(source.includes("htmlFor: prefix + 'ak2'") && source.includes("id: prefix + 'ak2'"), 'each account editor links its own visible label and field')
  assert.ok(source.includes("type: showSecret ? 'text' : 'password'"), 'the secret can be revealed on demand')
  assert.ok(source.includes("placeholder: t('account.placeholderSk')"), 'so does the SK field')
})

check('the panel has one refresh, in its header, and no instruction label', () => {
  // The bottom refresh duplicated the header one; two controls for one action
  // invite the question of whether they differ. The old label —
  // 「点击查看码道账号与积分」 — was an instruction printed INSIDE the thing it
  // told you to click, which reads as a leftover from the trigger.
  assert.ok(!source.includes("className: 'dcad-pop-foot'"), 'no bottom action row')
  assert.ok(!source.includes('点击查看码道账号与积分'), 'the click instruction is gone')
  assert.ok(source.includes("'chip.panelTitle': ['码果驿站账号与积分'"), 'the panel names itself instead')
  assert.ok(source.includes("className: 'dcad-pop-refresh'"), 'the header refresh remains')
  // Exactly one refresh control INSIDE THE PANEL. The model page has its own,
  // which is a different surface with its own refresh route.
  const panel = source.slice(source.indexOf('function ComposerChip('))
  const inPanel = [...panel.matchAll(/onClick: refresh/g)].length
  assert.equal(inPanel, 1, `expected one refresh control in the panel, found ${inPanel}`)
})

check('an account row lights up on hover, and the serving row does not', () => {
  // Hover belongs to the SWITCH, not the row: the credits cell is not clickable,
  // so lighting it up would promise an action it cannot perform.
  assert.ok(source.includes('.dcad-pop-switch:hover:not(:disabled){background'), 'the row body fills on hover')
  assert.ok(source.includes('.dcad-pop-switch:focus-visible'), 'keyboard gets the same affordance')
  assert.ok(source.includes('.dcad-pop-switch:active:not(:disabled)'), 'and a pressed state')
  assert.ok(!source.includes('.dcad-pop-table tbody tr:hover'), 'the row itself never lights up')
  // The serving row's switch is disabled, so it must not offer a click target.
  assert.ok(source.includes('.dcad-pop-row-current .dcad-pop-name{font-weight:600}'), 'the serving row reads as current')
  assert.ok(source.includes("className: account.active ? 'dcad-pop-row-current'"), 'and is marked')
})

check('the settings button opens this plugin\'s own settings section', () => {
  // Two routes, best first, exactly as the reference does it.
  //
  // Route 1 reads the shell's STORE SEAT — verified against the shipped client:
  // ui-settings-general registers `{ name: 'sidebar.settings', store: shellStore }`
  // whose actions are { open, close, select, openSection }. NOT `settings.section`
  // (that slot lists the pages and carries no store), and NOT
  // `pluginNavigation.openBundle` (that lands on the bundle's PAGE, not the section).
  assert.ok(source.includes("SETTINGS_SLOT = 'sidebar.settings'"), 'reads the real seat slot')
  assert.ok(!source.includes("entries('settings.section')"), 'not the pages slot — it has no store')
  assert.ok(source.includes('actions?.openSection'), 'calls openSection on the shell instance')
  assert.ok(source.includes('openSection(sectionId)'), 'opens the section named by its id')
  assert.ok(
    source.includes("openThroughStoreSeat(softGet, 'dsh-codearts-dock')"),
    'and that id is this plugin\'s own section',
  )
  // The shell pins create() to its one live instance; a bare handle would move a
  // dialog nobody renders. The comment says so, and the code uses create().
  assert.ok(source.includes('seat.create()'), 'goes through the pinned instance')
  // 'shell' + `open` is the older-shell path: the dialog opens without
  // preselection, and route 2 clicks the row.
  assert.ok(source.includes("return 'shell'"), 'reports the partially-opened shell')
  assert.ok(source.includes('actions?.open'), 'falls back to plain open on an older store')
  // Route 2: drive the chrome, guarded so an already-open panel is not toggled shut.
  assert.ok(source.includes('data-shortcut-modal="settings"'), 'the shell\'s own panel attribute')
  assert.ok(source.includes('aria-haspopup="dialog"'), 'the sidebar trigger selector')
  assert.ok(source.includes('=== null) {'), 'only clicks the trigger when the panel is absent')
  assert.ok(!source.includes('navigation.openBundle('), 'the bundle-page route is gone')
})

check('the settings jump is a standing function, not a conditional prop', () => {
  // A click that does nothing beats a button that is sometimes absent: the shell
  // may still be applying when this module runs, so the button must exist always.
  const chip = source.slice(source.indexOf('function ComposerChip('))
  assert.ok(chip.includes('const openSettings = () => {'), 'declared unconditionally')
  assert.ok(!chip.includes('openSettings\n            ? h('), 'no render branch on its presence')
})

check('the default thinking level is chosen, not captioned', () => {
  // A caption told the user what upstream decided. A reasoning model's default
  // is a decision the user makes per model, and the picker cannot express a
  // per-model default on its own.
  assert.ok(source.includes("className: 'dcad-effort-select'"), 'a select, not a label')
  assert.match(source, /onChange:\s*\(event\)\s*=>\s*setOverride\(model, \{ defaultStrength: event\.target\.value \}\)/, 'it writes the override')
  assert.ok(source.includes('dcad-effort'), 'and carries the inline effort styling')
})

check('an override the model cannot honour is ignored, not sent upstream', () => {
  // A stale preference, or one hand-edited in preferences.json, must not become
  // a request the gateway rejects.
  const catalog = readSource('../src/catalog.js')
  assert.ok(catalog.includes("normalizeEffort(override.defaultStrength)"), 'aliases are normalized before validation')
  assert.ok(catalog.includes('strengths.includes(preferred) ? preferred : normalizeEffort(model.defaultStrength)'), 'unsupported levels fall back to upstream')
})

check('the model page reports the EFFECTIVE default, not upstream\'s', () => {
  // Showing one value while the adapter sends another is the "shows A, bills B"
  // trap this plugin keeps guarding against.
  const view = readSource('../src/model-view.js')
  assert.ok(view.includes('catalog.effective(upstream)'), 'the row is the effective model')
})

check('the model catalog has search, active filter, and useful sorting', () => {
  assert.ok(source.includes("type: 'search', className: 'dcad-input dcad-search'"), 'searches name and id')
  assert.ok(source.includes("'aria-pressed': filter === value"), 'filter state is accessible')
  assert.ok(source.includes("['ratio', 'models.sortRatio']"), 'can compare models by multiplier')
  assert.ok(source.includes('visibleModels.slice(0, pageSize).map'), 'render filtered models in batches for large catalogs')
  assert.ok(source.includes('dcad-model-preview'), 'batch tests preview the scope before execution')
})

check('diagnostics lead with health and offer redacted copy', () => {
  assert.ok(source.includes("t('diag.version')"), 'diagnostics identify the plugin version')
  assert.ok(source.includes('dcad-diagnostic-summary'), 'health summary is above machine details')
  assert.ok(source.includes('navigator.clipboard.writeText(reportText)'), 'one action copies the redacted report')
  assert.ok(source.includes('dcad-diag-files'), 'technical details and redacted JSON share a disclosure group')
  has('.dcad-reading{grid-template-areas:"icon title action" ". value value"', 'narrow readings use the space below their actions')
})

check('settings tab panels stay mounted and have matching controls', () => {
  assert.ok(source.includes('hidden: tab !== id'), 'switching tabs keeps component state')
  assert.ok(source.includes("'aria-controls': `${panelId}-panel-${id}`"), 'each tab points to its own panel')
  assert.ok(source.includes('tabButtons.current[next]?.focus()'), 'keyboard navigation moves focus as well as selection')
})

check('settings routes populate independently and can be retried', () => {
  assert.ok(source.includes('getRoute(path, { signal: controller.signal })'), 'the four reads are cancellable')
  assert.ok(source.includes('if (controller.signal.aborted) return false'), 'a superseded response cannot replace fresh data')
  assert.ok(source.includes('mergeCredits(path, current[path], value)') && source.includes('publish(value)'),
    'each route publishes its result without waiting for other account probes')
  assert.ok(source.includes('onSaved: loadModels'), 'model saves reload only the model catalog')
  assert.ok(source.includes("t('common.retry')"), 'a failed read can be retried in place')
})
