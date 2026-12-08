'use client'

import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Building2, Plus, Loader2, Wifi, Receipt, Globe, Eye, Pause, Play, XCircle, Mail, Download, Check, AlertTriangle, X, User, FileText,
} from 'lucide-react'
import {
  randCents, nfcOrderTotalCents, monthLabel, monthsInclusive, addMonths, YEAR_MONTHS,
  type ResellerClientState, type ResellerNfcKind, type ResellerTerm,
} from '@/lib/reseller-pricing'
import ResellerLevelCard from './ResellerLevelCard'
import ResellerListingForm, { type OwnListing } from './ResellerListingForm'
import ResellerInvoicing from './ResellerInvoicing'

export type Tab = 'clients' | 'nfc' | 'invoices' | 'billing' | 'listing'

// The reseller's own page. Everything comes from /api/reseller, which scopes
// every read and write to the reseller this login runs.

interface Client {
  id: string
  /** 'solo': one person's Cardtly Solo card (lib/reseller-solo). */
  kind: 'team' | 'solo'
  name: string; seats: number; state: ResellerClientState
  cardsMade: number; ownerEmail: string | null; createdAt: string | null; offBill: boolean
  term: ResellerTerm; paidFrom: string | null; paidTo: string | null
  noLogin?: boolean
}
interface Data {
  ownCardFree?: boolean
  /** This month in SAST, YYYY-MM-01. */
  month: string
  reseller: {
    name: string; status: 'active' | 'suspended' | 'ended'; seatPool: number; seatPriceCents: number
    seatPriceYearCents: number
    /** Cardtly Solo, per card. soloReady is false until migration 110 has run. */
    soloPriceCents: number; soloPriceYearCents: number; soloReady?: boolean
    nfcBlankCents: number; nfcPrintedCents: number; nfcShippingCents: number; invoicesReady: boolean
  }
  sold: number
  /** Every card ever sold, for the level. Null when it could not be read. */
  cardsEverSold?: number | null
  /** The level Cardtly gave by hand (resellers.level), if any. */
  levelGiven?: string | null
  /** Their listing on cardtly.com. Null before migration 108. */
  listing?: OwnListing | null
  left: number
  clients: Client[]
  thisMonth: { label: string; seats: number; cents: number }
  nfcOrders: Array<{ id: string; kind: ResellerNfcKind; quantity: number; total_cents: number; client_name: string | null; status: string; tracking_number: string | null; created_at: string }>
  invoices: Array<{ id: string; number: string | null; status: string; issued_at: string | null; due_at: string | null; total_cents: number; outstanding_cents: number }>
}

const inputClass = 'w-full px-4 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring transition'
const accent = 'hsl(var(--accent))'

const STATE_META: Record<ResellerClientState, { label: string; tone: string }> = {
  live: { label: 'Live', tone: '#22c55e' },
  paused: { label: 'Paused', tone: '#f59e0b' },
  cancelled: { label: 'Cancelled', tone: '#94a3b8' },
}
// An order starts as awaiting_payment while its invoice is still a draft nobody
// has sent (lib/reseller placeResellerNfcOrder), so the label does not claim an
// invoice went out: the Invoices tab never lists drafts.
const ORDER_STATUS: Record<string, string> = {
  awaiting_payment: 'Waiting for payment',
  paid: 'Paid, in the queue',
  in_production: 'Being made',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
}
const INVOICE_STATUS: Record<string, { label: string; tone: string }> = {
  issued: { label: 'Unpaid', tone: '#a855f7' },
  sent: { label: 'Unpaid', tone: '#0ea5e9' },
  part_paid: { label: 'Part paid', tone: '#f59e0b' },
  overdue: { label: 'Overdue', tone: '#ef4444' },
  paid: { label: 'Paid', tone: '#22c55e' },
  credited: { label: 'Credited', tone: '#0ea5e9' },
  written_off: { label: 'Written off', tone: '#94a3b8' },
}

const fmtDate = (iso: string | null) => iso
  ? new Date(iso).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })
  : ''

async function post(body: Record<string, any>) {
  const res = await fetch('/api/reseller', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && !data?.error, data }
}

function Pill({ label, tone }: { label: string; tone: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded-md whitespace-nowrap"
      style={{ background: `${tone}1f`, color: tone, border: `1px solid ${tone}55` }}>
      {label}
    </span>
  )
}

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="bg-card border border-border rounded-lg p-4">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className="text-2xl font-bold tabular-nums mt-1">{value}</p>
      {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
    </div>
  )
}

/** previewOf: an admin's "View as reseller" (app/dashboard/reseller ?as=). The page
 *  is loaded as that reseller's main login sees it, and every control below the
 *  tabs is switched off by one disabled fieldset, so nothing can be changed. */
