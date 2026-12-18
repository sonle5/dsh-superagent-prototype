/** Access → Clusters: the person's Kubernetes clusters, reached through per-cluster ssh tunnels the gateway runs. */
import { useState, type FormEvent } from 'react'
import type { Api, ApiResponse, ClusterView } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { when } from './text.ts'
import { Hint, Section } from './widgets.tsx'

type ClusterForm = Api['POST gateway/deployment/:id/clusters']['body']
type Connected = ApiResponse<'POST gateway/deployment/:id/clusters'>

const tone = (state: ClusterView['state']) => state === 'connected' ? 'success' : state === 'tunnel-down' ? 'warning' : 'danger'
const EMPTY = { name: '', namespace: '', chips: '', host: '', user: '', apiHostPort: '', minterToken: '' }

/** The connect form as the gateway takes it; empty optional fields are left out. The helper reads the CA from the
 * cluster's kube-public cluster-info and the TLS name defaults to the API host. */
function formOf(fields: typeof EMPTY, hostKeyFingerprint?: string): ClusterForm {
  return {
    name: fields.name.trim(),
    ...fields.namespace.trim() ? { namespace: fields.namespace.trim() } : {},
    chips: fields.chips.split(',').map(chip => chip.trim()).filter(Boolean),
    route: { host: fields.host.trim(), user: fields.user.trim(), apiHostPort: fields.apiHostPort.trim() },
    minterToken: fields.minterToken.trim(),
    ...hostKeyFingerprint ? { hostKeyFingerprint } : {},
  }
}

/** The command that adds the key line on a bastion set up with nexus-compiler's platform/bastion.sh (installed as
 * nexus-bastion, whose add-key checks the line's shape and appends it once), single-quoted for the shell. */
function addKeyCommand(host: string, line: string): string {
  return `printf '%s\\n' '${line.replaceAll("'", "'\\''")}' | ssh root@${host.trim()} nexus-bastion add-key`
}

