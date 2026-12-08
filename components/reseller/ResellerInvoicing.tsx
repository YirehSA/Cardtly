'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Loader2, Check, X, Upload, Trash2, FileText, Send, Plus, Pause, Eye, AlertTriangle, Building2, User, BellRing, Undo2,
} from 'lucide-react'
import { randCents } from '@/lib/reseller-pricing'
import { longDate, defaultFirstIssue, randToCents, invoiceTotals, scheduledLine, periodFor, invoiceBadge, type InvoiceTerm } from '@/lib/reseller-invoicing-rules'
import { levelByKey } from '@/lib/reseller-levels'
import { LevelBadge } from '@/components/reseller/ResellerLevelCard'

// The reseller's invoices to its own clients (lib/reseller-invoicing). Its
// company is the issuer: its logo, details and bank account, at the price it
// sold at. Cardtly sends them on the right dates, and appears on them only
// as the reseller's level badge, which the reseller can turn off.

interface Billing {
  id: string; billToName: string; billToEmail: string; ccEmails: string | null; contactPerson: string | null
  address: string | null; vatNumber: string | null; description: string; unitPriceCents: number
  term: InvoiceTerm; invoiceDay: number; nextInvoiceOn: string | null; autoSend: boolean; active: boolean
}
interface Client { id: string; kind: 'team' | 'solo'; name: string; seats: number; state: string; email: string | null; term: InvoiceTerm; billing: Billing | null }
interface Invoice {
  id: string; number: string | null; status: string; display: 'draft' | 'sent' | 'overdue' | 'paid' | 'cancelled' | 'credited'
  clientName: string; totalCents: number; issuedAt: string | null; dueAt: string | null
  periodStart: string | null; periodEnd: string | null; sentAt: string | null; sendError: string | null; scheduled: boolean
  /** Payment reminders (migration 112): how many went, when, and the next. */
  reminderStage: number | null; lastRemindedAt: string | null; nextReminderOn: string | null
  /** Credit notes (migration 113). */
  creditedCents: number; creditableCents: number; outstandingCents: number
  credits: Array<{ id: string; number: string; reason: string; totalCents: number; issuedAt: string; sentAt: string | null; sendError: string | null }>
}
interface Data {
  ready: boolean; today: string; gaps: string | null; preview?: boolean; remindersReady?: boolean; creditsReady?: boolean
  /** The badge switch (migration 114) and the reseller's level now. */
  badgeReady?: boolean; badgeLevel?: string | null
  profile: Record<string, any> | null; clients: Client[]; invoices: Invoice[]
}

const inputClass = 'w-full px-3.5 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring transition'
const accent = 'hsl(var(--accent))'
const STATUS: Record<Invoice['display'], { label: string; tone: string }> = {
  draft: { label: 'Draft', tone: '#94a3b8' },
  sent: { label: 'Sent', tone: '#0ea5e9' },
  overdue: { label: 'Overdue', tone: '#ef4444' },
  paid: { label: 'Paid', tone: '#22c55e' },
  cancelled: { label: 'Cancelled', tone: '#64748b' },
  credited: { label: 'Credited', tone: '#0ea5e9' },
}
const PROFILE_FIELDS: Array<[string, string, string?, boolean?]> = [
  ['legal_name', 'Registered company name', 'Spark Marketing (Pty) Ltd'],
  ['trading_name', 'Trading name (optional)', 'Spark Marketing'],
  ['reg_number', 'Registration number', '2019/123456/07'],
  ['vat_number', 'VAT number (leave blank if not registered)', '4123456789'],
  ['email', 'Email for invoices and replies', 'accounts@yourcompany.co.za'],
  ['phone', 'Phone', '011 123 4567'],
  ['website', 'Website', 'www.yourcompany.co.za'],
  ['address', 'Address', '12 Main Road, Sandton, 2196', true],
  ['bank_name', 'Bank', 'FNB'],
  ['account_name', 'Account name', 'Spark Marketing (Pty) Ltd'],
  ['account_number', 'Account number', '62123456789'],
  ['branch_code', 'Branch code', '250655'],
  ['account_type', 'Account type', 'Cheque'],
]

function Pill({ label, tone }: { label: string; tone: string }) {
  return (
    <span className="inline-flex items-center text-[11px] font-semibold px-2 py-0.5 rounded-md whitespace-nowrap"
      style={{ background: `${tone}1f`, color: tone, border: `1px solid ${tone}55` }}>{label}</span>
  )
}

async function post(body: Record<string, any>) {
  const res = await fetch('/api/reseller/invoicing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && !data?.error, data }
}

export default function ResellerInvoicing({ onHold, previewOf }: { onHold: boolean; previewOf?: { id: string } }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)
  const asParam = previewOf ? `as=${encodeURIComponent(previewOf.id)}` : ''

  async function load() {
    const res = await fetch(`/api/reseller/invoicing${asParam ? `?${asParam}` : ''}`, { cache: 'no-store' })
    const d = await res.json().catch(() => ({}))
    if (!res.ok || d?.error) { setError(d?.error || 'Could not load your invoicing'); return }
    setError(null)
    setData(d)
  }
  useEffect(() => { load() }, [])

  if (error) return <p className="text-sm text-muted-foreground">{error}</p>
  if (!data) return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" />Loading</div>
  if (!data.ready) {
    return (
      <div className="bg-card border border-border rounded-lg p-8 text-center text-sm text-muted-foreground">
        Invoicing your own clients is not switched on yet. Cardtly will let you know when it is.
      </div>
    )
  }
  const pdfHref = (q: string) => `/api/reseller/invoicing/pdf?${q}${asParam ? `&${asParam}` : ''}`

  return (
    <div className="space-y-8">
      <div>
        <p className="text-sm text-muted-foreground max-w-3xl">
          Invoice your clients at your own price. Each invoice comes from your company, with your logo, details and bank
          account, and goes out on the right date by itself, monthly or yearly. Cardtly&apos;s invoice to you is separate and
          never shown to your clients.
        </p>
      </div>
      <ProfileSection data={data} onHold={onHold} reload={load} pdfHref={pdfHref} />
      <ClientsSection data={data} onHold={onHold} reload={load} />
      <InvoicesSection data={data} onHold={onHold} reload={load} pdfHref={pdfHref} />
    </div>
  )
}