export default function ResellerPanel({ initialTab = 'clients', previewOf }: { initialTab?: Tab; previewOf?: { id: string; name: string } }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>(initialTab)

  async function load() {
    const res = await fetch(previewOf ? `/api/reseller?as=${encodeURIComponent(previewOf.id)}` : '/api/reseller', { cache: 'no-store' })
    const d = await res.json().catch(() => ({}))
    if (!res.ok || d?.error) { setError(d?.error || 'Could not load your reseller account'); return }
    setError(null)
    setData(d)
  }
  useEffect(() => { load() }, [])

  if (error) return <p className="text-sm text-muted-foreground">{error}</p>
  if (!data) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" />Loading</div>
  }

  const r = data.reseller
  const onHold = r.status !== 'active'

  return (
    <div className="space-y-6">
      {previewOf && (
        <div className="rounded-xl px-4 py-3 text-sm flex items-start gap-2 flex-wrap bg-sky-500/10 border border-sky-500/30 text-sky-700 dark:text-sky-300">
          <Eye className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span className="flex-1 min-w-[200px]">
            <strong>Preview:</strong> this is {previewOf.name}&apos;s Reseller page as they see it. Nothing can be changed here.
          </span>
          <a href="/admin?tab=resellers" className="underline font-medium">Back to admin</a>
        </div>
      )}
      <div>
        <p className="section-label">Reseller</p>
        <h1 className="page-title mt-1.5">{r.name}</h1>
        <p className="page-subtitle mt-1.5">
          Give seats to your clients and charge them what you like. Sell each client monthly or yearly: Cardtly invoices
          you {randCents(r.seatPriceCents)} a seat a month, or {randCents(r.seatPriceYearCents)} a seat for a year paid upfront.
          {r.soloReady && <> One person on their own? Sell them Cardtly Solo: {randCents(r.soloPriceCents)} a card a month, or {randCents(r.soloPriceYearCents)} for a year.</>}
        </p>
        {data.ownCardFree && (
          <p className="text-sm mt-2 inline-flex items-center gap-1.5 text-emerald-500">
            <Check className="w-4 h-4" />Your own Cardtly card is free while you are a reseller.
          </p>
        )}
      </div>

      {onHold && (
        <div className="rounded-xl px-4 py-3 text-sm flex items-start gap-2 bg-amber-500/10 border border-amber-500/30 text-amber-600">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          {r.status === 'ended'
            ? 'Your reseller account has ended, so clients and orders can no longer be changed. Your invoices are still here.'
            : <>Your reseller account is on hold, so clients and orders cannot be changed right now. Your clients&apos; cards are not affected. Contact Cardtly at hello@cardtly.com.</>}
        </div>
      )}

      {typeof data.cardsEverSold === 'number' && <ResellerLevelCard cardsSold={data.cardsEverSold} given={data.levelGiven} />}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Seats in your pool" value={r.seatPool} />
        <Stat label="Given to clients" value={data.sold} />
        <Stat label="Still free" value={data.left} hint={data.left === 0 ? 'Ask Cardtly for more seats.' : undefined} />
        <Stat label={`${data.thisMonth.label} so far`} value={randCents(data.thisMonth.cents)}
          hint={`${data.thisMonth.seats} seat${data.thisMonth.seats === 1 ? '' : 's'}. Invoiced on the 1st.`} />
      </div>

      <div className="flex gap-4 sm:gap-6 border-b border-border overflow-x-auto overflow-y-hidden">
        {([
          ['clients', 'Clients', Building2, data.clients.length || null],
          ['nfc', 'NFC cards', Wifi, data.nfcOrders.length || null],
          ['invoices', 'Cardtly invoices', Receipt, data.invoices.length || null],
          // Their own invoices to their clients (lib/reseller-invoicing).
          ['billing', 'Invoice clients', FileText, null],
          ['listing', 'Listing', Globe, null],
        ] as const).map(([id, label, Icon, count]) => {
          const active = tab === id
          return (
            <button key={id} onClick={() => setTab(id)} aria-current={active ? 'page' : undefined}
              className={`inline-flex items-center gap-2 pb-3 -mb-px border-b-2 text-sm whitespace-nowrap transition-colors ${
                active ? 'border-current text-foreground font-semibold' : 'border-transparent text-muted-foreground hover:text-foreground font-medium'}`}
              style={active ? { borderBottomColor: accent } : undefined}>
              <Icon className="w-4 h-4" />{label}
              {count !== null && (
                <span className="text-[11px] font-semibold tabular-nums px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{count}</span>
              )}
            </button>
          )
        })}
      </div>

      {/* In a preview every button, input and select below is disabled by
          this one fieldset; the tabs above still switch. */}
      <fieldset disabled={!!previewOf} className="min-w-0 border-0 p-0 m-0">
        {tab === 'clients' && <ClientsSection data={data} onHold={onHold} reload={load} />}
        {tab === 'nfc' && <NfcSection data={data} onHold={onHold} reload={load} />}
        {tab === 'invoices' && <InvoicesSection data={data} adminPdf={!!previewOf} />}
        {tab === 'billing' && <ResellerInvoicing onHold={onHold} previewOf={previewOf ? { id: previewOf.id } : undefined} />}
        {tab === 'listing' && (
          <ResellerListingForm own={data.listing} resellerName={r.name} cardsSold={data.cardsEverSold ?? 0} given={data.levelGiven} onHold={onHold || !!previewOf} reload={load} />
        )}
      </fieldset>
    </div>
  )
}

// ── Clients ─────────────────────────────────────────────────────────────────

/** How a client is billed, in a line: "Monthly", or "Yearly, paid to September 2027". */
function termLine(c: Client, month: string): string {
  if (c.term === 'monthly') {
    return c.paidTo && c.paidTo >= month
      ? `Monthly from ${monthLabel(addMonths(c.paidTo, 1))} (yearly paid to ${monthLabel(c.paidTo)})`
      : 'Monthly'
  }
  if (!c.paidTo) return c.state === 'live' ? 'Yearly, first year on your next invoice' : 'Yearly, starts when switched on'
  return `Yearly, paid to ${monthLabel(c.paidTo)}`
}

