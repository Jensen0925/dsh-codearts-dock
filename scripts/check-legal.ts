#!/usr/bin/env node
/** Check release-document consistency. This is not a legal review. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const checks: Array<[string, () => boolean]> = []
const file = (name: string) => {
  const path = resolve(root, name)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}
const has = (name: string, pattern: RegExp) => pattern.test(file(name))
const firstLines = (name: string, count: number) => file(name).split(/\r?\n/).slice(0, count).join('\n')
const check = (label: string, passes: () => boolean) => checks.push([label, passes])

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

check('LICENSE 存在且为 MIT', () => file('LICENSE').split(/\r?\n/).slice(0, 2).join('\n').includes('MIT'))
check('DISCLAIMER.md 存在', () => existsSync(resolve(root, 'DISCLAIMER.md')))
check('DISCLAIMER 声明无关联', () => has('DISCLAIMER.md', /没有任何关联/))
check('DISCLAIMER 声明商标描述性使用', () => has('DISCLAIMER.md', /描述性使用/))
check('DISCLAIMER 声明无担保', () => has('DISCLAIMER.md', /按原样/i))
check('SECURITY.md 存在', () => existsSync(resolve(root, 'SECURITY.md')))
check('README 顶部有非官方声明', () => /非官方/.test(firstLines('README.md', 12)))
check('README 声明与华为无关联', () => /无任何关联/.test(firstLines('README.md', 12)))
check('README 链到免责声明', () => has('README.md', /DISCLAIMER\.md/))
check('README 链到安全说明', () => has('README.md', /SECURITY\.md/))
check('THIRD_PARTY_NOTICES 存在', () => existsSync(resolve(root, 'THIRD_PARTY_NOTICES.md')))
check('README 无逆向措辞', () => !/看内核源码|逆向工程|反编译/i.test(file('README.md')))
check('README 声明不绕过计费', () => has('README.md', /不绕过计费/))
check('凭据借用声明仅本机本人', () => has('README.md', /本机/) && has('README.md', /本人/))
check('凭证文件权限 0600', () => walk(resolve(root, 'src')).some((path) =>
  /^accounts\..+$/.test(basename(path)) && /0o600/.test(readFileSync(path, 'utf8'))))
check('无第三方遥测域名', () => ![...walk(resolve(root, 'src')), resolve(root, 'client.js')].some((path) => /google-analytics\.com|sentry\.io|api\.segment\.io|mixpanel\.com|posthog|amplitude/i.test(readFileSync(path, 'utf8'))))
check('package.json 有 license 字段', () => has('package.json', /"license": "MIT"/))
check('package.json 无死链接', () => !/"(repository|bugs|homepage)"[^}]*github\.com\/Jensen0925\/dsh-connect-codearts/.test(file('package.json')))
check('README 使用公开发行名称', () => /CodeArts Dock/.test(firstLines('README.md', 10)))
check('无旧版仅限自用的发行声明', () => !/仓库已删除|未公开发布|不通过 npm/.test(`${file('README.md')}\n${file('DISCLAIMER.md')}`))
check('新文档已列入 files', () => has('package.json', /DISCLAIMER\.md/) && has('package.json', /SECURITY\.md/))
check('.gitignore 排除凭证文件', () => has('.gitignore', /credentials\.json/))

console.log('=== 发布文档与安全说明检查 ===')
let failed = false
for (const [label, passes] of checks) {
  const passed = passes()
  console.log(`${passed ? '✓' : '✗'} ${label}`)
  failed ||= !passed
}
console.log(`\n${failed ? '有未通过项，见上。' : '全部通过。'}`)
process.exitCode = failed ? 1 : 0