export function AccessClusters({ signedIn }: { signedIn: boolean }) {
  const { t, call, deployment, notify } = usePanel()
  const list = usePoll(
    () => deployment && signedIn ? call('GET gateway/deployment/:id/clusters', { id: deployment.id }) : Promise.resolve(undefined),
    [call, deployment?.id, signedIn], 30_000,
  )
  const [fields, setFields] = useState(EMPTY)
  const [pending, setPending] = useState<Connected>()
  // The key line to delete from the far end's authorized_keys after the last remove.
  const [deleteLine, setDeleteLine] = useState<string>()
  const set = (name: keyof typeof EMPTY) => (event: { target: { value: string } }) =>
    setFields(previous => ({ ...previous, [name]: event.target.value }))
  const connect = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!deployment) return
    const result = await call('POST gateway/deployment/:id/clusters', { id: deployment.id, body: formOf(fields, pending?.hostKeyFingerprint) })
    if (result.state === 'host-key-pending') {
      setPending(result)
      setDeleteLine(undefined)
      return
    }
    setPending(undefined)
    setFields(EMPTY)
    notify(t('accessClustersConnected', { name: result.name, state: result.state }))
  }, { reload: list.reload })
  const renew = useAction(async (name: string) => {
    if (!deployment) return
    await call('POST gateway/deployment/:id/clusters/:name/renew', { id: deployment.id, name })
    notify(t('accessClustersRenewed', { name }))
  }, { reload: list.reload })
  const remove = useAction(async (name: string) => {
    if (!deployment) return
    const removed = await call('DELETE gateway/deployment/:id/clusters/:name', { id: deployment.id, name })
    setDeleteLine(removed.authorizedKey ?? undefined)
    notify(t('accessClustersRemoved', { name }))
  }, { reload: list.reload })
  const busy = connect.busy || renew.busy || remove.busy
  const clusters = list.data?.clusters ?? []
  return <Section title={t('accessClustersTitle')}>
    <Hint>{t('accessClustersHint')}</Hint>
    {!signedIn ? <Hint>{t('gatewaySignIn')}</Hint> : <>
      {list.error && <p className="dt-error" role="status">{list.error.message}</p>}
      {clusters.length === 0 ? <Hint>{t('accessClustersNone')}</Hint> : <div className="dt-access-grid">
        {clusters.map(cluster => <article className="dt-card dt-access-card" key={cluster.name}>
          <div className="dt-card-head"><span className="dt-card-title">{cluster.name}</span>
            <Tag tone={tone(cluster.state)}>{cluster.state}</Tag></div>
          <p className="dt-mono">{cluster.context} · {cluster.namespace}</p>
          {cluster.chips.length > 0 && <p className="dt-hint">{cluster.chips.join(t('listSeparator'))}</p>}
          <p className="dt-hint">{t('accessClustersExpires', { at: cluster.expiresAt ? when(cluster.expiresAt, t('lang')) : t('unsetValue') })}</p>
          {cluster.tunnel && <p className="dt-hint">
            {t('accessClustersTunnel', { systemd: cluster.tunnel.systemd, restarts: cluster.tunnel.restarts })}</p>}
          {cluster.tunnel?.lastError && <p className="dt-mono">{cluster.tunnel.lastError}</p>}
          {cluster.state === 'host-key-changed' && <div role="status">
            <p className="dt-hint">{t('accessClustersHostKeyChanged')}</p>
            {cluster.hostKeyFingerprint && <pre className="dt-mono dt-access-key">{cluster.hostKeyFingerprint}</pre>}
          </div>}
          <div className="dt-row-buttons">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => { void renew.run(cluster.name) }}>
              {t('accessClustersRenew')}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void remove.run(cluster.name) }}>
              {t('accessClustersRemove')}</Button>
          </div>
        </article>)}
      </div>}
      {deleteLine && <div role="status">
        <p className="dt-hint">{t('accessClustersDeleteKey')}</p>
        <pre className="dt-mono dt-access-key">{deleteLine}</pre>
      </div>}
      <form className="dt-form dt-access-provider" onSubmit={event => { void connect.run(event) }}>
        <strong>{t('accessClustersConnect')}</strong>
        <Fields disabled={busy || !deployment || pending !== undefined}>
          <Field label={t('accessClustersName')}><Input value={fields.name} onChange={set('name')} required /></Field>
          <Field label={t('accessClustersNamespace')}>
            <Input value={fields.namespace} placeholder="supercompiler" onChange={set('namespace')} /></Field>
          <Field label={t('accessClustersChips')}><Input value={fields.chips} placeholder="mi355x" onChange={set('chips')} /></Field>
          <Field label={t('accessClustersHost')} hint={t('accessClustersHostHint')}><Input value={fields.host} onChange={set('host')} required /></Field>
          <Field label={t('accessClustersUser')}><Input value={fields.user} onChange={set('user')} required /></Field>
          <Field label={t('accessClustersApi')}>
            <Input value={fields.apiHostPort} placeholder="10.0.0.10:6443" onChange={set('apiHostPort')} required /></Field>
          <Field label={t('accessClustersMinter')} hint={t('accessClustersMinterHint')}>
            <Input type="password" autoComplete="new-password" value={fields.minterToken} onChange={set('minterToken')} required />
          </Field>
        </Fields>
        {pending ? <>
          <p className="dt-hint" role="status">{t('accessClustersAddKey', { host: fields.host.trim(), user: fields.user.trim() })}</p>
          <pre className="dt-mono dt-access-key">{addKeyCommand(fields.host, pending.authorizedKey)}</pre>
          <div className="dt-row-buttons">
            <Button variant="outline" size="sm" icon={<Icon name="copy" />} onClick={() => {
              void navigator.clipboard.writeText(addKeyCommand(fields.host, pending.authorizedKey))
                .then(() => notify(t('copied')), () => notify(t('accessClustersCopyFailed')))
            }}>{t('accessClustersCopyCommand')}</Button>
          </div>
          <p className="dt-hint">{t('accessClustersConfirmKey', { host: fields.host.trim() })}</p>
          <pre className="dt-mono dt-access-key">{pending.hostKeyFingerprint}</pre>
          <div className="dt-row-buttons">
            <Button type="submit" variant="primary" icon={<Icon name="shield" size={14} />} disabled={busy}>
              {t('accessClustersConfirm')}</Button>
            <Button variant="ghost" disabled={busy} onClick={() => setPending(undefined)}>{t('accessAgentCancel')}</Button>
          </div>
        </> : <Button type="submit" variant="primary" disabled={busy || !deployment}>{t('accessClustersConnect')}</Button>}
      </form>
    </>}
  </Section>
}