function ClientsSection({ data, onHold, reload }: { data: Data; onHold: boolean; reload: () => Promise<void> }) {
  const r = data.reseller
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState<{ company: string; owner_email: string; seats: string; term: ResellerTerm }>({ company: '', owner_email: '', seats: '5', term: 'monthly' })
  const [busy, setBusy] = useState<string | null>(null)
  const [seatEdits, setSeatEdits] = useState<Record<string, string>>({})
  const [addingSolo, setAddingSolo] = useState(false)
  const [solo, setSolo] = useState<{ name: string; email: string; term: ResellerTerm }>({ name: '', email: '', term: 'monthly' })

  async function addSolo() {
    setBusy('add-solo')
    const { ok, data: d } = await post({ action: 'add_solo', ...solo })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(`${solo.name}'s Solo card is live. ${(d.notes || []).join(' ')}`)
    setSolo({ name: '', email: '', term: 'monthly' })
    setAddingSolo(false)
    await reload()
  }

  async function setSoloTerm(c: Client, term: ResellerTerm) {
    const end = c.paidTo && c.paidTo >= data.month ? c.paidTo : null
    const question = term === 'yearly'
      ? end
        ? `Sell ${c.name} yearly again?\n\nThey are paid up to ${monthLabel(end)}, and renew for a year at ${randCents(r.soloPriceYearCents)} from ${monthLabel(addMonths(end, 1))}.`
        : `Sell ${c.name} yearly?\n\nYour next Cardtly invoice bills their Solo card at ${randCents(r.soloPriceYearCents)} for ${monthLabel(data.month)} to ${monthLabel(addMonths(data.month, YEAR_MONTHS - 1))}, in place of this month.`
      : end
        ? `Sell ${c.name} monthly?\n\nTheir year is paid, so nothing changes until it ends. From ${monthLabel(addMonths(end, 1))} they are billed ${randCents(r.soloPriceCents)} a month.`
        : `Sell ${c.name} monthly?\n\nFrom ${monthLabel(data.month)} they are billed ${randCents(r.soloPriceCents)} a month.`
    if (!confirm(question)) return
    setBusy(`term-${c.id}`)
    const { ok, data: d } = await post({ action: 'solo_term', solo_id: c.id, term })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(d.note || 'Saved')
    await reload()
  }

  async function setSoloState(c: Client, to: ResellerClientState) {
    const yearEnd = c.paidTo && c.paidTo >= data.month ? c.paidTo : null
    const question = to === 'paused'
      ? `Pause ${c.name}?\n\nTheir card goes offline until you switch it back on. Nothing is deleted, and they keep their seat. ${yearEnd ? `Their year is paid to ${monthLabel(yearEnd)} and is not extended by the pause.` : 'A paused month is not billed.'}`
      : to === 'cancelled'
      ? `Cancel ${c.name}?\n\nTheir card goes offline and the seat goes back to your pool. Nothing is deleted. ${yearEnd ? `Their year was paid to ${monthLabel(yearEnd)}; nothing is refunded, and it is not renewed.` : 'If they were live at any time this month, this month is still billed.'}`
      : yearEnd
      ? `Switch ${c.name} back on? Their card is live again straight away. Their year is paid to ${monthLabel(yearEnd)}, so nothing more is billed until then.`
      : c.term === 'yearly'
      ? `Switch ${c.name} back on? Their card is live again straight away, and a new year starts this month on your next Cardtly invoice.`
      : `Switch ${c.name} back on? Their card is live again straight away, and this month is billed.`
    if (!confirm(question)) return
    setBusy(`state-${c.id}`)
    const { ok, data: d } = await post({ action: 'solo_state', solo_id: c.id, to })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(to === 'paused' ? `${c.name} paused` : to === 'cancelled' ? `${c.name} cancelled` : `${c.name} is live again`)
    await reload()
  }

  async function resendSolo(c: Client) {
    setBusy(`mail-${c.id}`)
    const { ok, data: d } = await post({ action: 'solo_welcome', solo_id: c.id })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'The email did not send'); return }
    toast.success(`Sign-in email sent to ${d.email}`)
  }

  async function add() {
    setBusy('add')
    const { ok, data: d } = await post({ action: 'add_client', ...form, seats: Number(form.seats) })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(`${form.company} is live. ${(d.notes || []).join(' ')}`)
    setForm({ company: '', owner_email: '', seats: '5', term: 'monthly' })
    setAdding(false)
    await reload()
  }

  async function setTerm(c: Client, term: ResellerTerm) {
    const end = c.paidTo && c.paidTo >= data.month ? c.paidTo : null
    const question = term === 'yearly'
      ? end
        ? `Sell ${c.name} yearly again?\n\nThey are paid up to ${monthLabel(end)}, and renew for a year at ${randCents(r.seatPriceYearCents)} a seat from ${monthLabel(addMonths(end, 1))}.`
        : `Sell ${c.name} yearly?\n\nYour next Cardtly invoice bills ${c.seats} seat${c.seats === 1 ? '' : 's'} at ${randCents(r.seatPriceYearCents)} for ${monthLabel(data.month)} to ${monthLabel(addMonths(data.month, YEAR_MONTHS - 1))}, in place of this month. Seats added during the year are billed for the months it has left.`
      : end
        ? `Sell ${c.name} monthly?\n\nTheir year is paid, so nothing changes until it ends. From ${monthLabel(addMonths(end, 1))} they are billed ${randCents(r.seatPriceCents)} a seat a month.`
        : `Sell ${c.name} monthly?\n\nFrom ${monthLabel(data.month)} they are billed ${randCents(r.seatPriceCents)} a seat a month.`
    if (!confirm(question)) return
    setBusy(`term-${c.id}`)
    const { ok, data: d } = await post({ action: 'set_term', org_id: c.id, term })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(d.note || 'Saved')
    await reload()
  }

  async function saveSeats(c: Client) {
    const seats = Number(seatEdits[c.id])
    // Seats added to a year that is already paid are billed straight away, for
    // the months it has left. Say what that comes to before it happens.
    if (c.term === 'yearly' || c.paidTo) {
      const end = c.paidTo && c.paidTo >= data.month ? c.paidTo : null
      if (end && seats > c.seats) {
        const months = monthsInclusive(data.month, end)
        const each = Math.round(r.seatPriceYearCents * months / YEAR_MONTHS)
        const more = seats - c.seats
        if (!confirm(`Add ${more} seat${more === 1 ? '' : 's'} to ${c.name}?\n\nTheir year is paid to ${monthLabel(end)}, so your next Cardtly invoice bills the extra seats for the ${months} month${months === 1 ? '' : 's'} left: ${randCents(each)} each, ${randCents(each * more)} in all. Any seats they had earlier in the year are not billed again.`)) return
      }
    }
    setBusy(`seats-${c.id}`)
    const { ok, data: d } = await post({ action: 'set_seats', org_id: c.id, seats })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(`${c.name}: ${seats} seats`)
    setSeatEdits(e => { const { [c.id]: _gone, ...rest } = e; return rest })
    await reload()
  }

  async function setState(c: Client, to: ResellerClientState) {
    // A paid year is paid: pausing or cancelling inside it refunds nothing, and
    // switching back on inside it costs nothing.
    const yearEnd = c.paidTo && c.paidTo >= data.month ? c.paidTo : null
    const question = to === 'paused'
      ? `Pause ${c.name}?\n\nTheir cards stay up with a notice, and their team loses its Pro features until you switch them back on. They keep their ${c.seats} seats. ${yearEnd ? `Their year is paid to ${monthLabel(yearEnd)} and is not extended by the pause.` : 'A paused month is not billed.'}`
      : to === 'cancelled'
      ? `Cancel ${c.name}?\n\nTheir cards stop working and their ${c.seats} seats go back to your pool. ${yearEnd ? `Their year was paid to ${monthLabel(yearEnd)}; nothing is refunded, and it is not renewed.` : 'If they were live at any time this month, this month is still billed.'}`
      : yearEnd
      ? `Switch ${c.name} back on? Their cards work again straight away. Their year is paid to ${monthLabel(yearEnd)}, so nothing more is billed until then.`
      : c.term === 'yearly'
      ? `Switch ${c.name} back on? Their cards work again straight away, and a new year starts this month on your next Cardtly invoice.`
      : `Switch ${c.name} back on? Their cards work again straight away, and this month is billed.`
    if (!confirm(question)) return
    setBusy(`state-${c.id}`)
    const { ok, data: d } = await post({ action: 'set_state', org_id: c.id, to })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(to === 'paused' ? `${c.name} paused` : to === 'cancelled' ? `${c.name} cancelled` : `${c.name} is live again`)
    await reload()
  }

  async function resend(c: Client) {
    setBusy(`mail-${c.id}`)
    const { ok, data: d } = await post({ action: 'resend_welcome', org_id: c.id })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'The email did not send'); return }
    toast.success(`Setup email sent to ${d.email}`)
  }

  const seatsWanted = Math.max(0, Math.floor(Number(form.seats)) || 0)
  const yearEnd = monthLabel(addMonths(data.month, YEAR_MONTHS - 1))

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-sm text-muted-foreground max-w-xl">
          A company gets its own Cardtly team: their admin builds the cards, and you decide how many seats they have.
          {r.soloReady && ' One person on their own gets a Cardtly Solo card, which takes one seat.'}
        </p>
        {!onHold && !adding && !addingSolo && (
          <div className="flex items-center gap-2 flex-wrap">
            {r.soloReady && (
              <button onClick={() => setAddingSolo(true)} disabled={data.left === 0}
                title={data.left === 0 ? 'Your pool is fully used. Ask Cardtly for more seats.' : undefined}
                className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold border border-border transition hover:bg-muted disabled:opacity-40">
                <User className="w-4 h-4" />Add Solo card
              </button>
            )}
            <button onClick={() => setAdding(true)} disabled={data.left === 0}
              title={data.left === 0 ? 'Your pool is fully used. Ask Cardtly for more seats.' : undefined}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40"
              style={{ background: accent }}>
              <Plus className="w-4 h-4" />Add team client
            </button>
          </div>
        )}
      </div>

      {addingSolo && (
        <div className="bg-card border border-border rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <p className="font-semibold text-sm">New Cardtly Solo card</p>
            <button onClick={() => setAddingSolo(false)} aria-label="Close"><X className="w-4 h-4 text-muted-foreground" /></button>
          </div>
          <p className="text-xs text-muted-foreground">
            One person&apos;s own card: 5 templates, up to 4 links and 2 photos, their QR code, contacts and NFC.
            Never for a team. Takes 1 seat from your pool ({data.left} free).
          </p>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium text-muted-foreground">Their name</span>
              <input className={`${inputClass} mt-1.5`} value={solo.name} placeholder="Thandi Mokoena"
                onChange={e => setSolo(f => ({ ...f, name: e.target.value }))} />
            </label>
            <label className="block">
              <span className="text-xs font-medium text-muted-foreground">Their email</span>
              <input className={`${inputClass} mt-1.5`} type="email" value={solo.email} placeholder="thandi@example.co.za"
                onChange={e => setSolo(f => ({ ...f, email: e.target.value }))} />
            </label>
          </div>
          <div>
            <span className="text-xs font-medium text-muted-foreground">How you sell it</span>
            <div className="grid sm:grid-cols-2 gap-2 mt-1.5" role="radiogroup" aria-label="How you sell it">
              {([
                ['monthly', 'Monthly', `${randCents(r.soloPriceCents)} a month, invoiced on the 1st`],
                ['yearly', 'Yearly', `${randCents(r.soloPriceYearCents)} for 12 months, invoiced upfront`],
              ] as const).map(([t, label, hint]) => {
                const on = solo.term === t
                return (
                  <button key={t} type="button" role="radio" aria-checked={on} onClick={() => setSolo(f => ({ ...f, term: t }))}
                    className={`text-left px-4 py-3 rounded-xl border transition ${on ? 'border-transparent' : 'border-border hover:bg-muted'}`}
                    style={on ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
                    <span className="block text-sm font-semibold">{label}</span>
                    <span className="block text-xs text-muted-foreground mt-0.5">{hint}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Their card is live straight away and they get an email to choose a password. If they already have a Cardtly
            login, their card moves onto Solo and they sign in as usual.
            {solo.term === 'yearly'
              ? ` Adds ${randCents(r.soloPriceYearCents)} to your next Cardtly invoice, for ${monthLabel(data.month)} to ${yearEnd}.`
              : ` Adds ${randCents(r.soloPriceCents)} a month to your Cardtly invoice.`}
          </p>
          <div className="flex justify-end">
            <button onClick={addSolo} disabled={busy === 'add-solo' || !solo.name.trim() || !solo.email.trim()}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40"
              style={{ background: accent }}>
              {busy === 'add-solo' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Create Solo card
            </button>
          </div>
        </div>
      )}

      {adding && (
        <div className="bg-card border border-border rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <p className="font-semibold text-sm">New team client</p>
            <button onClick={() => setAdding(false)} aria-label="Close"><X className="w-4 h-4 text-muted-foreground" /></button>
          </div>
          <div className="grid sm:grid-cols-3 gap-3">
            <label className="block sm:col-span-1">
              <span className="text-xs font-medium text-muted-foreground">Company name</span>
              <input className={`${inputClass} mt-1.5`} value={form.company} placeholder="Acme (Pty) Ltd"
                onChange={e => setForm(f => ({ ...f, company: e.target.value }))} />
            </label>
            <label className="block sm:col-span-1">
              <span className="text-xs font-medium text-muted-foreground">Their admin&apos;s email</span>
              <input className={`${inputClass} mt-1.5`} type="email" value={form.owner_email} placeholder="name@acme.co.za"
                onChange={e => setForm(f => ({ ...f, owner_email: e.target.value }))} />
            </label>
            <label className="block sm:col-span-1">
              <span className="text-xs font-medium text-muted-foreground">Seats ({data.left} free)</span>
              <input className={`${inputClass} mt-1.5`} type="number" min={1} max={data.left} value={form.seats}
                onChange={e => setForm(f => ({ ...f, seats: e.target.value }))} />
            </label>
          </div>
          <div>
            <span className="text-xs font-medium text-muted-foreground">How you sell it</span>
            <div className="grid sm:grid-cols-2 gap-2 mt-1.5" role="radiogroup" aria-label="How you sell it">
              {([
                ['monthly', 'Monthly', `${randCents(r.seatPriceCents)} a seat a month, invoiced on the 1st`],
                ['yearly', 'Yearly', `${randCents(r.seatPriceYearCents)} a seat for 12 months, invoiced upfront`],
              ] as const).map(([t, label, hint]) => {
                const on = form.term === t
                return (
                  <button key={t} type="button" role="radio" aria-checked={on} onClick={() => setForm(f => ({ ...f, term: t }))}
                    className={`text-left px-4 py-3 rounded-xl border transition ${on ? 'border-transparent' : 'border-border hover:bg-muted'}`}
                    style={on ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
                    <span className="block text-sm font-semibold">{label}</span>
                    <span className="block text-xs text-muted-foreground mt-0.5">{hint}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            The team goes live straight away and their admin gets an email to choose a password.
            {seatsWanted > 0 && (form.term === 'yearly'
              ? ` Adds ${randCents(seatsWanted * r.seatPriceYearCents)} to your next Cardtly invoice, for ${monthLabel(data.month)} to ${yearEnd}.`
              : ` Adds ${randCents(seatsWanted * r.seatPriceCents)} a month to your Cardtly invoice.`)}
          </p>
          <div className="flex justify-end">
            <button onClick={add} disabled={busy === 'add' || !form.company.trim() || !form.owner_email.trim() || seatsWanted < 1}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40"
              style={{ background: accent }}>
              {busy === 'add' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Create client
            </button>
          </div>
        </div>
      )}

      {data.clients.length === 0 ? (
        <div className="bg-card border border-border rounded-lg p-8 text-center text-sm text-muted-foreground">
          No clients yet. Add a team or a Solo card, and it is live in a minute.
        </div>
      ) : (
        <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
          {data.clients.map(c => {
            const meta = STATE_META[c.state]
            if (c.kind === 'solo') {
              return (
                <div key={c.id} className="p-4 bg-card flex items-center gap-4 flex-wrap">
                  <div className="flex-1 min-w-[200px]">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-semibold text-sm">{c.name}</p>
                      <Pill label="Solo" tone="#8b5cf6" />
                      <Pill label={c.noLogin ? 'Account deleted' : meta.label} tone={c.noLogin ? '#94a3b8' : meta.tone} />
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {c.noLogin ? 'They deleted their Cardtly account, so nothing is billed. Cancel them to free the seat.'
                        : c.cardsMade ? 'Card made' : 'Card not made yet'}{c.ownerEmail ? ` · ${c.ownerEmail}` : ''}
                    </p>
                    <p className="text-xs mt-0.5">{termLine(c, data.month)}</p>
                  </div>

                  {c.state !== 'cancelled' && (
                    <label className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">Billing</span>
                      <select value={c.term} disabled={onHold || busy === `term-${c.id}`}
                        onChange={e => setSoloTerm(c, e.target.value as ResellerTerm)}
                        className="px-3 py-1.5 rounded-lg border border-border bg-background text-sm">
                        <option value="monthly">Monthly</option>
                        <option value="yearly">Yearly</option>
                      </select>
                    </label>
                  )}

                  {!onHold && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {c.state === 'live' && (
                        <button onClick={() => setSoloState(c, 'paused')} disabled={!!busy}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                          <Pause className="w-3.5 h-3.5" />Pause
                        </button>
                      )}
                      {c.state !== 'live' && !c.noLogin && (
                        <button onClick={() => setSoloState(c, 'live')} disabled={!!busy}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                          <Play className="w-3.5 h-3.5" />Switch on
                        </button>
                      )}
                      {c.state !== 'cancelled' && (
                        <button onClick={() => setSoloState(c, 'cancelled')} disabled={!!busy}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500">
                          <XCircle className="w-3.5 h-3.5" />Cancel
                        </button>
                      )}
                      {!c.noLogin && c.state !== 'cancelled' && (
                        <button onClick={() => resendSolo(c)} disabled={!!busy} title="Send them a link to choose a password"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                          {busy === `mail-${c.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}Sign-in email
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            }
            const edit = seatEdits[c.id]
            const changed = edit !== undefined && Number(edit) !== c.seats
            return (
              <div key={c.id} className="p-4 bg-card flex items-center gap-4 flex-wrap">
                <div className="flex-1 min-w-[200px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-sm">{c.name}</p>
                    <Pill label={c.offBill ? 'Billed by Cardtly' : meta.label} tone={c.offBill ? '#0ea5e9' : meta.tone} />
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {c.cardsMade} of {c.seats} cards made{c.ownerEmail ? ` · admin ${c.ownerEmail}` : ''}
                  </p>
                  {!c.offBill && <p className="text-xs mt-0.5">{termLine(c, data.month)}</p>}
                </div>

                {!c.offBill && c.state !== 'cancelled' && (
                  <label className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">Billing</span>
                    <select value={c.term} disabled={onHold || busy === `term-${c.id}`}
                      onChange={e => setTerm(c, e.target.value as ResellerTerm)}
                      className="px-3 py-1.5 rounded-lg border border-border bg-background text-sm">
                      <option value="monthly">Monthly</option>
                      <option value="yearly">Yearly</option>
                    </select>
                  </label>
                )}

                {!c.offBill && c.state !== 'cancelled' && (
                  <div className="flex items-center gap-2">
                    <label className="text-xs text-muted-foreground" htmlFor={`seats-${c.id}`}>Seats</label>
                    <input id={`seats-${c.id}`} type="number" min={Math.max(1, c.cardsMade)} disabled={onHold}
                      value={edit ?? String(c.seats)}
                      onChange={e => setSeatEdits(s => ({ ...s, [c.id]: e.target.value }))}
                      className="w-20 px-3 py-1.5 rounded-lg border border-border bg-background text-sm tabular-nums" />
                    {changed && (
                      <button onClick={() => saveSeats(c)} disabled={busy === `seats-${c.id}`}
                        className="px-3 py-1.5 rounded-lg text-xs font-bold text-white disabled:opacity-50" style={{ background: accent }}>
                        {busy === `seats-${c.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Save'}
                      </button>
                    )}
                  </div>
                )}

                {!c.offBill && !onHold && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {c.state === 'live' && (
                      <button onClick={() => setState(c, 'paused')} disabled={!!busy}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                        <Pause className="w-3.5 h-3.5" />Pause
                      </button>
                    )}
                    {c.state !== 'live' && (
                      <button onClick={() => setState(c, 'live')} disabled={!!busy}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                        <Play className="w-3.5 h-3.5" />Switch on
                      </button>
                    )}
                    {c.state !== 'cancelled' && (
                      <button onClick={() => setState(c, 'cancelled')} disabled={!!busy}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500">
                        <XCircle className="w-3.5 h-3.5" />Cancel
                      </button>
                    )}
                    <button onClick={() => resend(c)} disabled={!!busy} title="Send their admin the set-your-password email again"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                      {busy === `mail-${c.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}Setup email
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ── NFC cards ───────────────────────────────────────────────────────────────

function NfcSection({ data, onHold, reload }: { data: Data; onHold: boolean; reload: () => Promise<void> }) {
  const r = data.reseller
  const [kind, setKind] = useState<ResellerNfcKind>('blank')
  const [quantity, setQuantity] = useState('10')
  const [orgId, setOrgId] = useState('')
  const [cards, setCards] = useState<Array<{ id: string; name: string; title: string | null; slug: string | null }> | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [notes, setNotes] = useState('')
  const [ship, setShip] = useState({ name: r.name, phone: '', address: '', city: '', province: '', postalCode: '' })
  const [busy, setBusy] = useState(false)

  const prices = { nfcBlankCents: r.nfcBlankCents, nfcPrintedCents: r.nfcPrintedCents, nfcShippingCents: r.nfcShippingCents }
  const qty = kind === 'printed' && picked.size > 0 ? picked.size : Math.max(0, Math.floor(Number(quantity)) || 0)
  const total = useMemo(() => nfcOrderTotalCents(kind, qty, prices), [kind, qty, prices.nfcBlankCents, prices.nfcPrintedCents, prices.nfcShippingCents])
  const liveClients = data.clients.filter(c => c.state !== 'cancelled' && !c.offBill)

  async function pickClient(id: string) {
    setOrgId(id)
    setCards(null)
    setPicked(new Set())
    // A Solo client's card is printed with their own link; nobody to pick.
    if (!id || id.startsWith('solo:')) return
    const { ok, data: d } = await post({ action: 'client_cards', org_id: id })
    if (ok) setCards(d.cards || [])
  }

  async function order() {
    if (!confirm(`Order ${qty} ${kind === 'printed' ? 'printed' : 'blank'} card${qty === 1 ? '' : 's'} for ${randCents(total)}${r.nfcShippingCents ? ' including shipping' : ''}?\n\nCardtly sends the invoice, and the cards are made once it is paid.`)) return
    setBusy(true)
    const { ok, data: d } = await post({
      action: 'nfc_order', kind, quantity: qty, org_id: kind === 'printed' ? orgId : null,
      card_ids: kind === 'printed' ? Array.from(picked) : [], notes, ship_to: ship,
    })
    setBusy(false)
    if (!ok) { toast.error(d?.error || 'The order did not go through'); return }
    toast.success('Order placed. Cardtly will send the invoice; the cards are made once it is paid.')
    setNotes('')
    setPicked(new Set())
    await reload()
  }

  return (
    <div className="space-y-5">
      <div className="grid sm:grid-cols-3 gap-3">
        <Stat label="Blank card" value={randCents(r.nfcBlankCents)} hint="You print and programme them." />
        <Stat label="Printed by Cardtly" value={randCents(r.nfcPrintedCents)} hint="Printed and programmed with each person's card." />
        <Stat label="Shipping" value={r.nfcShippingCents ? randCents(r.nfcShippingCents) : 'Free'} hint="Per order, not per card." />
      </div>

      {!onHold && (
        <div className="bg-card border border-border rounded-lg p-5 space-y-4">
          <p className="font-semibold text-sm">Order cards</p>
          <div className="flex gap-2 flex-wrap">
            {(['blank', 'printed'] as const).map(k => (
              <button key={k} onClick={() => setKind(k)}
                className={`px-4 py-2 rounded-xl border text-sm font-medium transition ${kind === k ? 'border-transparent text-white' : 'border-border hover:bg-muted'}`}
                style={kind === k ? { background: accent } : undefined}>
                {k === 'blank' ? `Blank, ${randCents(r.nfcBlankCents)} each` : `Printed by Cardtly, ${randCents(r.nfcPrintedCents)} each`}
              </button>
            ))}
          </div>

          {kind === 'printed' && (
            <div className="space-y-3">
              <label className="block">
                <span className="text-xs font-medium text-muted-foreground">For which client</span>
                <select className={`${inputClass} mt-1.5`} value={orgId} onChange={e => pickClient(e.target.value)}>
                  <option value="">Choose a client</option>
                  {liveClients.map(c => (
                    <option key={c.id} value={c.kind === 'solo' ? `solo:${c.id}` : c.id}>{c.kind === 'solo' ? `${c.name} (Solo)` : c.name}</option>
                  ))}
                </select>
              </label>
              {orgId.startsWith('solo:') && (
                <p className="text-xs text-muted-foreground">Printed and programmed with their own Solo card&apos;s link. Type how many below.</p>
              )}
              {cards && cards.length > 0 && (
                <div className="rounded-lg border border-border p-3 space-y-2 max-h-64 overflow-y-auto">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-muted-foreground">One card per person picked, each programmed with their own link.</span>
                    <button className="text-xs underline" onClick={() => setPicked(picked.size === cards.length ? new Set() : new Set(cards.map(c => c.id)))}>
                      {picked.size === cards.length ? 'Clear' : 'Pick everyone'}
                    </button>
                  </div>
                  {cards.map(c => (
                    <label key={c.id} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={picked.has(c.id)}
                        onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n })} />
                      <span>{c.name || 'Unnamed card'}{c.title ? <span className="text-muted-foreground">, {c.title}</span> : null}</span>
                    </label>
                  ))}
                </div>
              )}
              {cards && cards.length === 0 && (
                <p className="text-xs text-muted-foreground">This client has made no cards yet. Type a quantity below and say what to print in the notes.</p>
              )}
            </div>
          )}

          {!(kind === 'printed' && picked.size > 0) && (
            <label className="block max-w-[200px]">
              <span className="text-xs font-medium text-muted-foreground">How many cards</span>
              <input className={`${inputClass} mt-1.5`} type="number" min={1} value={quantity} onChange={e => setQuantity(e.target.value)} />
            </label>
          )}

          <label className="block">
            <span className="text-xs font-medium text-muted-foreground">Notes {kind === 'printed' ? '(artwork, colours, anything we should know)' : '(optional)'}</span>
            <textarea className={`${inputClass} mt-1.5`} rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
          </label>

          <div>
            <p className="text-xs font-medium text-muted-foreground mb-1.5">Deliver to</p>
            <div className="grid sm:grid-cols-2 gap-3">
              {([
                ['name', 'Name or company'], ['phone', 'Phone'], ['address', 'Street address'],
                ['city', 'City'], ['province', 'Province'], ['postalCode', 'Postal code'],
              ] as const).map(([k, label]) => (
                <input key={k} className={inputClass} placeholder={label} aria-label={label} value={ship[k]}
                  onChange={e => setShip(s => ({ ...s, [k]: e.target.value }))} />
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
            <p className="text-sm">
              {qty} card{qty === 1 ? '' : 's'}{r.nfcShippingCents ? ' plus shipping' : ''}: <strong>{randCents(total)}</strong>
              <span className="text-xs text-muted-foreground"> {'(VAT added on the invoice if it applies)'}</span>
            </p>
            <button onClick={order}
              disabled={busy || qty < 1 || (kind === 'printed' && !orgId) || !ship.name.trim() || !ship.address.trim() || !ship.city.trim() || !ship.postalCode.trim()}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40"
              style={{ background: accent }}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wifi className="w-4 h-4" />}Place order
            </button>
          </div>
        </div>
      )}

      {data.nfcOrders.length > 0 && (
        <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
          {data.nfcOrders.map(o => (
            <div key={o.id} className="p-4 bg-card flex items-center gap-3 flex-wrap text-sm">
              <div className="flex-1 min-w-[200px]">
                <p className="font-semibold">
                  {o.quantity} {o.kind === 'printed' ? 'printed' : 'blank'} card{o.quantity === 1 ? '' : 's'}{o.client_name ? ` for ${o.client_name}` : ''}
                </p>
                <p className="text-xs text-muted-foreground">
                  {fmtDate(o.created_at)} · {ORDER_STATUS[o.status] || o.status}{o.tracking_number ? ` · tracking ${o.tracking_number}` : ''}
                </p>
              </div>
              <p className="font-semibold tabular-nums">{randCents(o.total_cents)}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Invoices ────────────────────────────────────────────────────────────────

function InvoicesSection({ data, adminPdf = false }: { data: Data; adminPdf?: boolean }) {
  const owing = data.invoices.reduce((n, i) => n + (i.outstanding_cents || 0), 0)
  if (!data.invoices.length) {
    return (
      <div className="bg-card border border-border rounded-lg p-8 text-center text-sm text-muted-foreground">
        No invoices yet. Your first seat invoice arrives on the 1st of next month, by email as well as here.
      </div>
    )
  }
  return (
    <div className="space-y-3">
      {owing > 0 && <p className="text-sm">You owe <strong>{randCents(owing)}</strong> across your open invoices. Pay by EFT with the invoice number as the reference.</p>}
      <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
        {data.invoices.map(i => {
          const meta = INVOICE_STATUS[i.status] || { label: i.status, tone: '#94a3b8' }
          return (
            <div key={i.id} className="p-4 bg-card flex items-center gap-3 flex-wrap text-sm">
              <div className="flex-1 min-w-[180px]">
                <div className="flex items-center gap-2">
                  <p className="font-semibold">{i.number || 'Invoice'}</p>
                  <Pill label={meta.label} tone={meta.tone} />
                </div>
                <p className="text-xs text-muted-foreground">
                  {fmtDate(i.issued_at)}{i.due_at ? ` · due ${fmtDate(i.due_at)}` : ''}
                </p>
              </div>
              <div className="text-right">
                <p className="font-semibold tabular-nums">{randCents(i.total_cents)}</p>
                {i.outstanding_cents > 0 && i.outstanding_cents !== i.total_cents && (
                  <p className="text-xs text-muted-foreground">{randCents(i.outstanding_cents)} still owing</p>
                )}
              </div>
              <a href={adminPdf ? `/api/admin/billing/invoices/pdf?id=${i.id}` : `/api/reseller/invoices/pdf?id=${i.id}`} target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                <Download className="w-3.5 h-3.5" />PDF
              </a>
            </div>
          )
        })}
      </div>
    </div>
  )
}
