/** Read installed Host code only; never launch the app or read its user profile. */
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_PACKAGE = '@deepseek-ai/dsh-llm'
export type HostLocation = { kind: 'directory' | 'asar'; path: string }

/** An explicit path takes priority; a bad override fails instead of silently skipping. */
export function findInstalledHost(options: {
  installDir?: string; platform?: NodeJS.Platform; homeDir?: string; exists?: (path: string) => boolean
} = {}): HostLocation | undefined {
  const exists = options.exists ?? existsSync
  const locate = (base: string): HostLocation | undefined => {
    if (exists(join(base, 'node_modules', HOST_PACKAGE, 'package.json'))) return { kind: 'directory', path: base }
    const archive = base.match(/^(.*\.asar)(?:[/\\]dsh)?$/)?.[1]
    for (const path of [archive, join(base, 'Contents', 'Resources', 'app.asar'), join(base, 'app.asar')]) {
      if (path && exists(path)) return { kind: 'asar', path }
    }
  }
  const explicit = (options.installDir ?? process.env.DSH_INSTALL_DIR)?.trim()
  if (explicit) {
    const resolved = resolve(explicit)
    // DSH's own shell variable points at its CLI package, not its install root.
    const cliRoot = resolved.match(/^(.*)[/\\]node_modules[/\\]@deepseek-ai[/\\]dsh$/)?.[1]
    const found = locate(resolved) ?? (cliRoot ? locate(cliRoot) : undefined)
    if (!found) throw new Error('DSH_INSTALL_DIR does not contain the installed Host package or app.asar')
    return found
  }
  if ((options.platform ?? process.platform) !== 'darwin') return undefined
  for (const base of ['/Applications/DeepSeek Harness.app', join(options.homeDir ?? homedir(), 'Applications', 'DeepSeek Harness.app')]) {
    const found = locate(base)
    if (found) return found
  }
}

type ArchiveEntry = { files?: Record<string, ArchiveEntry>; size?: number; offset?: string; unpacked?: boolean; link?: string }

/** Electron ASAR uses an 8-byte size pickle, a header pickle, then file bytes. */
function readArchive(path: string) {
  const fd = openSync(path, 'r')
  const archiveSize = fstatSync(fd).size
  const bytes = (size: number, at: number) => {
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(at) || at < 0 || at + size > archiveSize) throw new Error('Invalid Host ASAR file bounds')
    const buffer = Buffer.alloc(size)
    for (let read = 0; read < size;) {
      const count = readSync(fd, buffer, read, size - read, at + read)
      if (!count) throw new Error('Truncated Host ASAR file')
      read += count
    }
    return buffer
  }
  try {
    const sizes = bytes(16, 0)
    const headerSize = sizes.readUInt32LE(4)
    const jsonSize = sizes.readUInt32LE(12)
    if (sizes.readUInt32LE(0) !== 4 || headerSize < jsonSize + 8 || jsonSize > 64 * 1024 * 1024) throw new Error('Invalid Host ASAR header')
    const header: ArchiveEntry = JSON.parse(bytes(jsonSize, 16).toString('utf8'))
    const entry = (internal: string): ArchiveEntry | undefined => {
      let current: ArchiveEntry | undefined = header
      for (const part of internal.split('/')) current = current?.files && Object.hasOwn(current.files, part) ? current.files[part] : undefined
      return current
    }
    const content = (internal: string) => {
      const file = entry(internal)
      if (!file || file.files || file.link) throw new Error(`Missing regular Host file: ${internal}`)
      return file.unpacked ? readFileSync(join(`${path}.unpacked`, internal)) : bytes(file.size!, 8 + headerSize + Number(file.offset))
    }
    const extract = (internal: string, destination: string) => {
      const file = entry(internal)
      if (!file || file.link) throw new Error(`Unsupported Host archive entry: ${internal}`)
      if (file.files) {
        mkdirSync(destination, { recursive: true })
        for (const name of Object.keys(file.files)) {
          if (name === '.' || name === '..' || /[/\\]/.test(name)) throw new Error('Unsafe Host archive entry name')
          extract(`${internal}/${name}`, join(destination, name))
        }
      } else if (file.unpacked) {
        copyFileSync(join(`${path}.unpacked`, internal), destination)
      } else writeFileSync(destination, content(internal))
    }
    return { entry, content, extract, close: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/** Materialize just the installed LLM package and dependency closure in a disposable directory. */
export function materializeHostArchive(path: string, packages: readonly string[] = []) {
  const archive = readArchive(path)
  const base = mkdtempSync(join(tmpdir(), 'dca-host-assembler-'))
  const cleanup = () => rmSync(base, { recursive: true, force: true })
  try {
    const visited = new Set<string>()
    const extractPackage = (name: string, required = true) => {
      if (visited.has(name)) return
      if (!/^(?:@[^/\\.][^/\\]*\/)?[^/\\.][^/\\]*$/.test(name)) throw new Error('Invalid Host dependency name')
      const internal = [`dsh/node_modules/${name}`, `node_modules/${name}`].find(candidate => archive.entry(`${candidate}/package.json`))
      if (!internal) {
        if (required) throw new Error(`Missing installed Host dependency: ${name}`)
        return
      }
      visited.add(name)
      const manifest = JSON.parse(archive.content(`${internal}/package.json`).toString('utf8'))
      const destination = join(base, 'node_modules', name)
      mkdirSync(dirname(destination), { recursive: true })
      archive.extract(internal, destination)
      for (const dependency of Object.keys(manifest.dependencies ?? {})) extractPackage(dependency, !Object.hasOwn(manifest.optionalDependencies ?? {}, dependency))
      for (const dependency of Object.keys(manifest.peerDependencies ?? {})) extractPackage(dependency, false)
    }
    for (const name of [HOST_PACKAGE, ...packages]) extractPackage(name)
    writeFileSync(join(base, 'package.json'), archive.content('dsh/package.json'))
    return { base, cleanup }
  } catch (error) {
    cleanup()
    throw error
  } finally { archive.close() }
}

export async function loadInstalledHost(location: HostLocation, packages: readonly string[] = []) {
  const materialized = location.kind === 'asar' ? materializeHostArchive(location.path, packages) : { base: location.path, cleanup() {} }
  try {
    const req = createRequire(join(materialized.base, 'package.json'))
    const manifest = JSON.parse(readFileSync(req.resolve(`${HOST_PACKAGE}/package.json`), 'utf8'))
    const host = await import(pathToFileURL(req.resolve(HOST_PACKAGE)).href)
    if (typeof host.BlockAssembler !== 'function') throw new Error('BlockAssembler is not exported by the installed Host')
    return { ...host, base: materialized.base, BlockAssembler: host.BlockAssembler, LlmRuntime: host.LlmRuntime, version: manifest.version as string, cleanup: materialized.cleanup }
  } catch (error) {
    materialized.cleanup()
    throw error
  }
}

/** Load an additional Host contract through the same directory/ASAR discovery. */
export async function loadInstalledHostPackage(location: HostLocation, name: string) {
  const materialized = location.kind === 'asar' ? materializeHostArchive(location.path, [name]) : { base: location.path, cleanup() {} }
  try {
    const req = createRequire(join(materialized.base, 'package.json'))
    const module = await import(pathToFileURL(req.resolve(name)).href)
    return { module, cleanup: materialized.cleanup }
  } catch (error) {
    materialized.cleanup()
    throw error
  }
}
