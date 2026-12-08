import { documentTotals, effectiveVatRateBp, lineTotalCents, type DocLine } from './billing-docs'
import { RESELLER_LEVELS, levelRank, type LevelKey } from './reseller-levels'

// A reseller's invoices to its own clients: the dates and the money.
//
// Pure, with one pure import, so scripts/check-reseller-invoicing can compile
// this file alone and test every date and every amount.
//
// THE RULES (Andre, 2026-12-08: "Monthly or Yearly and it must be sent to
// their clients on the right dates"):
//   - Monthly: one invoice a month on the reseller's chosen day (1st to 28th),
//     covering that calendar month, in advance.
//   - Yearly: one invoice a year on the anniversary of the first, covering the
//     twelve months from that date, in advance.
//   - The amount is the reseller's own price per card for the term, times the
//     cards the client has on the day (a Solo client is one card). Cardtly's
//     price to the reseller never appears.
//   - VAT is added only when the reseller is VAT registered (it gave a VAT
//     number), the same rule as Cardtly's own invoices (lib/billing-docs).
//   - Dates are South African: a day starts at midnight SAST.

export type InvoiceTerm = 'monthly' | 'yearly'

const SAST_OFFSET_MS = 2 * 60 * 60 * 1000
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const pad = (n: number) => String(n).padStart(2, '0')

