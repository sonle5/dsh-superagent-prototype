/** Reads the Host model catalog from the DSH 0.4 model controller or the pre-0.4 Session controller. */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'

/** A Session controller that serves the model catalog itself before DSH 0.4. */
function legacyCatalog(service: object): (() => Promise<ModelCatalog>) | undefined {
  if (!('modelCatalog' in service)) return undefined
  const method = service.modelCatalog
  if (typeof method !== 'function') return undefined
  return () => Promise.resolve(method.call(service) as Promise<ModelCatalog>)
}

/**
 * Read the deployment model catalog.
 * @param ctx - Host context carrying the model controller, or the pre-0.4 Session controller instead.
 * @returns the default selection, provider groups, and failures.
 */
export function hostModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const controller = ctx.get('modelController')
  if (controller !== undefined && typeof controller.catalog === 'function') return controller.catalog()
  const sessionController = ctx.get('sessionController')
  const legacy = sessionController === undefined ? undefined : legacyCatalog(sessionController)
  if (legacy !== undefined) return legacy()
  return Promise.reject(new Error('This DSH Host exposes no model catalog'))
}
