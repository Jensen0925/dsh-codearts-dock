/** Opt-in browser authorization verification. Never writes credentials or calls chat. */
import { randomBytes } from 'node:crypto'
import { writeFile, rename } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { authorizeUrl, createDpopKey, createPkce, ProbeError, startCallback, verifyTicket, verifyTokens, type AuthStyle, type ProbeStage, type ProbeStatus } from '../src/browser-auth.js'
export * from '../src/browser-auth.js'
const PLUGIN_NAME = 'dsh-codearts-dock'

export function parseArgs(args: string[]) {
  let clientId = PLUGIN_NAME, authStyle: AuthStyle = 'ide', timeoutMs = 15 * 60_000, statusFile: string | undefined
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], value = args[++index]
    if (!value) throw new ProbeError('argument_value_missing')
    if (flag === '--client-id' && /^[A-Za-z0-9._-]{1,100}$/.test(value)) clientId = value
    else if (flag === '--auth-style' && (value === 'cli' || value === 'ide')) authStyle = value
    else if (flag === '--timeout-ms' && /^\d+$/.test(value) && Number(value) >= 1000 && Number(value) <= 3_600_000) timeoutMs = Number(value)
    else if (flag === '--status-file') statusFile = value
    else throw new ProbeError('argument_invalid')
  }
  return { clientId, authStyle, timeoutMs, statusFile }
}
export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  const ticketId = randomBytes(32).toString('hex'), pkce = createPkce(), privateKey = createDpopKey()
  let callback: Awaited<ReturnType<typeof startCallback>> | undefined
  let status: ProbeStatus = { stage: 'waiting_browser', clientId: options.clientId, authStyle: options.authStyle, ok: false, at: new Date().toISOString() }
  const output = async (stage: ProbeStage, details: Partial<ProbeStatus> = {}) => {
    status = { ...status, ...details, stage, ok: stage === 'complete', at: new Date().toISOString() }
    if (options.statusFile) { const temp = `${options.statusFile}.${process.pid}.tmp`; await writeFile(temp, JSON.stringify(status, null, 2) + '\n', { mode: 0o600 }); await rename(temp, options.statusFile) }
    console.log(JSON.stringify(status))
  }
  let timedOut = false
  const deadline = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs)
  try {
    callback = await startCallback({ ticketId, stateMode: 'portal', signal: controller.signal, timeoutMs: options.timeoutMs })
    await output('waiting_browser', { port: callback.port })
    console.log(JSON.stringify({ authorizeUrl: authorizeUrl({ ...options, port: callback.port, ticketId, challenge: pkce.challenge }), port: callback.port }))
    let returned = await callback.result
    while (true) {
      await output('callback_received')
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
      let codeExchanged = false
      try {
        const facts = returned.kind === 'code'
          ? await verifyTokens({ ...options, privateKey, code: returned.code, verifier: pkce.verifier, port: callback.port, signal, onStage: async (stage, details) => {
            if (stage === 'exchange_success') codeExchanged = true
            await output(stage, details)
          } })
          : await verifyTicket({ ticketId, secret: returned.secret, signal, onStage: output })
        await output('complete', facts)
        break
      } catch (error) {
        const safe = error instanceof ProbeError ? error : new ProbeError('verification_failed')
        // A refresh failure after a successful exchange is a probe result, not
        // an invalid callback candidate that another browser return can fix.
        const invalidAuthorizationCode = returned.kind === 'code' && !codeExchanged && safe.reason === 'token_http_failed' && safe.httpStatus === 400 && safe.upstreamCode === 'invalid_grant'
        const invalidTicket = returned.kind === 'ticket' && (safe.reason === 'ticket_credentials_unavailable' || safe.reason === 'ticket_http_failed' && [400, 404].includes(safe.httpStatus ?? 0))
        if (!invalidAuthorizationCode && !invalidTicket) throw error
        await output('waiting_browser', { port: callback.port })
        returned = await callback.nextResult()
      }
    }
  } catch (error) {
    const safe = error instanceof ProbeError ? error : new ProbeError('verification_failed')
    await output(timedOut || safe.reason === 'timeout' ? 'timeout' : controller.signal.aborted || safe.reason === 'cancelled' ? 'cancelled' : 'failed', { reason: safe.reason, ...(safe.httpStatus ? { httpStatus: safe.httpStatus } : {}), ...(safe.upstreamCode ? { upstreamCode: safe.upstreamCode } : {}) })
    process.exitCode = 1
  } finally {
    clearTimeout(deadline); callback?.close(); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel)
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { console.error(JSON.stringify({ ok: false, stage: 'failed', reason: 'probe_setup_failed' })); process.exitCode = 1 })
}
