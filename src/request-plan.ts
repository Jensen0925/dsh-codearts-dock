/** Requirements are copied from the original route and the actual request.
 * Missing evidence must never be replaced with a different model's defaults. */
export type Requirements = {
  id: string
  context?: number | null
  output?: number
  images: boolean
  effort?: string
}

export type Capabilities = {
  id: string
  context?: number | null
  maxOutput?: number
  supportsImages?: boolean
  strengths?: readonly string[]
  allowOff?: boolean
}

export type CodeArtsModel = Capabilities & {
  catalogSource?: 'enterprise' | 'builtin'
  declaredBudget?: boolean
}

export type RequestIntent = Requirements & {
  scope?: string | null
  model?: CodeArtsModel
  /** A cached or static roster cannot authorize a transfer to another principal. */
  live: boolean
}

export function needsImages(messages?: readonly { content?: unknown }[]) {
  return messages?.some(({ content }) => Array.isArray(content)
    && content.some(part => part?.type === 'image' && part.offloaded !== true)) ?? false
}

function covers(limit: number | null | undefined, required: number | null | undefined) {
  return required == null || (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= required)
}

export function satisfies(model: Capabilities | undefined, required: Requirements) {
  if (!model || model.id !== required.id || !covers(model.context, required.context)
    || !covers(model.maxOutput, required.output) || (required.images && !model.supportsImages)) return false
  if (required.effort == null) return true
  if (required.effort === 'off' && model.allowOff === false) return false
  return model.strengths?.includes(required.effort) === true
}
