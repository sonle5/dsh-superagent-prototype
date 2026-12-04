/** What model routes and GitHub tokens can do, from the holds and budgets the deployment reports: Available, Rate-limited or Failing. */
import type { StateView } from './api.ts'
import { Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { when } from './text.ts'
import { ConfirmButton } from './widgets.tsx'

export type Hold = StateView['holds'][number]
export type Budget = NonNullable<StateView['github']>['budget']
/** First probe delay and its ceiling, which the panel shows as when a held route is checked next. */
const PROBE_FIRST_MS = 2 * 60_000, PROBE_MAX_MS = 15 * 60_000

/** When the next check of a held route runs, as the deployment schedules it. */
function nextProbe(item: Hold): string {
  const last = Date.parse(item.probedAt ?? item.at), delay = Math.min(PROBE_FIRST_MS * 2 ** item.probes, PROBE_MAX_MS)
  const reset = item.resetAt ? Date.parse(item.resetAt) : NaN
  return new Date(Number.isFinite(reset) && reset > last + delay ? reset : last + delay).toISOString()
}
/** The first hold on any of `providers`, which keeps the work that needs them from going out. */
export function heldBy(holds: readonly Hold[], providers: readonly string[]): Hold | undefined {
  return holds.find(item => providers.includes(item.provider))
}
/** True when a GitHub {@link Budget} is down to the reserve kept for the queued writes that reads never spend. */
export function budgetTight(budget: Budget): boolean {
  return !!budget && budget.remaining < 200
}
/**
 * The usability tag of an account whose credential state is already shown: a spent limit is Rate-limited, with when the route
 * is checked next, and another error is Failing, with the last error and when it happened; a successful call is Available.
 */
export function UsabilityTag({ hold: held }: { hold: Hold | undefined }) {
  const { t } = usePanel()
  const lang = t('lang')
  if (!held) return <Tag tone="success">{t('limitsAvailable')}</Tag>
  // A spent shared limit is a rate limit, a quota or a cooldown, which its route states while other failures keep no budget.
  const rateLimited = held.kind === 'model' || /rate|quota|cooldown|too many/i.test(held.error)
  return <Tag tone={rateLimited ? 'warning' : 'danger'} title={`${held.error} · ${when(held.at, lang)}`}>
    {rateLimited ? t('limitsRateLimitedNext', { at: when(nextProbe(held), lang) }) : t('limitsFailing')}
  </Tag>
}
/** Resume now: lifts every hold at once, so the tickets that waited go on by the route the settings name now. */
export function ResumeHolds({ count, onDone }: { count: number; onDone: () => Promise<unknown> }) {
  const { t, call } = usePanel()
  return <ConfirmButton variant="outline" icon="play" label={t('limitsResumeNow')} title={t('limitsResumeNow')}
    message={t('limitsResumeConfirm', { count })} onConfirm={async () => { await call('POST limits/resume'); await onDone() }} />
}
/** The held routes and tokens, when each failed and its last error, with Resume now; renders nothing while nothing is held. */
export function HoldsBanner({ state, reload }: { state: StateView; reload: () => Promise<unknown> }) {
  const { t } = usePanel()
  const lang = t('lang')
  if (!state.holds.length) return null
  const github = state.github
  const tight = github?.budget && budgetTight(github.budget)
  return <div className="dt-banner dt-danger" role="status">
    {state.holds.map(item => <p key={item.key} className="dt-banner-line">
      <span className="dt-banner-label">{t('limitsUnavailableSince', { route: item.label, at: when(item.at, lang) })}</span>
      <span className="dt-banner-detail dt-mono">{item.error}</span>
    </p>)}
    {tight && github?.budget && <p className="dt-banner-line"><span className="dt-banner-label">
      {t('limitsReserve', { remaining: String(github.budget.remaining) })}</span></p>}
    <div className="dt-banner-actions">
      <ResumeHolds count={state.holds.length} onDone={reload} />
    </div>
  </div>
}