// ── 1. Your details ─────────────────────────────────────────────────────────

function ProfileSection({ data, onHold, reload, pdfHref }: { data: Data; onHold: boolean; reload: () => Promise<void>; pdfHref: (q: string) => string }) {
  const p = data.profile || {}
  const [open, setOpen] = useState(!!data.gaps)
  const [remindersOn, setRemindersOn] = useState(p.reminders_on !== false)
  const [showBadge, setShowBadge] = useState(p.show_badge !== false)
  // The badge invoices get, whatever the switch says: null below Bronze.
  const badge = invoiceBadge(data.badgeLevel, true)
  // What heads the invoices and emails: logo and name, logo only, or name only.
  const [headerStyle, setHeaderStyle] = useState<'both' | 'logo' | 'name'>(p.header_style === 'logo' || p.header_style === 'name' ? p.header_style : 'both')
  const [form, setForm] = useState<Record<string, string>>(() => ({
    ...Object.fromEntries(PROFILE_FIELDS.map(([k]) => [k, p[k] ?? ''])),
    payment_terms_days: String(p.payment_terms_days ?? 7),
    invoice_prefix: p.invoice_prefix ?? 'INV',
    next_invoice_number: String(p.next_invoice_number ?? 1001),
    footer_note: p.footer_note ?? '',
    accent: p.accent ?? '#111111',
  }))
  const [busy, setBusy] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  async function save() {
    setBusy('save')
    const { ok, data: d } = await post({ action: 'save_profile', profile: { ...form, reminders_on: remindersOn, header_style: headerStyle, show_badge: showBadge } })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success('Your invoice details are saved')
    await reload()
  }

  async function upload(file: File | null, remove = false) {
    const fd = new FormData()
    if (remove) fd.set('remove', '1')
    else if (file) fd.set('file', file)
    else return
    setBusy('logo')
    const res = await fetch('/api/reseller/invoicing/logo', { method: 'POST', body: fd })
    const d = await res.json().catch(() => ({}))
    setBusy(null)
    if (!res.ok || d?.error) { toast.error(d?.error || 'The logo did not upload'); return }
    toast.success(remove ? 'Logo removed' : 'Logo saved')
    await reload()
  }

  return (
    <section className="bg-card border border-border rounded-lg">
      <button type="button" onClick={() => setOpen(o => !o)} className="w-full flex items-center justify-between gap-3 p-5 text-left">
        <div className="flex items-center gap-3 min-w-0">
          {p.logo_url
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={p.logo_url} alt="" className="w-10 h-10 object-contain rounded-md bg-white p-1 border border-border flex-shrink-0" />
            : <span className="w-10 h-10 rounded-md grid place-items-center bg-muted flex-shrink-0"><Building2 className="w-5 h-5 text-muted-foreground" /></span>}
          <div className="min-w-0">
            <p className="font-semibold text-sm">1. Your invoice details</p>
            <p className={`text-xs mt-0.5 ${data.gaps ? 'text-amber-500' : 'text-muted-foreground'}`}>
              {data.gaps || `${p.trading_name || p.legal_name}. Invoices are numbered ${p.invoice_prefix}-${p.next_invoice_number} onwards.`}
            </p>
          </div>
        </div>
        <span className="text-xs font-semibold text-muted-foreground flex-shrink-0">{open ? 'Close' : 'Edit'}</span>
      </button>

      {open && (
        <div className="px-5 pb-5 space-y-5 border-t border-border pt-5">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="w-24 h-24 rounded-lg border border-border bg-white grid place-items-center overflow-hidden">
              {p.logo_url
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={p.logo_url} alt="Your logo" className="max-w-full max-h-full object-contain p-2" />
                : <span className="text-[11px] text-neutral-400">No logo</span>}
            </div>
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">Your logo on every invoice and email. PNG, JPG or WebP, up to 2 MB. We shrink it for you.</p>
              <div className="flex gap-2 flex-wrap">
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
                  onChange={e => { upload(e.target.files?.[0] || null); e.target.value = '' }} />
                <button type="button" disabled={onHold || busy === 'logo'} onClick={() => fileRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition disabled:opacity-50">
                  {busy === 'logo' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}Upload logo
                </button>
                {p.logo_url && (
                  <button type="button" disabled={onHold || !!busy} onClick={() => upload(null, true)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500 disabled:opacity-50">
                    <Trash2 className="w-3.5 h-3.5" />Remove
                  </button>
                )}
              </div>
            </div>
          </div>

          <div>
            <span className="text-xs font-medium text-muted-foreground">Top of your invoices and emails</span>
            <div className="grid sm:grid-cols-3 gap-2 mt-1.5" role="radiogroup" aria-label="Top of your invoices and emails">
              {([
                ['both', 'Logo and name'],
                ['logo', 'Logo only'],
                ['name', 'Name only'],
              ] as const).map(([v, label]) => {
                const on = headerStyle === v
                const name = form.trading_name || form.legal_name || 'Your company'
                return (
                  <button key={v} type="button" role="radio" aria-checked={on} onClick={() => setHeaderStyle(v)}
                    disabled={v === 'logo' && !p.logo_url} title={v === 'logo' && !p.logo_url ? 'Upload a logo first' : undefined}
                    className={`text-left p-3 rounded-xl border transition disabled:opacity-40 ${on ? 'border-transparent' : 'border-border hover:bg-muted'}`}
                    style={on ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
                    <span className="flex items-center gap-2 h-10 rounded-md bg-white px-2 overflow-hidden">
                      {v !== 'name' && (p.logo_url
                        // eslint-disable-next-line @next/next/no-img-element
                        ? <img src={p.logo_url} alt="" className={`object-contain ${v === 'logo' ? 'h-9 max-w-[140px]' : 'h-7 max-w-[70px]'}`} />
                        : <span className="w-7 h-7 rounded bg-neutral-200" />)}
                      {v !== 'logo' && <span className="text-[13px] font-bold text-neutral-900 truncate">{name}</span>}
                    </span>
                    <span className="block text-xs font-semibold mt-2">{label}</span>
                  </button>
                )
              })}
            </div>
            <p className="text-[11px] text-muted-foreground mt-1.5">Choose Logo only when your logo already shows your name. Your logo keeps its own shape.</p>
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            {PROFILE_FIELDS.map(([k, label, ph, wide]) => (
              <label key={k} className={`block ${wide ? 'sm:col-span-2' : ''}`}>
                <span className="text-xs font-medium text-muted-foreground">{label}</span>
                <input className={`${inputClass} mt-1.5`} value={form[k]} placeholder={ph}
                  onChange={e => setForm(f => ({ ...f, [k]: e.target.value }))} />
              </label>
            ))}
            <label className="block">
              <span className="text-xs font-medium text-muted-foreground">Payment terms (days to pay)</span>
              <input className={`${inputClass} mt-1.5`} type="number" min={0} max={90} value={form.payment_terms_days}
                onChange={e => setForm(f => ({ ...f, payment_terms_days: e.target.value }))} />
            </label>
            <div className="grid grid-cols-[1fr_1.4fr] gap-3">
              <label className="block">
                <span className="text-xs font-medium text-muted-foreground">Number prefix</span>
                <input className={`${inputClass} mt-1.5`} value={form.invoice_prefix} maxLength={8}
                  onChange={e => setForm(f => ({ ...f, invoice_prefix: e.target.value.replace(/[^A-Za-z0-9]/g, '') }))} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-muted-foreground">Next number</span>
                <input className={`${inputClass} mt-1.5`} type="number" min={1} value={form.next_invoice_number}
                  onChange={e => setForm(f => ({ ...f, next_invoice_number: e.target.value }))} />
              </label>
            </div>
            <label className="block">
              <span className="text-xs font-medium text-muted-foreground">Colour of the line under your logo</span>
              <div className="flex items-center gap-2 mt-1.5">
                <input type="color" value={/^#[0-9a-f]{6}$/i.test(form.accent) ? form.accent : '#111111'}
                  onChange={e => setForm(f => ({ ...f, accent: e.target.value }))}
                  className="w-11 h-11 rounded-lg border border-border bg-background p-1" aria-label="Line colour" />
                <input className={inputClass} value={form.accent} onChange={e => setForm(f => ({ ...f, accent: e.target.value }))} />
              </div>
            </label>
            <label className="block sm:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">Terms printed at the bottom (optional)</span>
              <textarea className={`${inputClass} mt-1.5 min-h-[72px]`} value={form.footer_note} maxLength={600}
                placeholder="Payment is due within 7 days. Please use the invoice number as your reference."
                onChange={e => setForm(f => ({ ...f, footer_note: e.target.value }))} />
            </label>
            {data.remindersReady !== false && (
              <label className="flex items-start gap-2.5 sm:col-span-2 rounded-xl border border-border p-3">
                <input type="checkbox" checked={remindersOn} onChange={e => setRemindersOn(e.target.checked)} className="w-4 h-4 mt-0.5" />
                <span className="text-sm">
                  <span className="font-medium inline-flex items-center gap-1.5"><BellRing className="w-3.5 h-3.5" />Send payment reminders</span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    In your name, 3, 14 and 30 days after an invoice is due (the last one marked final), with the invoice attached.
                    Mark invoices paid when the money comes in, so a client who has paid is never reminded.
                  </span>
                </span>
              </label>
            )}
            {data.badgeReady !== false && (
              <div className="flex items-start gap-3 sm:col-span-2 rounded-xl border border-border p-3">
                {badge && <LevelBadge levelKey={badge} size={52} locked={!showBadge} />}
                <div className="flex-1 min-w-0">
                  <p id="badge-question" className="text-sm font-medium">Would you like your reseller badge on your invoices?</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {badge
                      ? `Your ${levelByKey(badge).name} badge goes in the bottom-right corner of the invoices and credit notes you issue from now on. It says Cardtly reseller, so choose No if you would rather your clients did not see the Cardtly name.`
                      : 'It goes in the bottom-right corner of your invoices and credit notes once you reach Bronze.'}
                  </p>
                  <div className="flex flex-wrap gap-2 mt-2.5" role="radiogroup" aria-labelledby="badge-question">
                    {([
                      [true, 'Yes, show my badge'],
                      [false, 'No, leave it off'],
                    ] as const).map(([v, label]) => {
                      const on = showBadge === v
                      return (
                        <button key={label} type="button" role="radio" aria-checked={on} onClick={() => setShowBadge(v)}
                          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition ${on ? 'border-transparent' : 'border-border hover:bg-muted'}`}
                          style={on ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
                          {on && <Check className="w-3.5 h-3.5" />}{label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <a href={pdfHref('preview=1')} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
              <Eye className="w-3.5 h-3.5" />Preview an invoice
            </a>
            <button type="button" onClick={save} disabled={onHold || busy === 'save'}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40"
              style={{ background: accent }}>
              {busy === 'save' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Save details
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

// ── 2. Clients ──────────────────────────────────────────────────────────────

function billingLine(b: Billing): string {
  if (!b.active || !b.nextInvoiceOn) return 'Invoicing stopped'
  const each = `${randCents(b.unitPriceCents)} a card ${b.term === 'yearly' ? 'a year' : 'a month'}`
  const when = b.term === 'yearly' ? 'yearly' : `on the ${b.invoiceDay}${b.invoiceDay === 1 ? 'st' : b.invoiceDay === 2 ? 'nd' : b.invoiceDay === 3 ? 'rd' : b.invoiceDay >= 21 && b.invoiceDay % 10 === 1 ? 'st' : b.invoiceDay >= 21 && b.invoiceDay % 10 === 2 ? 'nd' : b.invoiceDay >= 21 && b.invoiceDay % 10 === 3 ? 'rd' : 'th'}`
  return `${each}, ${when}. Next invoice ${longDate(b.nextInvoiceOn)}, ${b.autoSend ? 'sent automatically' : 'drafted for you to send'}.`
}

function ClientsSection({ data, onHold, reload }: { data: Data; onHold: boolean; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState<string | null>(null)
  const [oneOff, setOneOff] = useState<string | null>(null)
  const live = data.clients.filter(c => c.state !== 'cancelled' || c.billing?.active)

  async function stop(c: Client) {
    if (!c.billing || !confirm(`Stop invoicing ${c.billing.billToName}?\n\nNo more invoices go out on their dates. Invoices already sent are not touched, and you can start again any time.`)) return
    const { ok, data: d } = await post({ action: 'stop_billing', billing_id: c.billing.id })
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(`Invoicing for ${c.billing.billToName} stopped`)
    await reload()
  }

  return (
    <section className="space-y-3">
      <div>
        <p className="font-semibold text-sm">2. Your clients</p>
        <p className="text-xs text-muted-foreground mt-0.5">Set the price you sold at and when they are invoiced. Each client is billed for the cards they have on the day.</p>
      </div>
      {live.length === 0 ? (
        <div className="bg-card border border-border rounded-lg p-6 text-center text-sm text-muted-foreground">No clients yet. Add one on the Clients tab first.</div>
      ) : (
        <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
          {live.map(c => (
            <div key={`${c.kind}-${c.id}`} className="bg-card">
              <div className="p-4 flex items-center gap-3 flex-wrap">
                <span className="w-8 h-8 rounded-lg grid place-items-center bg-muted flex-shrink-0">
                  {c.kind === 'solo' ? <User className="w-4 h-4 text-muted-foreground" /> : <Building2 className="w-4 h-4 text-muted-foreground" />}
                </span>
                <div className="flex-1 min-w-[200px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-sm">{c.name}</p>
                    {c.kind === 'solo' && <Pill label="Solo" tone="#8b5cf6" />}
                    {c.state !== 'live' && <Pill label={c.state === 'paused' ? 'Paused' : 'Cancelled'} tone="#f59e0b" />}
                    <span className="text-xs text-muted-foreground">{c.seats} card{c.seats === 1 ? '' : 's'}</span>
                  </div>
                  <p className="text-xs mt-0.5 text-muted-foreground">
                    {c.billing ? billingLine(c.billing) : 'Not invoiced through Cardtly yet.'}
                  </p>
                </div>
                {!onHold && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button type="button" disabled={!!data.gaps} title={data.gaps || undefined}
                      onClick={() => { setOneOff(null); setEditing(editing === c.id ? null : c.id) }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition disabled:opacity-40">
                      <FileText className="w-3.5 h-3.5" />{c.billing ? 'Edit invoicing' : 'Set up invoicing'}
                    </button>
                    {c.billing && (
                      <button type="button" disabled={!!data.gaps}
                        onClick={() => { setEditing(null); setOneOff(oneOff === c.id ? null : c.id) }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition disabled:opacity-40">
                        <Plus className="w-3.5 h-3.5" />One-off invoice
                      </button>
                    )}
                    {c.billing?.active && (
                      <button type="button" onClick={() => stop(c)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500">
                        <Pause className="w-3.5 h-3.5" />Stop
                      </button>
                    )}
                  </div>
                )}
              </div>
              {editing === c.id && <BillingForm client={c} today={data.today} vatRegistered={!!data.profile?.vat_number} onDone={async () => { setEditing(null); await reload() }} />}
              {oneOff === c.id && c.billing && <OneOffForm billing={c.billing} vatRegistered={!!data.profile?.vat_number} onDone={async () => { setOneOff(null); await reload() }} />}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function BillingForm({ client, today, vatRegistered, onDone }: { client: Client; today: string; vatRegistered: boolean; onDone: () => Promise<void> }) {
  const b = client.billing
  const [f, setF] = useState({
    bill_to_name: b?.billToName ?? client.name,
    bill_to_email: b?.billToEmail ?? client.email ?? '',
    cc_emails: b?.ccEmails ?? '',
    contact_person: b?.contactPerson ?? '',
    address: b?.address ?? '',
    vat_number: b?.vatNumber ?? '',
    description: b?.description ?? 'Digital business cards',
    unit_price: b ? (b.unitPriceCents / 100).toFixed(2) : '',
    term: (b?.term ?? client.term ?? 'monthly') as InvoiceTerm,
    invoice_day: String(b?.invoiceDay ?? 1),
    first_invoice_on: '',
    auto_send: b?.autoSend ?? true,
  })
  const [busy, setBusy] = useState(false)
  const first = f.first_invoice_on || (b?.active && b.nextInvoiceOn) || defaultFirstIssue(f.term, today, Number(f.invoice_day))

  const sample = useMemo(() => {
    const cents = randToCents(f.unit_price)
    if (cents === null) return null
    const line = scheduledLine({ description: f.description, unitPriceCents: cents, term: f.term }, client.seats, periodFor(f.term, first).label)
    return invoiceTotals([line], { vatNumber: vatRegistered ? 'yes' : null, vatRateBp: 1500 })
  }, [f.unit_price, f.description, f.term, first, client.seats, vatRegistered])

  async function save() {
    setBusy(true)
    const { ok, data: d } = await post({
      action: 'save_billing',
      billing: { ...f, first_invoice_on: first, client_kind: client.kind, client_id: client.id },
    })
    setBusy(false)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(d.note || 'Saved', { duration: 8000 })
    await onDone()
  }

  const field = (k: keyof typeof f, label: string, ph?: string, type = 'text') => (
    <label className="block">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <input className={`${inputClass} mt-1.5`} type={type} value={String(f[k])} placeholder={ph}
        onChange={e => setF(s => ({ ...s, [k]: e.target.value }))} />
    </label>
  )

  return (
    <div className="px-4 pb-5 pt-1 space-y-4 border-t border-border bg-muted/20">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground pt-3">Who the invoice goes to</p>
      <div className="grid sm:grid-cols-2 gap-3">
        {field('bill_to_name', 'Bill to (company or person)')}
        {field('bill_to_email', 'Send invoices to', 'accounts@client.co.za', 'email')}
        {field('cc_emails', 'Copy to (optional, commas between)', 'finance@client.co.za')}
        {field('contact_person', 'For the attention of (optional)')}
        {field('address', 'Their address (optional)')}
        {field('vat_number', 'Their VAT number (optional)')}
      </div>
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">What and how much</p>
      <div className="grid sm:grid-cols-2 gap-3">
        {field('description', 'Description on the invoice')}
        {field('unit_price', `Your price per card, ${f.term === 'yearly' ? 'per year' : 'per month'} (R)`, '89.00')}
        <div>
          <span className="text-xs font-medium text-muted-foreground">How often</span>
          <div className="grid grid-cols-2 gap-2 mt-1.5" role="radiogroup" aria-label="How often">
            {(['monthly', 'yearly'] as const).map(t => (
              <button key={t} type="button" role="radio" aria-checked={f.term === t} onClick={() => setF(s => ({ ...s, term: t, first_invoice_on: '' }))}
                className={`px-3 py-2.5 rounded-xl border text-sm font-semibold transition ${f.term === t ? 'border-transparent' : 'border-border hover:bg-muted'}`}
                style={f.term === t ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
                {t === 'monthly' ? 'Monthly' : 'Yearly'}
              </button>
            ))}
          </div>
        </div>
        {f.term === 'monthly' ? (
          <label className="block">
            <span className="text-xs font-medium text-muted-foreground">Invoice on this day of each month</span>
            <select className={`${inputClass} mt-1.5`} value={f.invoice_day} onChange={e => setF(s => ({ ...s, invoice_day: e.target.value, first_invoice_on: '' }))}>
              {Array.from({ length: 28 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        ) : <div />}
        <label className="block">
          <span className="text-xs font-medium text-muted-foreground">{b?.active ? 'Next invoice on' : 'First invoice on'}</span>
          <input className={`${inputClass} mt-1.5`} type="date" min={today} value={first}
            onChange={e => setF(s => ({ ...s, first_invoice_on: e.target.value }))} />
        </label>
        <label className="flex items-center gap-2.5 sm:col-span-2 text-sm">
          <input type="checkbox" checked={f.auto_send} onChange={e => setF(s => ({ ...s, auto_send: e.target.checked }))} className="w-4 h-4" />
          Send each invoice automatically on its date
          <span className="text-xs text-muted-foreground">(untick to have it drafted for you to check and send)</span>
        </label>
      </div>
      {sample && (
        <p className="text-xs rounded-lg px-3 py-2 bg-card border border-border">
          {first === today ? 'Today' : longDate(first)}: {client.seats} card{client.seats === 1 ? '' : 's'} x {randCents(sample.lines[0].unitPriceCents)} = {randCents(sample.subtotalCents)}
          {sample.vatCents ? ` + VAT ${randCents(sample.vatCents)} = ${randCents(sample.totalCents)}` : ''}.
          {first === today ? (f.auto_send ? ' It is sent as soon as you save.' : ' It is drafted as soon as you save.') : ''}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => onDone()} className="px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition"><X className="w-3.5 h-3.5 inline mr-1" />Close</button>
        <button type="button" onClick={save} disabled={busy}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40" style={{ background: accent }}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Save invoicing
        </button>
      </div>
    </div>
  )
}

function OneOffForm({ billing, vatRegistered, onDone }: { billing: Billing; vatRegistered: boolean; onDone: () => Promise<void> }) {
  const [lines, setLines] = useState([{ description: '', qty: '1', unit_price: '' }])
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  const totals = useMemo(() => {
    const ok = lines.map(l => ({ description: l.description || 'Item', qty: Math.max(1, Math.floor(Number(l.qty)) || 1), unitPriceCents: randToCents(l.unit_price) ?? 0 }))
    return invoiceTotals(ok, { vatNumber: vatRegistered ? 'yes' : null, vatRateBp: 1500 })
  }, [lines, vatRegistered])

  async function save(send: boolean) {
    setBusy(send ? 'send' : 'draft')
    const { ok, data: d } = await post({ action: 'one_off', invoice: { billing_id: billing.id, lines, notes, send } })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not save'); return }
    toast.success(d.note || 'Saved', { duration: 8000 })
    await onDone()
  }

  return (
    <div className="px-4 pb-5 pt-3 space-y-3 border-t border-border bg-muted/20">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">One-off invoice to {billing.billToName}</p>
      {lines.map((l, i) => (
        <div key={i} className="grid grid-cols-[1fr_70px_110px_auto] gap-2 items-end">
          <label className="block">
            {i === 0 && <span className="text-xs font-medium text-muted-foreground">Description</span>}
            <input className={`${inputClass} ${i === 0 ? 'mt-1.5' : ''}`} value={l.description} placeholder="NFC cards, printed"
              onChange={e => setLines(ls => ls.map((x, j) => j === i ? { ...x, description: e.target.value } : x))} />
          </label>
          <label className="block">
            {i === 0 && <span className="text-xs font-medium text-muted-foreground">Qty</span>}
            <input className={`${inputClass} ${i === 0 ? 'mt-1.5' : ''}`} type="number" min={1} value={l.qty}
              onChange={e => setLines(ls => ls.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} />
          </label>
          <label className="block">
            {i === 0 && <span className="text-xs font-medium text-muted-foreground">Price each (R)</span>}
            <input className={`${inputClass} ${i === 0 ? 'mt-1.5' : ''}`} value={l.unit_price} placeholder="250.00"
              onChange={e => setLines(ls => ls.map((x, j) => j === i ? { ...x, unit_price: e.target.value } : x))} />
          </label>
          <button type="button" aria-label="Remove line" disabled={lines.length === 1}
            onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}
            className="h-[42px] px-2 rounded-lg border border-border text-muted-foreground hover:bg-muted disabled:opacity-30"><X className="w-4 h-4" /></button>
        </div>
      ))}
      <button type="button" disabled={lines.length >= 20} onClick={() => setLines(ls => [...ls, { description: '', qty: '1', unit_price: '' }])}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"><Plus className="w-3.5 h-3.5" />Add a line</button>
      <label className="block">
        <span className="text-xs font-medium text-muted-foreground">Note on the invoice (optional)</span>
        <input className={`${inputClass} mt-1.5`} value={notes} onChange={e => setNotes(e.target.value)} />
      </label>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-sm font-semibold">
          {randCents(totals.subtotalCents)}{totals.vatCents ? ` + VAT ${randCents(totals.vatCents)} = ${randCents(totals.totalCents)}` : ''}
        </p>
        <div className="flex gap-2">
          <button type="button" onClick={() => save(false)} disabled={!!busy}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition disabled:opacity-40">
            {busy === 'draft' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}Save as draft
          </button>
          <button type="button" onClick={() => save(true)} disabled={!!busy}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40" style={{ background: accent }}>
            {busy === 'send' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}Send now
          </button>
        </div>
      </div>
    </div>
  )
}

/** A credit note on one invoice: all of what is left, or part of it. */
function CreditForm({ invoice, onDone }: { invoice: Invoice; onDone: () => Promise<void> }) {
  const [full, setFull] = useState(true)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [send, setSend] = useState(true)
  const [busy, setBusy] = useState(false)
  const left = invoice.creditableCents
  const cents = full ? left : randToCents(amount)

  async function issue() {
    const what = full ? `the full ${randCents(left)}` : randCents(cents || 0)
    if (!confirm(`Issue a credit note for ${what} on ${invoice.number}?${send ? `\n\nIt is emailed to ${invoice.clientName}.` : ''}\n\nA credit note has its own number and cannot be deleted.`)) return
    setBusy(true)
    const { ok, data: d } = await post({ action: 'credit', credit: { invoice_id: invoice.id, full, amount, reason, send } })
    setBusy(false)
    if (!ok) { toast.error(d?.error || 'That did not work'); return }
    toast.success(d.note || 'Credit note issued', { duration: 8000 })
    await onDone()
  }

  return (
    <div className="px-4 pb-4 pt-3 space-y-3 border-t border-border bg-muted/20">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Credit note on {invoice.number}</p>
      <div className="grid grid-cols-2 gap-2 max-w-md" role="radiogroup" aria-label="How much to credit">
        {([true, false] as const).map(v => (
          <button key={String(v)} type="button" role="radio" aria-checked={full === v} onClick={() => setFull(v)}
            className={`px-3 py-2.5 rounded-xl border text-sm font-semibold transition ${full === v ? 'border-transparent' : 'border-border hover:bg-muted'}`}
            style={full === v ? { background: 'hsl(var(--accent) / 0.12)', boxShadow: `inset 0 0 0 1.5px ${accent}` } : undefined}>
            {v ? `All of it (${randCents(left)})` : 'Part of it'}
          </button>
        ))}
      </div>
      <div className="grid sm:grid-cols-[180px_1fr] gap-3">
        {!full && (
          <label className="block">
            <span className="text-xs font-medium text-muted-foreground">Amount to credit (R)</span>
            <input className={`${inputClass} mt-1.5`} value={amount} placeholder="150.00" onChange={e => setAmount(e.target.value)} />
          </label>
        )}
        <label className={`block ${full ? 'sm:col-span-2' : ''}`}>
          <span className="text-xs font-medium text-muted-foreground">Reason, printed on the credit note</span>
          <input className={`${inputClass} mt-1.5`} value={reason} maxLength={300} placeholder="Two cards cancelled in December" onChange={e => setReason(e.target.value)} />
        </label>
      </div>
      {!full && <p className="text-xs text-muted-foreground">Including VAT if the invoice had VAT. At most {randCents(left)}.</p>}
      <label className="flex items-center gap-2.5 text-sm">
        <input type="checkbox" checked={send} onChange={e => setSend(e.target.checked)} className="w-4 h-4" />
        Email it to {invoice.clientName} now
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => onDone()} className="px-3 py-2 rounded-lg border border-border text-xs font-medium hover:bg-muted transition"><X className="w-3.5 h-3.5 inline mr-1" />Close</button>
        <button type="button" onClick={issue} disabled={busy || !reason.trim() || !cents || cents > left}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold text-white transition hover:opacity-90 disabled:opacity-40" style={{ background: accent }}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Undo2 className="w-4 h-4" />}Issue credit note
        </button>
      </div>
    </div>
  )
}

// ── 3. Invoices ─────────────────────────────────────────────────────────────

function InvoicesSection({ data, onHold, reload, pdfHref }: { data: Data; onHold: boolean; reload: () => Promise<void>; pdfHref: (q: string) => string }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | 'unpaid' | 'draft'>('all')
  const list = data.invoices.filter(i => filter === 'all' ? true : filter === 'draft' ? i.display === 'draft' : (i.display === 'sent' || i.display === 'overdue'))
  const owed = data.invoices.filter(i => i.display === 'sent' || i.display === 'overdue').reduce((n, i) => n + (i.outstandingCents ?? i.totalCents), 0)
  const [crediting, setCrediting] = useState<string | null>(null)

  async function act(i: Invoice, body: Record<string, any>, done: string, question?: string) {
    if (question && !confirm(question)) return
    setBusy(`${i.id}-${body.action}-${body.to || ''}`)
    const { ok, data: d } = await post({ ...body, invoice_id: i.id })
    setBusy(null)
    if (!ok) { toast.error(d?.error || 'That did not work'); return }
    toast.success(body.action === 'send' ? `Invoice ${d.number} sent to ${d.to}` : body.action === 'remind' ? `Reminder ${d.stage} of 3 sent to ${d.to}` : done)
    await reload()
  }

  return (
    <section className="space-y-3">
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <p className="font-semibold text-sm">3. Your invoices</p>
          <p className="text-xs text-muted-foreground mt-0.5">{owed ? `${randCents(owed)} still to be paid to you.` : 'Mark invoices paid when the money arrives.'}</p>
        </div>
        <div className="flex gap-1 bg-muted p-1 rounded-lg">
          {(['all', 'unpaid', 'draft'] as const).map(k => (
            <button key={k} type="button" onClick={() => setFilter(k)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${filter === k ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground'}`}>
              {k === 'all' ? 'All' : k === 'unpaid' ? 'Unpaid' : 'Drafts'}
            </button>
          ))}
        </div>
      </div>
      {list.length === 0 ? (
        <div className="bg-card border border-border rounded-lg p-6 text-center text-sm text-muted-foreground">No invoices here yet.</div>
      ) : (
        <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
          {list.map(i => {
            const st = STATUS[i.display]
            return (
              <div key={i.id} className="bg-card">
              <div className="p-4 flex items-center gap-3 flex-wrap">
                <div className="flex-1 min-w-[200px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-sm tabular-nums">{i.number || 'Draft'}</p>
                    <Pill label={st.label} tone={st.tone} />
                    <span className="text-sm">{i.clientName}</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {i.periodStart ? `${longDate(i.periodStart)} to ${longDate(i.periodEnd || i.periodStart)}` : 'One-off'}
                    {i.issuedAt ? ` · issued ${longDate(i.issuedAt.slice(0, 10))}` : ''}
                    {i.dueAt && (i.display === 'sent' || i.display === 'overdue') ? ` · due ${longDate(i.dueAt)}` : ''}
                  </p>
                  {(i.lastRemindedAt || (i.nextReminderOn && i.display === 'overdue')) && (
                    <p className="text-xs text-muted-foreground mt-0.5 inline-flex items-center gap-1">
                      <BellRing className="w-3 h-3" />
                      {i.lastRemindedAt ? `Reminder ${i.reminderStage} of 3 sent ${longDate(i.lastRemindedAt.slice(0, 10))}` : 'No reminder yet'}
                      {i.nextReminderOn && data.profile?.reminders_on !== false ? ` · next ${longDate(i.nextReminderOn)}` : ''}
                    </p>
                  )}
                  {i.sendError && (
                    <p className="text-xs text-amber-500 mt-0.5 inline-flex items-center gap-1"><AlertTriangle className="w-3 h-3" />Not sent: {i.sendError}</p>
                  )}
                </div>
                <div className="text-right">
                  <p className="font-semibold text-sm tabular-nums">{randCents(i.totalCents)}</p>
                  {i.creditedCents > 0 && (
                    <p className="text-[11px] text-sky-500 tabular-nums">{randCents(i.creditedCents)} credited{i.outstandingCents > 0 ? ` · ${randCents(i.outstandingCents)} to pay` : ''}</p>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <a href={pdfHref(`id=${encodeURIComponent(i.id)}`)} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                    <FileText className="w-3.5 h-3.5" />PDF
                  </a>
                  {!onHold && i.display !== 'cancelled' && (
                    <>
                      {(i.display === 'draft' || i.sendError) && (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'send' }, 'Sent')}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold text-white disabled:opacity-50" style={{ background: accent }}>
                          {busy === `${i.id}-send-` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}Send
                        </button>
                      )}
                      {(i.display === 'sent' || i.display === 'overdue') && !i.sendError && (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'send' }, 'Sent again', `Send invoice ${i.number} to ${i.clientName} again?`)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">
                          <Send className="w-3.5 h-3.5" />Send again
                        </button>
                      )}
                      {i.display === 'overdue' && i.reminderStage !== null && i.reminderStage < 3 && (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'remind' }, 'Reminder sent',
                          `Send ${i.clientName} a payment reminder for ${i.number} now?${i.reminderStage === 2 ? '\n\nThis is the final reminder.' : ''}`)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-amber-600">
                          {busy === `${i.id}-remind-` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BellRing className="w-3.5 h-3.5" />}Remind
                        </button>
                      )}
                      {(i.display === 'sent' || i.display === 'overdue') && (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'set_status', to: 'paid' }, `Invoice ${i.number} marked paid`)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-emerald-500">
                          <Check className="w-3.5 h-3.5" />Paid
                        </button>
                      )}
                      {data.creditsReady && i.number && i.creditableCents > 0 && (
                        <button type="button" disabled={!!busy} onClick={() => setCrediting(crediting === i.id ? null : i.id)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-sky-600">
                          <Undo2 className="w-3.5 h-3.5" />Credit
                        </button>
                      )}
                      {i.display === 'paid' && (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'set_status', to: 'unpaid' }, `Invoice ${i.number} marked unpaid`)}
                          className="px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition">Mark unpaid</button>
                      )}
                      {i.display !== 'paid' && i.display !== 'credited' && i.creditedCents === 0 && (i.number ? (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'set_status', to: 'cancelled' }, `Invoice ${i.number} cancelled`,
                          `Cancel invoice ${i.number}?\n\nIt stays on record as cancelled, so your numbering has no gaps. Nothing is sent to the client: tell them yourself.`)}
                          className="px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500">Cancel</button>
                      ) : (
                        <button type="button" disabled={!!busy} onClick={() => act(i, { action: 'set_status', to: 'deleted' }, 'Draft deleted', 'Delete this draft? It was never sent.')}
                          className="px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition text-red-500">Delete</button>
                      ))}
                    </>
                  )}
                </div>
              </div>
              {i.credits?.length > 0 && (
                <div className="px-4 pb-3 space-y-1.5">
                  {i.credits.map(c => (
                    <div key={c.id} className="flex items-center gap-2 flex-wrap text-xs rounded-lg bg-muted/40 px-3 py-2">
                      <Undo2 className="w-3.5 h-3.5 text-sky-500" />
                      <span className="font-semibold tabular-nums">{c.number}</span>
                      <span className="tabular-nums">{randCents(c.totalCents)}</span>
                      <span className="text-muted-foreground flex-1 min-w-[120px] truncate">{c.reason}</span>
                      <span className="text-muted-foreground">{c.sentAt ? `sent ${longDate(c.sentAt.slice(0, 10))}` : c.sendError ? 'not sent' : 'not sent yet'}</span>
                      <a href={pdfHref(`credit=${encodeURIComponent(c.id)}`)} target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">PDF</a>
                      {!onHold && (
                        <button type="button" disabled={!!busy} className="underline hover:text-foreground disabled:opacity-50"
                          onClick={async () => {
                            if (c.sentAt && !confirm(`Send credit note ${c.number} to ${i.clientName} again?`)) return
                            setBusy(`credit-${c.id}`)
                            const { ok, data: d } = await post({ action: 'send_credit', credit_id: c.id })
                            setBusy(null)
                            if (!ok) { toast.error(d?.error || 'The email did not send'); return }
                            toast.success(`Credit note ${c.number} sent to ${d.to}`)
                            await reload()
                          }}>
                          {busy === `credit-${c.id}` ? 'Sending' : c.sentAt ? 'Send again' : 'Send'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {crediting === i.id && <CreditForm invoice={i} onDone={async () => { setCrediting(null); await reload() }} />}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
