/** Host model catalog reads across DSH 0.2.x's SessionController and 0.3/0.4's ModelController. */
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { hostModelCatalog } from '../src/app/model-catalog.ts'

const catalog = {
  default: { provider: 'p', model: 'm' },
  groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
  failures: [],
}

it('reads modelController.catalog on DSH 0.3 and 0.4', async () => {
  const ctx = new Context()
  const catalogMethod = vi.fn(async () => catalog)
  ctx.reflect.provide('modelController', { catalog: catalogMethod })
  const legacy = vi.fn(async () => catalog)
  ctx.reflect.provide('sessionController', { modelCatalog: legacy })
  await expect(hostModelCatalog(ctx)).resolves.toEqual(catalog)
  expect(catalogMethod).toHaveBeenCalledOnce()
  expect(legacy).not.toHaveBeenCalled()
})

it('reads sessionController.modelCatalog on DSH 0.2.x', async () => {
  const ctx = new Context()
  const legacy = vi.fn(async () => catalog)
  ctx.reflect.provide('sessionController', { modelCatalog: legacy })
  await expect(hostModelCatalog(ctx)).resolves.toEqual(catalog)
  expect(legacy).toHaveBeenCalledOnce()
})

it('does not call a modelController whose catalog is not callable', async () => {
  const ctx = new Context()
  ctx.reflect.provide('modelController', {})
  ctx.reflect.provide('sessionController', { modelCatalog: async () => catalog })
  await expect(hostModelCatalog(ctx)).resolves.toEqual(catalog)
})

it('rejects when the Host exposes no model catalog', async () => {
  await expect(hostModelCatalog(new Context())).rejects.toThrow('exposes no model catalog')
})
