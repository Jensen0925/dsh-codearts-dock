#!/usr/bin/env node
/** Compile the browser client as a plain loader script and normalize its output. */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = fileURLToPath(new URL('../client.js', import.meta.url))
const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))

execFileSync('tsc', ['-p', 'tsconfig.client.json'], { cwd: root, stdio: 'inherit' })

const source = readFileSync(output, 'utf8')
const versioned = source.replaceAll('__DCA_PACKAGE_VERSION__', String(manifest.version))
const normalized = versioned.replace(/[\t ]+$/gm, '')
if (normalized !== source) writeFileSync(output, normalized)
