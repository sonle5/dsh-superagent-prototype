/** Deployment-scoped native ids shared with the controller's aggregate Sidebar. */

function base64url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Encode one deployment-local Session id for `uiWorkspace.openSession`.
 * @param deployment - Stable deployment id.
 * @param sessionId - Session id in that deployment's DSH profile.
 * @returns Aggregate Session id.
 */
export function nativeSessionId(deployment: string, sessionId: string): string {
  return `dsh-superagent.session.${base64url(deployment)}.${base64url(sessionId)}`
}

/** A Ticket by its worker's Session: its id, and the deployment that has it unless this host does. */
export interface WorkerTicket { ticket: string; deployment?: string }
const decoded = (value: string): string => atob(value.replace(/-/g, '+').replace(/_/g, '/'))
/**
 * Find the Ticket of a conversation on screen.
 * @param sessionId - Aggregate Session id, or the id in this host's own DSH profile.
 * @returns The Ticket whose worker Session it is, or undefined for any other Session.
 */
export function workerTicket(sessionId: string): WorkerTicket | undefined {
  try {
    const [, deployment, session] = /^dsh-superagent\.session\.([\w-]+)\.([\w-]+)$/.exec(sessionId) ?? []
    const [, ticket] = /^worker-(.+)$/.exec(session ? decoded(session) : sessionId) ?? []
    return ticket ? { ticket, ...deployment ? { deployment: decoded(deployment) } : {} } : undefined
  } catch { return undefined /* No Session id of ours. */ }
}