function parse(date: string): { y: number; m: number; d: number } | null {
  const hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
  if (!hit) return null
  const y = Number(hit[1]), m = Number(hit[2]), d = Number(hit[3])
  if (m < 1 || m > 12 || d < 1 || d > daysIn(y, m)) return null
  return { y, m, d }
}
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`

export function isDate(date: unknown): date is string {
  return typeof date === 'string' && !!parse(date)
}

/** Today (or the given instant) as a South African date, YYYY-MM-DD. */
export function sastDate(at: Date = new Date()): string {
  const d = new Date(at.getTime() + SAST_OFFSET_MS)
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
}

/** `n` months on, keeping the day where the month has it and otherwise the
 *  month's last day: 31 January plus one month is 28 (or 29) February. */
export function addMonthsKeepDay(date: string, n: number): string {
  const p = parse(date)
  if (!p) return date
  const i = p.y * 12 + (p.m - 1) + Math.trunc(n)
  const y = Math.floor(i / 12), m = (i % 12) + 1
  return iso(y, m, Math.min(p.d, daysIn(y, m)))
}

export function addDays(date: string, n: number): string {
  const p = parse(date)
  if (!p) return date
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d) + Math.trunc(n) * 86400000)
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** "8 December 2026". */
export function longDate(date: string): string {
  const p = parse(date)
  return p ? `${p.d} ${MONTHS[p.m - 1]} ${p.y}` : String(date)
}

/** What an invoice issued on `on` covers. */
export function periodFor(term: InvoiceTerm, on: string): { start: string; end: string; label: string } {
  const p = parse(on)
  if (!p) return { start: on, end: on, label: on }
  if (term === 'monthly') {
    return { start: iso(p.y, p.m, 1), end: iso(p.y, p.m, daysIn(p.y, p.m)), label: `${MONTHS[p.m - 1]} ${p.y}` }
  }
  const end = addDays(addMonthsKeepDay(on, 12), -1)
  return { start: on, end, label: `${longDate(on)} to ${longDate(end)}` }
}

/** The issue date after `on`: the invoice day next month, or a year on. */
export function nextIssueDate(term: InvoiceTerm, on: string, invoiceDay: number): string {
  if (term === 'yearly') return addMonthsKeepDay(on, 12)
  const p = parse(on)
  if (!p) return on
  const day = cleanInvoiceDay(invoiceDay)
  const i = p.y * 12 + p.m // next month, as a month index
  return iso(Math.floor(i / 12), (i % 12) + 1, day)
}

/** The first issue date when billing starts: the next invoice day from today
 *  for a monthly client (today itself when it is the day), today for yearly. */
export function defaultFirstIssue(term: InvoiceTerm, today: string, invoiceDay: number): string {
  if (term === 'yearly') return today
  const p = parse(today)
  if (!p) return today
  const day = cleanInvoiceDay(invoiceDay)
  return p.d <= day ? iso(p.y, p.m, day) : nextIssueDate('monthly', iso(p.y, p.m, 1), day)
}

/**
 * What one client's billing has due by `today`, and where its date moves to.
 *
 * Every issue date from `nextOn` up to today is due (a missed run catches up,
 * at most twelve at a time). A paused client's due periods are skipped, not
 * invoiced, and the date still moves on. A cancelled client, or one that is
 * no longer the reseller's, stops: nothing is due and there is no next date.
 */
export function plan(
  term: InvoiceTerm, nextOn: string | null, invoiceDay: number, today: string,
  state: 'live' | 'paused' | 'cancelled' | 'gone',
): { invoice: Array<{ on: string; start: string; end: string; label: string }>; skip: string[]; next: string | null; stop: boolean } {
  const out = { invoice: [] as Array<{ on: string; start: string; end: string; label: string }>, skip: [] as string[], next: nextOn, stop: false }
  if (!nextOn || !isDate(nextOn)) return out
  if (state === 'cancelled' || state === 'gone') return { ...out, next: null, stop: true }
  let on = nextOn
  for (let i = 0; on <= today && i < 12; i++) {
    const p = periodFor(term, on)
    if (state === 'paused') out.skip.push(p.label)
    else out.invoice.push({ on, ...p })
    on = nextIssueDate(term, on, invoiceDay)
  }
  out.next = on
  return out
}

export function cleanInvoiceDay(raw: unknown): number {
  const n = Math.floor(Number(raw))
  return Number.isFinite(n) && n >= 1 && n <= 28 ? n : 1
}

export function dueDate(issueDate: string, termsDays: number): string {
  const n = Math.floor(Number(termsDays))
  return addDays(issueDate, Number.isFinite(n) && n >= 0 && n <= 90 ? n : 7)
}

const cardWord = (n: number) => `${n} card${n === 1 ? '' : 's'}`

/** The one line of a scheduled invoice. */
export function scheduledLine(
  billing: { description: string; unitPriceCents: number; term: InvoiceTerm },
  cards: number,
  periodLabel: string,
): DocLine {
  const qty = Math.max(1, Math.floor(Number(cards)) || 1)
  const what = (billing.description || '').trim() || 'Digital business cards'
  return {
    description: `${what}: ${cardWord(qty)}, ${billing.term === 'yearly' ? 'yearly' : 'monthly'}, ${periodLabel}`,
    qty,
    unitPriceCents: Math.max(0, Math.round(Number(billing.unitPriceCents) || 0)),
  }
}

/** The money on an invoice: VAT only when the issuer is VAT registered. */
export function invoiceTotals(lines: DocLine[], issuer: { vatNumber?: string | null; vatRateBp?: number | null }) {
  const totals = documentTotals(lines, effectiveVatRateBp(issuer.vatNumber, issuer.vatRateBp ?? 1500))
  return { ...totals, lines: lines.map(l => ({ ...l, lineTotalCents: lineTotalCents(l) })) }
}

// ── The top of the invoice (Andre, 2026-12-08) ──────────────────────────────
// "Make sure it gets the size right. Also give the option to remove the
// typing. Either display both or just one." The reseller chooses what heads
// its invoices and emails: its logo and name, the logo alone (for a logo that
// already carries the name), or the name alone.

export type HeaderStyle = 'both' | 'logo' | 'name'

export function cleanHeaderStyle(raw: unknown): HeaderStyle {
  return raw === 'logo' || raw === 'name' ? raw : 'both'
}

/** What is actually shown. A logo-only header with no logo shows the name,
 *  so an invoice never goes out with nobody's name at the top. */
export function headerParts(style: unknown, hasLogo: boolean): { logo: boolean; name: boolean } {
  const s = cleanHeaderStyle(style)
  if (!hasLogo) return { logo: false, name: true }
  return { logo: s !== 'name', name: s !== 'logo' }
}

/** The logo's size on the PDF, in points: its own shape, never stretched,
 *  fitted inside a box that is larger when the logo stands alone. */
export function logoBox(width: number, height: number, style: unknown): { width: number; height: number } | null {
  const w = Number(width), h = Number(height)
  if (!(w > 0 && h > 0)) return null
  const alone = cleanHeaderStyle(style) === 'logo'
  const maxW = alone ? 210 : 150
  const maxH = alone ? 72 : 52
  const scale = Math.min(maxW / w, maxH / h)
  return { width: Math.round(w * scale * 10) / 10, height: Math.round(h * scale * 10) / 10 }
}

// ── The level badge (Andre, 2026-12-08) ─────────────────────────────────────
// "Can we add that badge to the invoice also, maybe right bottom corner", and
// "Also ask if you would like your badge on the invoice or not".
//
// The one Cardtly mark a reseller's invoice may carry: the badge itself says
// "Cardtly reseller". From Bronze up, like the public listing, and only when
// the reseller answers yes (the default). A reseller charging more than
// Cardtly's own prices may rather not send its clients looking at cardtly.com.

export const INVOICE_BADGE_FROM: LevelKey = 'bronze'

/** The level whose badge goes on an invoice, or null for none. */
export function invoiceBadge(levelKey: unknown, showBadge: unknown): LevelKey | null {
  if (showBadge === false) return null
  const level = RESELLER_LEVELS.find(l => l.key === levelKey)
  if (!level) return null
  return levelRank(level.key) >= levelRank(INVOICE_BADGE_FROM) ? level.key : null
}

// ── Credit notes (Andre, 2026-12-08) ────────────────────────────────────────
// The same rules as Cardtly's own (app/api/admin/billing/credit-notes): the
// amount typed is the gross being taken back, the net is worked back at the
// INVOICE's VAT rate, and no credit can take an invoice below zero.

/** What can still be credited on an invoice, in cents including VAT. Only an
 *  issued (numbered) invoice that is not cancelled can be credited. */
export function creditable(inv: { status: string; number?: string | null; total_cents?: number | null; credited_cents?: number | null }): number {
  if (!inv.number || inv.status === 'cancelled') return 0
  return Math.max(0, (Number(inv.total_cents) || 0) - (Number(inv.credited_cents) || 0))
}

/** What the client still owes on an invoice: nothing once paid, cancelled or
 *  fully credited. */
export function outstandingCents(inv: { status: string; total_cents?: number | null; credited_cents?: number | null }): number {
  if (inv.status === 'paid' || inv.status === 'cancelled' || inv.status === 'credited') return 0
  return Math.max(0, (Number(inv.total_cents) || 0) - (Number(inv.credited_cents) || 0))
}

/** A credit note's money from the gross amount, at the invoice's VAT rate. */
export function creditTotals(grossCents: number, vatRateBp: number, description: string) {
  const rate = Number.isFinite(vatRateBp) && vatRateBp > 0 ? Math.round(vatRateBp) : 0
  const gross = Math.max(0, Math.round(Number(grossCents) || 0))
  const net = rate > 0 ? Math.round(gross / (1 + rate / 10000)) : gross
  const line = { description, qty: 1, unitPriceCents: net }
  const totals = documentTotals([line], rate)
  return { ...totals, lines: [{ ...line, lineTotalCents: lineTotalCents(line) }] }
}

// ── Payment reminders (Andre, 2026-12-08) ───────────────────────────────────
// The ladder Cardtly chases its own invoices with (migration 073): days after
// the due date. The third is the final reminder.
export const REMINDER_LADDER = [3, 14, 30] as const

/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const a = parse(from), b = parse(to)
  if (!a || !b) return 0
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000)
}

/**
 * The reminder an invoice is due today: its stage (1 to 3), or 0 for none.
 * Only a sent, unpaid invoice past its due date is chased. When several rungs
 * have passed since the last reminder (a missed run, or reminders switched on
 * late), one reminder goes, at the latest rung: a client is never sent two in
 * a day.
 */
export function reminderDue(inv: { status: string; due_at?: string | null; reminder_stage?: number | null; total_cents?: number | null; credited_cents?: number | null }, today: string): number {
  if (inv.status !== 'sent' || !inv.due_at || !isDate(inv.due_at)) return 0
  if (inv.total_cents != null && outstandingCents(inv) === 0) return 0
  const late = daysBetween(inv.due_at, today)
  const reached = REMINDER_LADDER.filter(d => late >= d).length
  return reached > (Number(inv.reminder_stage) || 0) ? reached : 0
}

export const isFinalReminder = (stage: number) => stage >= REMINDER_LADDER.length

/** What the reseller sees on its list. */
export type InvoiceDisplay = 'draft' | 'sent' | 'overdue' | 'paid' | 'cancelled' | 'credited'
export function displayStatus(inv: { status: string; due_at?: string | null }, today: string): InvoiceDisplay {
  if (inv.status === 'sent' && inv.due_at && inv.due_at < today) return 'overdue'
  return (['draft', 'sent', 'paid', 'cancelled', 'credited'].includes(inv.status) ? inv.status : 'draft') as InvoiceDisplay
}

// ── Cleaning what the reseller types ────────────────────────────────────────

export const isEmail = (v: unknown) => typeof v === 'string' && /^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]{2,}$/.test(v.trim())

/** Up to five extra addresses, comma separated; null when any is not one. */
export function cleanEmailList(raw: unknown): string[] | null {
  const list = String(raw ?? '').split(/[,;\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
  if (list.length > 5 || list.some(e => !isEmail(e))) return null
  return [...new Set(list)]
}

/** "R89", "89.50", "1 200" to cents; null when it is not an amount. */
export function randToCents(raw: unknown): number | null {
  const s = String(raw ?? '').replace(/[R\s]/gi, '').replace(/,/g, '.')
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null
  return Math.round(Number(s) * 100)
}

export function cleanText(raw: unknown, max: number): string | null {
  const s = String(raw ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim()
  return s ? s.slice(0, max) : null
}

export function cleanAccent(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  return /^#[0-9a-f]{6}$/i.test(s) ? s : null
}
