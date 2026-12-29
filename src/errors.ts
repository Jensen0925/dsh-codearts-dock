/** Preserve useful messages from both Error instances and message-shaped throws. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String(error.message)
  }
  return String(error)
}

/** Shared by the local repositories and surfaced as 400/409 by their routes. */
export class InputError extends Error { declare readonly status?: number }
export class StateConflictError extends InputError { readonly status = 409 }
