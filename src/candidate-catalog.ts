import { createHash } from 'node:crypto'
import { readAccountIdentity } from './account.js'
import { accountIdentityKey } from './accounts.js'
import { MadaoClient } from './gateway.js'
import { discoverModels } from './models.js'
import { satisfies, type CodeArtsModel, type RequestIntent } from './request-plan.js'

export type RouteOwner = {
  accountId?: string
  scope: string
  gateway: string
  tenant?: string
}

export type CandidateCatalog = {
  gateway: string
  principal: string
  tenant: string
  models: readonly CodeArtsModel[]
}

type Credential = { ak: string; sk: string; securityToken: string }

/** Share only in-flight reads of the *same* credential and endpoint. No
 * authorization survives a completed read or a credential replacement. */
export function candidateCatalogReader() {
  const reading = new Map<string, Promise<CandidateCatalog | undefined>>()
  return (key: Credential, gateway: string) => {
    const version = createHash('sha256').update(JSON.stringify([gateway, key.ak, key.sk, key.securityToken])).digest('hex')
    const pending = reading.get(version)
    if (pending) return pending
    const lookup = (async (): Promise<CandidateCatalog | undefined> => {
      const signal = AbortSignal.timeout(30_000)
      const client = new MadaoClient({ gateway, credentials: { ...key } })
      // Verifying the signed principal also covers legacy, opaque STS tokens.
      const identity = await readAccountIdentity({ getJson: path => client.getJson(path, { signal }) })
      const result = await discoverModels(client, { signal })
      if (result.source !== 'gateway' || signal.aborted) return
      // Never retain partially decoded thinking levels as positive evidence.
      const models = result.invalidVariants?.size
        ? result.models.map(row => result.invalidVariants!.has(row.id) ? { ...row, strengths: [] } : row)
        : result.models
      return { gateway, principal: accountIdentityKey(identity), tenant: identity.domainId, models }
    })().finally(() => reading.delete(version))
    reading.set(version, lookup)
    return lookup
  }
}

export function acceptsTransfer(intent: RequestIntent, owner: RouteOwner, principal: string | undefined, proof?: CandidateCatalog) {
  if (!intent.live || !intent.model?.catalogSource || !intent.model.declaredBudget
    || !proof?.principal || (principal && principal !== proof.principal)
    || proof.gateway !== owner.gateway || owner.scope !== intent.scope) return false
  const model = proof.models.find(row => row.id === intent.id)
  // Builtins are gateway-wide. An enterprise identifier is tenant-local and
  // cannot be substituted by a builtin even if the display name also matches.
  if (intent.model.catalogSource === 'enterprise' && (!owner.tenant || owner.tenant !== proof.tenant)) return false
  return model?.declaredBudget === true && model.catalogSource === intent.model.catalogSource && satisfies(model, intent)
}
