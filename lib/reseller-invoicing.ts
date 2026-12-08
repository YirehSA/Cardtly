import { Resend } from 'resend'
import { renderDocumentPdf, pdfFilename, type DocView } from '@/lib/pdf/render'
import { formatMoney, documentTitle } from '@/lib/billing-docs'
import { writable, listResellerClients, type Reseller } from '@/lib/reseller'
import { clientState } from '@/lib/reseller-pricing'
import {
  sastDate, periodFor, defaultFirstIssue, dueDate, scheduledLine, invoiceTotals, longDate, plan,
  cleanInvoiceDay, cleanEmailList, randToCents, cleanText, cleanAccent, isEmail, isDate, addDays, displayStatus,
  reminderDue, isFinalReminder, daysBetween, REMINDER_LADDER, creditable, outstandingCents, creditTotals,
  cleanHeaderStyle, headerParts, logoBox, invoiceBadge,
  type InvoiceTerm,
} from '@/lib/reseller-invoicing-rules'
import { effectiveLevel, RESELLER_LEVELS, type LevelKey } from '@/lib/reseller-levels'
import { cardsEverSold } from '@/lib/reseller-levels-server'
import { badgePngPath } from '@/lib/reseller-badge'

// A reseller invoices its own clients (Andre, 2026-12-08). The reseller's
// company is the issuer: its name, logo, VAT number and bank account, at the
// price it sold at. Cardtly only runs the machinery.
//
// NOTHING HERE IS CARDTLY'S BOOKS. Cardtly invoices the reseller through
// lib/reseller-billing; these invoices live in their own tables (migration
// 111) and are never read by a Cardtly report, statement or VAT figure.
//
// HOW IT LOOKS TO THE CLIENT. The PDF is white-label (lib/pdf/invoice-document
// whiteLabel): no Cardtly tagline, rule, QR or logo. The email's From shows the
// reseller's company name, replies go to the reseller, and a copy goes to the
// reseller. The sending address itself has to be on Cardtly's verified domain
// (invoices@cardtly.com): mail from the reseller's own domain would need that
// domain verified with our email provider first.
//
// THE DATES. Every client's billing row carries the next date an invoice is
// due. The daily run (app/api/cron/trial-reminders, 09:00 SAST) issues what is
// due, then moves the date on a month or a year (lib/reseller-invoicing-rules).
// A period is invoiced once: (billing_id, period_start) is unique.

export const INVOICE_SENDER = 'invoices@cardtly.com'
const LOGO_BUCKET = 'company-logos'
// Up to 2 MB may be uploaded (Andre, 2026-12-08); what is stored is shrunk
// to at most 800px a side and recompressed, so it is usually well under 200 KB.
export const MAX_LOGO_UPLOAD_BYTES = 2 * 1024 * 1024
const MAX_STORED_LOGO_BYTES = 1024 * 1024
const LOGO_MAX_PX = 800
const MAX_LINES = 20
const NOT_ON = 'Invoicing your clients is not switched on yet. Ask Cardtly.'

type Fail = { error: string; status: number }
const fail = (error: string, status = 400): Fail => ({ error, status })
const missingTable = (e: any) => /reseller_billing_profiles|reseller_client_billing|reseller_client_invoices|reseller_next_invoice_number/.test(e?.message || '')

export interface Profile {
  reseller_id: string
  legal_name: string; trading_name: string | null; reg_number: string | null
  vat_number: string | null; vat_rate_bp: number
  email: string | null; phone: string | null; address: string | null; website: string | null
  logo_url: string | null; accent: string | null
  bank_name: string | null; account_name: string | null; account_number: string | null
  branch_code: string | null; account_type: string | null
  payment_terms_days: number; invoice_prefix: string; next_invoice_number: number
  footer_note: string | null
  /** Credit note numbering (migration 113). */
  credit_prefix?: string; next_credit_number?: number
  /** What heads invoices and emails: logo and name, logo, or name (migration 113). */
  header_style?: string
  /** Payment reminders on overdue invoices (migration 112). */
  reminders_on?: boolean
  /** The level badge on invoices, from Bronze up (migration 114). */
  show_badge?: boolean
}

export async function getProfile(db: any, resellerId: string): Promise<Profile | null | 'off'> {
  const { data, error } = await db.from('reseller_billing_profiles').select('*').eq('reseller_id', resellerId).maybeSingle()
  if (error) return missingTable(error) ? 'off' : null
  return (data as Profile) || null
}

/** What is missing before an invoice can go out, or null when nothing is. */
export function profileGaps(p: Profile | null): string | null {
  if (!p) return 'Fill in your invoice details first: your company name, email and bank details.'
  const gaps = [
    !p.legal_name && 'your company name',
    !p.email && 'your email address',
    !(p.bank_name && p.account_number) && 'your bank details',
  ].filter(Boolean)
  return gaps.length ? `Add ${gaps.join(', ')} to your invoice details first.` : null
}

// ── The reseller's details ──────────────────────────────────────────────────

export async function saveProfile(db: any, reseller: Reseller, input: Record<string, unknown>): Promise<{ ok: true } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const current = await getProfile(db, reseller.id)
  if (current === 'off') return fail(NOT_ON, 503)

  const legal = cleanText(input.legal_name, 160)
  const email = String(input.email ?? '').trim().toLowerCase()
  if (!legal) return fail('Type your company\'s registered name.')
  if (!isEmail(email)) return fail('Type the email address your clients should reply to.')
  const terms = Math.floor(Number(input.payment_terms_days))
  if (!Number.isFinite(terms) || terms < 0 || terms > 90) return fail('Payment terms are 0 to 90 days.')
  const prefix = String(input.invoice_prefix ?? 'INV').trim() || 'INV'
  if (!/^[A-Za-z0-9]{1,8}$/.test(prefix)) return fail('The invoice prefix is up to 8 letters or numbers, like INV.')

  const row: Record<string, any> = {
    reseller_id: reseller.id,
    legal_name: legal,
    trading_name: cleanText(input.trading_name, 160),
    reg_number: cleanText(input.reg_number, 40),
    vat_number: cleanText(input.vat_number, 30),
    email,
    phone: cleanText(input.phone, 40),
    address: cleanText(input.address, 400),
    website: cleanText(input.website, 160),
    accent: cleanAccent(input.accent),
    bank_name: cleanText(input.bank_name, 80),
    account_name: cleanText(input.account_name, 120),
    account_number: cleanText(input.account_number, 30),
    branch_code: cleanText(input.branch_code, 20),
    account_type: cleanText(input.account_type, 40),
    payment_terms_days: terms,
    invoice_prefix: prefix.toUpperCase(),
    footer_note: cleanText(input.footer_note, 600),
    reminders_on: input.reminders_on !== false,
    header_style: cleanHeaderStyle(input.header_style),
    show_badge: input.show_badge !== false,
    updated_at: new Date().toISOString(),
  }

  // The starting number may be chosen until the first invoice is issued (to
  // follow on from the reseller's own numbering). After that it only moves
  // forward, so two invoices can never share a number.
  if (input.next_invoice_number !== undefined && input.next_invoice_number !== '') {
    const n = Math.floor(Number(input.next_invoice_number))
    if (!Number.isFinite(n) || n < 1 || n > 99999999) return fail('The next invoice number is a whole number.')
    const { count } = await db.from('reseller_client_invoices').select('id', { count: 'exact', head: true })
      .eq('reseller_id', reseller.id).not('number', 'is', null)
    const now = current ? current.next_invoice_number : 1001
    if ((count || 0) > 0 && n < now) return fail(`Your next invoice number can only go up from ${now}, because invoices have been issued.`)
    row.next_invoice_number = n
  }

  let { error } = await db.from('reseller_billing_profiles').upsert(row, { onConflict: 'reseller_id' })
  // Before migration 112 there is no reminders switch: save the rest.
  // Before migration 112, 113 or 114 a newer column is missing: save the rest.
  for (const later of ['reminders_on', 'header_style', 'show_badge']) {
    if (!error || !new RegExp(later).test(error.message || '')) continue
    delete row[later]
    ;({ error } = await db.from('reseller_billing_profiles').upsert(row, { onConflict: 'reseller_id' }))
  }
  if (error) return missingTable(error) ? fail(NOT_ON, 503) : fail(error.message || 'Could not save.', 500)
  return { ok: true }
}

/** The logo: a PNG or JPEG of up to 1 MB, checked by its bytes rather than
 *  its name. Kept under a new name each time, so invoices already issued keep
 *  the logo they were issued with. */
export async function saveLogo(db: any, reseller: Reseller, bytes: Buffer | null): Promise<{ ok: true; url: string | null } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const current = await getProfile(db, reseller.id)
  if (current === 'off') return fail(NOT_ON, 503)

  if (!bytes) {
    if (current) await db.from('reseller_billing_profiles').update({ logo_url: null, updated_at: new Date().toISOString() }).eq('reseller_id', reseller.id)
    return { ok: true, url: null }
  }
  if (bytes.length > MAX_LOGO_UPLOAD_BYTES) return fail('That logo is over 2 MB. Save a smaller PNG, JPG or WebP.')
  const png = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  const jpg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  const webp = bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!png && !jpg && !webp) return fail('Upload your logo as a PNG, JPG or WebP.')

  const small = await compressLogo(bytes)
  if ('error' in small) return small

  const path = `resellers/${reseller.id}/invoice-logo-${Date.now()}.${small.ext}`
  const { error: upErr } = await db.storage.from(LOGO_BUCKET).upload(path, small.bytes, { contentType: small.type, upsert: false })
  if (upErr) return fail(`Could not upload the logo: ${upErr.message}`, 500)
  const url = db.storage.from(LOGO_BUCKET).getPublicUrl(path)?.data?.publicUrl || null

  const { error } = current
    ? await db.from('reseller_billing_profiles').update({ logo_url: url, updated_at: new Date().toISOString() }).eq('reseller_id', reseller.id)
    : await db.from('reseller_billing_profiles').insert({ reseller_id: reseller.id, legal_name: reseller.name, email: reseller.email, logo_url: url })
  if (error) return fail(error.message || 'Could not save the logo.', 500)
  return { ok: true, url }
}

/**
 * The logo as it is stored: at most 800px a side, never enlarged, turned the
 * right way up, and recompressed. A logo with transparency stays a PNG (cut to
 * a palette, which logos suit); one without becomes a JPEG. PNG and JPEG are
 * what the PDF library can draw, so a WebP upload is converted too.
 */
/**
 * The logo with the empty border round it cut off: transparent, white or any
 * flat colour matching its corner. A logo saved on a big empty canvas would
 * otherwise sit small inside its box on the invoice (Andre, 2026-12-08: "make
 * sure it gets the size right"). An image that is all border, or that sharp
 * cannot trim, is returned as it was.
 */
async function trimmedLogo(bytes: Buffer): Promise<Buffer> {
  const sharp = (await import('sharp')).default
  try {
    const out = await sharp(bytes, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate().trim({ threshold: 12 }).toBuffer()
    const meta = await sharp(out).metadata()
    return meta.width && meta.height && meta.width >= 8 && meta.height >= 8 ? out : bytes
  } catch {
    return bytes
  }
}

async function compressLogo(bytes: Buffer): Promise<{ bytes: Buffer; type: string; ext: string } | Fail> {
  try {
    const sharp = (await import('sharp')).default
    const img = sharp(await trimmedLogo(bytes), { failOn: 'error', limitInputPixels: 40_000_000 })
    const meta = await img.metadata()
    const resized = img.resize({ width: LOGO_MAX_PX, height: LOGO_MAX_PX, fit: 'inside', withoutEnlargement: true })
    const out = meta.hasAlpha
      ? { bytes: await resized.png({ compressionLevel: 9, palette: true, quality: 90, effort: 8 }).toBuffer(), type: 'image/png', ext: 'png' }
      : { bytes: await resized.flatten({ background: '#ffffff' }).jpeg({ quality: 85, mozjpeg: true }).toBuffer(), type: 'image/jpeg', ext: 'jpg' }
    if (out.bytes.length > MAX_STORED_LOGO_BYTES) return fail('That logo is still too large after shrinking it. Try a simpler image.')
    return out
  } catch {
    return fail('That file could not be read as an image. Save it as a PNG or JPG and try again.')
  }
}

// ── Clients ─────────────────────────────────────────────────────────────────

interface ClientNow { state: 'live' | 'paused' | 'cancelled' | 'gone'; cards: number; name: string; email: string | null; term: InvoiceTerm }

/** Where one of the reseller's clients stands today, read fresh. */
async function clientNow(db: any, resellerId: string, kind: string, clientId: string): Promise<ClientNow> {
  if (kind === 'team') {
    const { data: org } = await db.from('organizations').select('*').eq('id', clientId).eq('reseller_id', resellerId).maybeSingle()
    if (!org || org.billing_period !== 'reseller') return { state: 'gone', cards: 0, name: '', email: null, term: 'monthly' }
    let email: string | null = null
    if (org.admin_user_id) {
      try { email = (await db.auth.admin.getUserById(org.admin_user_id))?.data?.user?.email || null } catch { /* none */ }
    }
    return { state: clientState(org), cards: Math.max(1, Number(org.max_seats) || 1), name: org.name || 'Client', email, term: org.reseller_term === 'yearly' ? 'yearly' : 'monthly' }
  }
  const { data: solo } = await db.from('reseller_solo_clients').select('*').eq('id', clientId).eq('reseller_id', resellerId).maybeSingle()
  if (!solo || !solo.user_id) return { state: 'gone', cards: 0, name: solo?.name || '', email: solo?.email || null, term: 'monthly' }
  const state = solo.state === 'paused' || solo.state === 'cancelled' ? solo.state : 'live'
  return { state, cards: 1, name: solo.name || 'Client', email: solo.email || null, term: solo.term === 'yearly' ? 'yearly' : 'monthly' }
}

export async function saveClientBilling(db: any, reseller: Reseller, input: Record<string, unknown>, actor: string): Promise<{ ok: true; note: string } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const profile = await getProfile(db, reseller.id)
  if (profile === 'off') return fail(NOT_ON, 503)
  const gap = profileGaps(profile)
  if (gap) return fail(gap)

  const kind = input.client_kind === 'solo' ? 'solo' : input.client_kind === 'team' ? 'team' : null
  const clientId = String(input.client_id || '')
  if (!kind || !clientId) return fail('Which client?')
  const client = await clientNow(db, reseller.id, kind, clientId)
  if (client.state === 'gone') return fail('That client is not one of yours.', 404)

  const name = cleanText(input.bill_to_name, 160)
  const email = String(input.bill_to_email ?? '').trim().toLowerCase()
  const cc = cleanEmailList(input.cc_emails)
  const price = randToCents(input.unit_price)
  const term: InvoiceTerm = input.term === 'yearly' ? 'yearly' : 'monthly'
  const day = cleanInvoiceDay(input.invoice_day)
  const today = sastDate()
  const first = String(input.first_invoice_on || '') || defaultFirstIssue(term, today, day)
  if (!name) return fail('Who is the invoice made out to?')
  if (!isEmail(email)) return fail('Type the email address the invoices go to.')
  if (!cc) return fail('Copy-to addresses must be email addresses, up to five, separated by commas.')
  if (price === null) return fail('Type your price per card, like 89 or 89.50.')
  if (!isDate(first) || first < today || first > addDays(today, 400)) return fail('The first invoice date must be today or later, within the next year.')

  const row = {
    reseller_id: reseller.id, client_kind: kind, client_id: clientId,
    bill_to_name: name, bill_to_email: email, cc_emails: cc.join(', ') || null,
    contact_person: cleanText(input.contact_person, 120),
    address: cleanText(input.address, 400),
    vat_number: cleanText(input.vat_number, 30),
    description: cleanText(input.description, 120) || 'Digital business cards',
    unit_price_cents: price, term, invoice_day: day,
    next_invoice_on: first, auto_send: input.auto_send !== false,
    active: true, updated_at: new Date().toISOString(),
  }
  const { data: saved, error } = await db.from('reseller_client_billing')
    .upsert(row, { onConflict: 'reseller_id,client_kind,client_id' }).select('*').maybeSingle()
  if (error || !saved) return missingTable(error) ? fail(NOT_ON, 503) : fail(error?.message || 'Could not save.', 500)

  const each = formatMoney(price)
  let note = `${name} is billed ${each} a card ${term === 'yearly' ? 'a year' : 'a month'}, ${client.cards} card${client.cards === 1 ? '' : 's'} now. `
  if (first === today) {
    const run = await issueDueForBilling(db, saved, reseller, profile as Profile, today, actor)
    note += run.issued ? (saved.auto_send ? 'The first invoice has been sent.' : 'The first invoice is ready for you to check and send.') : (run.errors[0] || run.skipped[0] || '')
  } else {
    note += `The first invoice ${saved.auto_send ? 'goes out' : 'is drafted for you'} on ${longDate(first)}.`
  }
  return { ok: true, note: note.trim() }
}

export async function stopClientBilling(db: any, reseller: Reseller, billingId: string): Promise<{ ok: true } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const { data, error } = await db.from('reseller_client_billing')
    .update({ active: false, next_invoice_on: null, updated_at: new Date().toISOString() })
    .eq('id', billingId).eq('reseller_id', reseller.id).select('id')
  if (error) return fail(error.message || 'Could not stop it.', 500)
  if (!data?.length) return fail('That client is not one of yours.', 404)
  return { ok: true }
}

// ── Issuing and sending ─────────────────────────────────────────────────────

/** The reseller's level now: earned by cards sold, or given by hand
 *  (lib/reseller-levels effectiveLevel). Null before migration 107. */
async function levelNow(db: any, resellerId: string): Promise<LevelKey | null> {
  const { data: r, error } = await db.from('resellers').select('level').eq('id', resellerId).maybeSingle()
  if (error || !r) return null
  // The stored level is never below one already reached, so if the count
  // fails it is still a level the reseller holds.
  const sold = await cardsEverSold(db, [resellerId])
  return effectiveLevel(sold ? sold[resellerId] || 0 : 0, r.level).key
}

/** The badge for a document issued now (lib/reseller-invoicing-rules
 *  invoiceBadge). Kept on the document, so a reprint shows the badge it was
 *  issued with, not today's. */
async function badgeNow(db: any, resellerId: string, profile: Pick<Profile, 'show_badge'> | null): Promise<LevelKey | null> {
  if (profile?.show_badge === false) return null
  return invoiceBadge(await levelNow(db, resellerId), profile?.show_badge)
}

function snapshots(profile: Profile, badge: LevelKey | null) {
  return {
    from_snapshot: {
      legalName: profile.legal_name, tradingName: profile.trading_name, regNumber: profile.reg_number,
      vatNumber: profile.vat_number, email: profile.email, phone: profile.phone, address: profile.address,
      website: profile.website, logoUrl: profile.logo_url, accent: profile.accent, footerNote: profile.footer_note,
      headerStyle: cleanHeaderStyle(profile.header_style),
      badge,
    },
    bank_snapshot: (profile.bank_name || profile.account_number) ? {
      bankName: profile.bank_name, accountName: profile.account_name || profile.trading_name || profile.legal_name,
      accountNumber: profile.account_number, branchCode: profile.branch_code, accountType: profile.account_type,
    } : null,
  }
}

function toSnapshot(b: any) {
  return { name: b.bill_to_name, contactPerson: b.contact_person, email: b.bill_to_email, address: b.address, vatNumber: b.vat_number }
}

/** Give a draft its number, dates and the issuer's details as they are now. */
async function issue(db: any, inv: any, profile: Profile): Promise<any | Fail> {
  if (inv.number) return inv
  // Looked up before a number is taken, so nothing here can waste one.
  const badge = await badgeNow(db, inv.reseller_id, profile)
  const { data: number, error: nErr } = await db.rpc('reseller_next_invoice_number', { p_reseller: inv.reseller_id })
  if (nErr || !number) return fail(nErr?.message || 'Could not number the invoice.', 500)
  const today = sastDate()
  const totals = invoiceTotals(inv.lines || [], { vatNumber: profile.vat_number, vatRateBp: profile.vat_rate_bp })
  const patch = {
    number, issued_at: new Date().toISOString(), due_at: dueDate(today, profile.payment_terms_days),
    subtotal_cents: totals.subtotalCents, vat_rate_bp: totals.vatRateBp, vat_cents: totals.vatCents, total_cents: totals.totalCents,
    lines: totals.lines, ...snapshots(profile, badge), updated_at: new Date().toISOString(),
  }
  const { data, error } = await db.from('reseller_client_invoices').update(patch).eq('id', inv.id).is('number', null).select('*').maybeSingle()
  if (error || !data) return fail(error?.message || 'Could not issue the invoice.', 500)
  return data
}

/** The logo as a data URI, so the PDF never depends on fetching it later. */
async function logoForPdf(url: string | null | undefined): Promise<{ uri: string; width: number; height: number } | null> {
  if (!url || !/^https:\/\//.test(url)) return null
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_STORED_LOGO_BYTES) return null
    const type = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : null
    if (!type) return null
    // Trimmed (a logo uploaded before trimming existed gets it here too), as
    // a PNG, with its real width and height so it is drawn at its own shape.
    const sharp = (await import('sharp')).default
    const trimmed = await trimmedLogo(buf)
    const png = trimmed === buf ? buf : await sharp(trimmed).png({ compressionLevel: 9 }).toBuffer()
    const meta = await sharp(png).metadata()
    if (!meta.width || !meta.height) return null
    const outType = png === buf ? type : 'image/png'
    return { uri: `data:${outType};base64,${png.toString('base64')}`, width: meta.width, height: meta.height }
  } catch {
    return null
  }
}

/** A level badge as a small PNG data URI, for the PDF. Read from the
 *  deployment's own files (next.config.js traces them into the functions that
 *  make PDFs), or fetched from the site if they are not there. A data URI,
 *  never an address: the PDF must not depend on fetching anything later. */
const badgeCache = new Map<string, string>()
async function badgeForPdf(key: unknown): Promise<string | null> {
  const level = RESELLER_LEVELS.find(l => l.key === key)
  if (!level) return null
  const cached = badgeCache.get(level.key)
  if (cached) return cached
  let buf: Buffer | null = null
  try {
    const { readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    buf = await readFile(join(process.cwd(), 'public', badgePngPath(level.key)))
  } catch {
    try {
      const res = await fetch(`https://www.cardtly.com${badgePngPath(level.key)}`)
      if (res.ok) buf = Buffer.from(await res.arrayBuffer())
    } catch {}
  }
  if (!buf) return null
  try {
    // The 600px artwork is far more than a 50pt corner needs.
    const sharp = (await import('sharp')).default
    const png = await sharp(buf).resize(200, 200, { fit: 'inside' }).png({ compressionLevel: 9 }).toBuffer()
    const uri = `data:image/png;base64,${png.toString('base64')}`
    badgeCache.set(level.key, uri)
    return uri
  } catch {
    return null
  }
}

/** The issuer block and header of a reseller's PDF, from its snapshot. */
async function issuerForPdf(f: any): Promise<{ from: DocView['from']; whiteLabel: NonNullable<DocView['whiteLabel']> }> {
  const logo = await logoForPdf(f.logoUrl)
  const parts = headerParts(f.headerStyle, !!logo)
  return {
    from: {
      legalName: f.legalName || '', tradingName: f.tradingName || null, regNumber: f.regNumber || null, vatNumber: f.vatNumber || null,
      email: f.email || null, phone: f.phone || null, address: f.address || null, website: f.website || null,
      logoUrl: logo?.uri || null,
    },
    whiteLabel: {
      accent: f.accent || null,
      showLogo: parts.logo, showName: parts.name,
      logoBox: logo ? logoBox(logo.width, logo.height, f.headerStyle) : null,
      // Kept on the document when it was issued. Documents from before the
      // badge have none, and stay as they were.
      badge: await badgeForPdf(f.badge),
    },
  }
}

/** The top of a reseller's email: logo, name, or both, as it chose. */
function emailHeader(f: any, issuer: string): string {
  const parts = headerParts(f.headerStyle, !!f.logoUrl)
  const logo = parts.logo ? `<img src="${esc(f.logoUrl)}" alt="${esc(issuer)}" style="max-height:${parts.name ? 52 : 72}px;max-width:${parts.name ? 180 : 240}px;height:auto;width:auto;display:block">` : ''
  const name = parts.name ? `<p style="margin:0;font-size:20px;font-weight:700">${esc(issuer)}</p>` : ''
  if (logo && name) return `<table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0 14px 0 0;vertical-align:middle">${logo}</td><td style="vertical-align:middle">${name}</td></tr></table>`
  return logo || name
}

export async function docViewFor(inv: any): Promise<DocView> {
  const f = inv.from_snapshot || {}
  return {
    kind: 'invoice',
    number: inv.number || null,
    issuedAt: inv.issued_at || null,
    dueAt: inv.due_at || null,
    currency: inv.currency || 'ZAR',
    subtotalCents: inv.subtotal_cents || 0, vatRateBp: inv.vat_rate_bp || 0, vatCents: inv.vat_cents || 0, totalCents: inv.total_cents || 0,
    paidCents: inv.status === 'paid' ? inv.total_cents || 0 : 0,
    // The invoice's own note, then the reseller's standing terms, both on the
    // first page: `terms` is the layout's separate terms-and-conditions page,
    // which a two-line note does not need.
    notes: [inv.notes, f.footerNote].filter(Boolean).join('\n\n') || null,
    lines: (inv.lines || []).map((l: any) => ({ description: l.description, qty: l.qty, unitPriceCents: l.unitPriceCents, lineTotalCents: l.lineTotalCents ?? Math.round(l.qty * l.unitPriceCents) })),
    ...(await issuerForPdf(f)),
    to: inv.to_snapshot || { name: 'Client' },
    bank: inv.bank_snapshot || null,
  }
}

const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The email, in the reseller's name. Nothing in it names Cardtly. */
export function resellerInvoiceEmail(inv: any, message?: string | null, reminder?: { stage: number; daysLate: number } | null): { subject: string; html: string; fromName: string } {
  const f = inv.from_snapshot || {}
  const issuer = String(f.tradingName || f.legalName || 'Your supplier')
  const fromName = issuer.replace(/["<>\\\r\n]/g, '').slice(0, 70) || 'Invoices'
  const to = inv.to_snapshot || {}
  const greeting = to.contactPerson || to.name || 'there'
  const total = formatMoney(inv.total_cents || 0, inv.currency || 'ZAR')
  // After a credit note, a reminder chases what is left, not the whole invoice.
  const credited = Number(inv.credited_cents) || 0
  const stillOwed = credited > 0 ? ` (<strong>${esc(formatMoney(outstandingCents(inv), inv.currency || 'ZAR'))}</strong> still to pay after credits)` : ''
  const bank = inv.bank_snapshot
  const title = documentTitle('invoice', f.vatNumber).toLowerCase().replace(/^\w/, c => c.toUpperCase())
  const accent = /^#[0-9a-f]{6}$/i.test(f.accent || '') ? f.accent : '#111111'
  const bankRows = bank ? [
    ['Bank', bank.bankName], ['Account name', bank.accountName], ['Account number', bank.accountNumber],
    ['Branch code', bank.branchCode], ['Account type', bank.accountType], ['Reference', inv.number],
  ].filter(([, v]) => v).map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${esc(k)}</td><td style="padding:2px 0;color:#111">${esc(v)}</td></tr>`).join('') : ''
  const footer = [f.legalName, f.regNumber ? `Reg. ${f.regNumber}` : null, f.vatNumber ? `VAT ${f.vatNumber}` : null, f.address].filter(Boolean).map(esc).join(' &middot; ')
  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;margin:0 auto;padding:28px 24px;color:#111;background:#fff">
      <div style="border-bottom:3px solid ${accent};padding-bottom:14px;margin-bottom:20px">
        ${emailHeader(f, issuer)}
      </div>
      <p style="margin:0 0 12px;font-size:15px">Hi ${esc(greeting)},</p>
      ${reminder
        ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6">${isFinalReminder(reminder.stage) ? 'This is a final reminder that' : 'A friendly reminder that'} ${esc(title.toLowerCase())} <strong>${esc(inv.number)}</strong> for <strong>${esc(total)}</strong>${stillOwed} was due on <strong>${esc(longDate(inv.due_at))}</strong> and is now ${reminder.daysLate} day${reminder.daysLate === 1 ? '' : 's'} overdue. A copy is attached.</p>
           <p style="margin:0 0 12px;font-size:15px;line-height:1.6">If you have already paid, thank you, and please ignore this reminder.</p>`
        : `<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Please find attached ${esc(title.toLowerCase())} <strong>${esc(inv.number)}</strong> for <strong>${esc(total)}</strong>${inv.due_at ? `, due on <strong>${esc(longDate(inv.due_at))}</strong>` : ''}.</p>`}
      ${message ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;white-space:pre-wrap">${esc(message)}</p>` : ''}
      ${bankRows ? `<p style="margin:18px 0 6px;font-size:13px;font-weight:700">How to pay</p><table style="font-size:13px;border-collapse:collapse">${bankRows}</table>` : ''}
      <p style="margin:20px 0 0;font-size:15px">Thank you,<br>${esc(issuer)}</p>
      ${f.email || f.phone ? `<p style="margin:6px 0 0;font-size:13px;color:#666">${[f.email, f.phone].filter(Boolean).map(esc).join(' &middot; ')}</p>` : ''}
      ${footer ? `<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #eee;font-size:11px;color:#999">${footer}</p>` : ''}
    </div>`
  const subject = reminder
    ? `${isFinalReminder(reminder.stage) ? 'Final reminder' : 'Reminder'}: ${title.toLowerCase()} ${inv.number} from ${fromName} is overdue`
    : `${title} ${inv.number} from ${fromName}`
  return { subject, html, fromName }
}

/** Email an issued invoice. Marks it sent only once the email went. */
async function deliver(db: any, inv: any, message?: string | null, reminder?: { stage: number; daysLate: number } | null): Promise<{ ok: true; to: string } | Fail> {
  const key = process.env.RESEND_API_KEY
  if (!key) return fail('Email is not configured.', 503)
  const to = String(inv.to_snapshot?.email || '').trim()
  if (!isEmail(to)) return fail('This client has no email address for invoices.')
  const ccList = cleanEmailList(inv.billing_cc || '') || []
  const replyTo = isEmail(inv.from_snapshot?.email) ? inv.from_snapshot.email : null
  let pdf: Buffer
  const view = await docViewFor(inv)
  try { pdf = await renderDocumentPdf(view) } catch (e: any) { return fail(`Could not make the PDF: ${e?.message || 'unknown error'}`, 500) }
  const { subject, html, fromName } = resellerInvoiceEmail(inv, message, reminder)
  const { error } = await new Resend(key).emails.send({
    from: `${fromName} <${INVOICE_SENDER}>`,
    to,
    ...(ccList.filter(c => c !== to).length ? { cc: ccList.filter(c => c !== to) } : {}),
    // The reseller gets its own copy, and the client's reply goes to it.
    ...(replyTo ? { replyTo, bcc: [replyTo] } : {}),
    subject,
    html,
    attachments: [{ filename: pdfFilename(view), content: pdf.toString('base64') }],
  })
  const at = new Date().toISOString()
  // A reminder is recorded by its caller (the stage), not as a send.
  if (reminder) return error ? fail(`The reminder did not send: ${error.message || 'unknown error'}`, 502) : { ok: true, to }
  if (error) {
    await db.from('reseller_client_invoices').update({ send_error: error.message || 'not sent', updated_at: at }).eq('id', inv.id)
    return fail(`The email did not send: ${error.message || 'unknown error'}`, 502)
  }
  await db.from('reseller_client_invoices').update({
    status: inv.status === 'paid' ? 'paid' : 'sent', sent_at: at, sent_to: to, send_error: null, updated_at: at,
  }).eq('id', inv.id)
  return { ok: true, to }
}

async function withCc(db: any, inv: any): Promise<any> {
  if (!inv.billing_id) return inv
  const { data: b } = await db.from('reseller_client_billing').select('cc_emails').eq('id', inv.billing_id).maybeSingle()
  return { ...inv, billing_cc: b?.cc_emails || '' }
}

/**
 * One reminder about one invoice. The stage is claimed first, compare-and-set
 * on the stage it was read at, so a second run (or a second click) finds it
 * taken and sends nothing. If the email fails, the stage is given back and the
 * next run tries again.
 */
async function remind(db: any, inv: any, stage: number, today: string): Promise<{ ok: true; to: string } | Fail> {
  const from = Number(inv.reminder_stage) || 0
  const at = new Date().toISOString()
  const { data: claimed, error } = await db.from('reseller_client_invoices')
    .update({ reminder_stage: stage, last_reminded_at: at, updated_at: at })
    .eq('id', inv.id).eq('reminder_stage', from).eq('status', 'sent').select('id')
  if (error) return fail(/reminder_stage/.test(error.message || '') ? 'Payment reminders need Cardtly to finish switching them on.' : error.message, 503)
  if (!claimed?.length) return fail('A reminder for this invoice has just gone, or it is no longer unpaid.', 409)
  const sent = await deliver(db, await withCc(db, inv), null, { stage, daysLate: Math.max(0, daysBetween(inv.due_at, today)) })
  if ('error' in sent) {
    await db.from('reseller_client_invoices').update({ reminder_stage: from, last_reminded_at: inv.last_reminded_at || null })
      .eq('id', inv.id).eq('reminder_stage', stage)
  }
  return sent
}

/** The daily run: a reminder for every overdue invoice whose next rung has
 *  come, for each reseller that has reminders on and is not ended. */
export async function runResellerReminders(db: any, now = new Date()): Promise<{ sent: number; problems: string[] }> {
  const out = { sent: 0, problems: [] as string[] }
  const today = sastDate(now)
  const { data: invoices, error } = await db.from('reseller_client_invoices').select('*')
    .eq('status', 'sent').lt('due_at', addDays(today, -(REMINDER_LADDER[0] - 1))).lt('reminder_stage', REMINDER_LADDER.length)
  // Before migration 111 or 112 there is nothing to chase.
  if (error) { if (!missingTable(error) && !/reminder_stage/.test(error.message || '')) out.problems.push(`could not read reseller invoices: ${error.message}`); return out }
  const resellers = new Map<string, any>()
  const profiles = new Map<string, any>()
  for (const inv of invoices || []) {
    const stage = reminderDue(inv, today)
    if (!stage) continue
    if (!resellers.has(inv.reseller_id)) {
      const { data: r } = await db.from('resellers').select('id, name, status').eq('id', inv.reseller_id).maybeSingle()
      resellers.set(inv.reseller_id, r || null)
      const p = await getProfile(db, inv.reseller_id)
      profiles.set(inv.reseller_id, p === 'off' ? null : p)
    }
    const r = resellers.get(inv.reseller_id)
    const p = profiles.get(inv.reseller_id)
    if (!r || r.status === 'ended' || !p || p.reminders_on === false) continue
    const sent = await remind(db, inv, stage, today)
    if ('error' in sent) out.problems.push(`${r.name} ${inv.number}: ${sent.error}`)
    else out.sent++
  }
  return out
}

/** Every invoice that is due for one client, up to today. Catches up on any
 *  missed days, never invoices a period twice, and skips paused months. */
export async function issueDueForBilling(db: any, b: any, reseller: { id: string; status?: string }, profile: Profile, today: string, actor?: string | null): Promise<{ issued: number; skipped: string[]; errors: string[] }> {
  const out = { issued: 0, skipped: [] as string[], errors: [] as string[] }
  const term: InvoiceTerm = b.term === 'yearly' ? 'yearly' : 'monthly'
  const client = await clientNow(db, reseller.id, b.client_kind, b.client_id)
  const due = plan(term, b.next_invoice_on, b.invoice_day, today, client.state)
  if (due.stop) {
    out.skipped.push(`${b.bill_to_name}: the client is ${client.state === 'gone' ? 'no longer yours' : 'cancelled'}, so invoicing stopped`)
    await db.from('reseller_client_billing').update({ active: false, next_invoice_on: null, updated_at: new Date().toISOString() }).eq('id', b.id)
    return out
  }
  for (const label of due.skip) out.skipped.push(`${b.bill_to_name}: paused, ${label} not invoiced`)

  // The date moves on only as far as the periods that were dealt with: a real
  // failure leaves it on the period that failed, so the next run tries again.
  let next = due.next
  for (const period of due.invoice) {
    const line = scheduledLine({ description: b.description, unitPriceCents: b.unit_price_cents, term }, client.cards, period.label)
    const totals = invoiceTotals([line], { vatNumber: profile.vat_number, vatRateBp: profile.vat_rate_bp })
    const { data: draft, error } = await db.from('reseller_client_invoices').insert({
      reseller_id: reseller.id, billing_id: b.id, client_kind: b.client_kind, client_id: b.client_id,
      status: 'draft', period_start: period.start, period_end: period.end,
      subtotal_cents: totals.subtotalCents, vat_rate_bp: totals.vatRateBp, vat_cents: totals.vatCents, total_cents: totals.totalCents,
      lines: totals.lines, to_snapshot: toSnapshot(b), created_by: actor || null,
    }).select('*').maybeSingle()
    if (error || !draft) {
      // Already invoiced (the unique period) is fine; anything else stops here.
      if (error?.code === '23505') continue
      out.errors.push(`${b.bill_to_name}: ${error?.message || 'could not draft the invoice'}`)
      next = period.on
      break
    }
    out.issued++
    if (b.auto_send) {
      const issued = await issue(db, draft, profile)
      if ('error' in issued) out.errors.push(`${b.bill_to_name}: ${issued.error}`)
      else {
        const sent = await deliver(db, await withCc(db, issued))
        if ('error' in sent) out.errors.push(`${b.bill_to_name} ${issued.number}: ${sent.error}`)
      }
    }
  }
  await db.from('reseller_client_billing').update({ next_invoice_on: next, updated_at: new Date().toISOString() }).eq('id', b.id)
  return out
}

/** The daily run: every reseller's invoices that are due today. */
export async function runResellerInvoicing(db: any, now = new Date()): Promise<{ issued: number; problems: string[] }> {
  const out = { issued: 0, problems: [] as string[] }
  const today = sastDate(now)
  const { data: due, error } = await db.from('reseller_client_billing').select('*').eq('active', true).lte('next_invoice_on', today)
  if (error) { if (!missingTable(error)) out.problems.push(`could not read client billing: ${error.message}`); return out }
  const profiles = new Map<string, Profile | null>()
  const resellers = new Map<string, any>()
  for (const b of due || []) {
    try {
      if (!resellers.has(b.reseller_id)) {
        const { data: r } = await db.from('resellers').select('id, name, status').eq('id', b.reseller_id).maybeSingle()
        resellers.set(b.reseller_id, r || null)
      }
      const r = resellers.get(b.reseller_id)
      // An ended reseller no longer bills anybody. On hold carries on: its
      // clients are still its clients.
      if (!r || r.status === 'ended') continue
      if (!profiles.has(b.reseller_id)) {
        const p = await getProfile(db, b.reseller_id)
        profiles.set(b.reseller_id, p === 'off' ? null : p)
      }
      const profile = profiles.get(b.reseller_id)
      if (!profile || profileGaps(profile)) { out.problems.push(`${r.name}: invoice details incomplete, ${b.bill_to_name} not invoiced`); continue }
      const run = await issueDueForBilling(db, b, r, profile, today)
      out.issued += run.issued
      for (const e of run.errors) out.problems.push(`${r.name}: ${e}`)
    } catch (e: any) {
      out.problems.push(`${b.bill_to_name}: ${e?.message || 'failed'}`)
    }
  }
  return out
}

// ── The reseller's actions on one invoice ───────────────────────────────────

async function ownInvoice(db: any, reseller: Reseller, id: string): Promise<any | null> {
  if (!id) return null
  const { data } = await db.from('reseller_client_invoices').select('*').eq('id', id).eq('reseller_id', reseller.id).maybeSingle()
  return data || null
}

/** Issue a draft and email it, or email an issued one again. */
export async function sendInvoice(db: any, reseller: Reseller, id: string, message?: unknown): Promise<{ ok: true; to: string; number: string } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  let inv = await ownInvoice(db, reseller, id)
  if (!inv) return fail('That invoice is not one of yours.', 404)
  if (inv.status === 'cancelled') return fail('That invoice is cancelled.')
  const profile = await getProfile(db, reseller.id)
  if (profile === 'off') return fail(NOT_ON, 503)
  const gap = profileGaps(profile)
  if (gap) return fail(gap)
  if (!inv.number) {
    const issued = await issue(db, inv, profile as Profile)
    if ('error' in issued) return issued
    inv = issued
  }
  const sent = await deliver(db, await withCc(db, inv), cleanText(message, 1000))
  return 'error' in sent ? sent : { ok: true, to: sent.to, number: inv.number }
}

export async function remindNow(db: any, reseller: Reseller, id: string): Promise<{ ok: true; to: string; stage: number } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const inv = await ownInvoice(db, reseller, id)
  if (!inv) return fail('That invoice is not one of yours.', 404)
  if (inv.status !== 'sent') return fail('Only a sent, unpaid invoice can be chased.')
  const today = sastDate()
  if (!inv.due_at || inv.due_at >= today) return fail(`That invoice is not overdue yet: it is due on ${longDate(inv.due_at)}.`)
  const done = Number(inv.reminder_stage) || 0
  if (done >= REMINDER_LADDER.length) return fail('The final reminder has already gone. Contact the client yourself.')
  const sent = await remind(db, inv, done + 1, today)
  return 'error' in sent ? sent : { ok: true, to: sent.to, stage: done + 1 }
}

export async function setInvoiceStatus(db: any, reseller: Reseller, id: string, to: unknown): Promise<{ ok: true } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const inv = await ownInvoice(db, reseller, id)
  if (!inv) return fail('That invoice is not one of yours.', 404)
  const at = new Date().toISOString()
  let patch: Record<string, any>
  if (to === 'paid') {
    if (!inv.number) return fail('Send the invoice before marking it paid.')
    if (inv.status === 'cancelled') return fail('That invoice is cancelled.')
    patch = { status: 'paid', paid_at: at }
  } else if (to === 'unpaid') {
    if (inv.status !== 'paid') return { ok: true }
    patch = { status: creditable(inv) === 0 && (Number(inv.credited_cents) || 0) > 0 ? 'credited' : inv.sent_at ? 'sent' : 'draft', paid_at: null }
  } else if (to === 'cancelled') {
    if (inv.status === 'paid') return fail('That invoice is paid. Mark it unpaid first if that was a mistake.')
    if ((Number(inv.credited_cents) || 0) > 0) return fail('This invoice has a credit note against it. Credit the rest instead of cancelling it.')
    patch = { status: 'cancelled' }
  } else if (to === 'deleted') {
    // Only a draft that never had a number: anything numbered stays on record.
    if (inv.number) return fail('An invoice with a number stays on record. Cancel it instead.')
    const { error } = await db.from('reseller_client_invoices').delete().eq('id', inv.id).eq('reseller_id', reseller.id).is('number', null)
    return error ? fail(error.message, 500) : { ok: true }
  } else {
    return fail('Unknown change.')
  }
  const { error } = await db.from('reseller_client_invoices').update({ ...patch, updated_at: at }).eq('id', inv.id).eq('reseller_id', reseller.id)
  return error ? fail(error.message || 'Could not save.', 500) : { ok: true }
}

/** A one-off invoice to a client whose billing details are set up: NFC cards,
 *  a setup fee, extra seats, anything. Sent now or kept as a draft. */
export async function createOneOff(db: any, reseller: Reseller, input: Record<string, unknown>, actor: string): Promise<{ ok: true; id: string; note: string } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const profile = await getProfile(db, reseller.id)
  if (profile === 'off') return fail(NOT_ON, 503)
  const gap = profileGaps(profile)
  if (gap) return fail(gap)
  const { data: b } = await db.from('reseller_client_billing').select('*')
    .eq('id', String(input.billing_id || '')).eq('reseller_id', reseller.id).maybeSingle()
  if (!b) return fail('Set up the client\'s invoice details first, then invoice them.')

  const raw = Array.isArray(input.lines) ? input.lines.slice(0, MAX_LINES) : []
  const lines = []
  for (const l of raw as any[]) {
    const description = cleanText(l?.description, 200)
    const qty = Math.floor(Number(l?.qty))
    const price = randToCents(l?.unit_price)
    if (!description && !l?.unit_price) continue
    if (!description) return fail('Every line needs a description.')
    if (!Number.isFinite(qty) || qty < 1 || qty > 10000) return fail(`"${description}": the quantity is 1 to 10000.`)
    if (price === null) return fail(`"${description}": type a price, like 150 or 150.00.`)
    lines.push({ description, qty, unitPriceCents: price })
  }
  if (!lines.length) return fail('Add at least one line.')

  const totals = invoiceTotals(lines, { vatNumber: (profile as Profile).vat_number, vatRateBp: (profile as Profile).vat_rate_bp })
  const { data: draft, error } = await db.from('reseller_client_invoices').insert({
    reseller_id: reseller.id, billing_id: b.id, client_kind: b.client_kind, client_id: b.client_id, status: 'draft',
    subtotal_cents: totals.subtotalCents, vat_rate_bp: totals.vatRateBp, vat_cents: totals.vatCents, total_cents: totals.totalCents,
    lines: totals.lines, to_snapshot: toSnapshot(b), notes: cleanText(input.notes, 1000), created_by: actor,
  }).select('*').maybeSingle()
  if (error || !draft) return missingTable(error) ? fail(NOT_ON, 503) : fail(error?.message || 'Could not create the invoice.', 500)
  if (input.send === true) {
    const sent = await sendInvoice(db, reseller, draft.id)
    if ('error' in sent) return { ok: true, id: draft.id, note: `The invoice is saved, but ${sent.error}` }
    return { ok: true, id: draft.id, note: `Invoice ${sent.number} sent to ${sent.to}.` }
  }
  return { ok: true, id: draft.id, note: 'Saved as a draft. Check it, then send it.' }
}

// ── Credit notes (migration 113, Andre 2026-12-08) ──────────────────────────
//
// A credit note takes back all or part of an issued invoice, in the reseller's
// name. ORDER MATTERS, the same pattern as the reminders:
//   1. the amount is claimed on the invoice, compare-and-set on what had been
//      credited, so two notes at once can never credit more than the invoice;
//   2. only then is a number taken and the note written;
//   3. if writing it fails, the claim is given back.
// A full credit of an untouched invoice repeats the invoice's own lines; any
// other credit is one line with the reason. The invoice's VAT rate is used.

export async function issueCreditNote(db: any, reseller: Reseller, input: Record<string, unknown>, actor: string): Promise<{ ok: true; id: string; note: string } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const inv = await ownInvoice(db, reseller, String(input.invoice_id || ''))
  if (!inv) return fail('That invoice is not one of yours.', 404)
  const profile = await getProfile(db, reseller.id)
  if (profile === 'off' || !profile) return fail(NOT_ON, 503)
  if (!('credit_prefix' in profile)) return fail('Credit notes are not switched on yet. Ask Cardtly.', 503)

  const reason = cleanText(input.reason, 300)
  if (!reason) return fail('Say why you are crediting this invoice. It is printed on the credit note.')
  const left = creditable(inv)
  if (!inv.number) return fail('Only an invoice that has been issued can be credited. Delete the draft instead.')
  if (left <= 0) return fail(inv.status === 'cancelled' ? 'That invoice is cancelled.' : 'That invoice has already been credited in full.')

  const already = Number(inv.credited_cents) || 0
  const full = input.full === true
  // Looked up before anything is claimed or numbered.
  const badge = await badgeNow(db, reseller.id, profile)
  let money: { subtotalCents: number; vatRateBp: number; vatCents: number; totalCents: number; lines: any[] }
  if (full && already === 0) {
    money = { subtotalCents: inv.subtotal_cents, vatRateBp: inv.vat_rate_bp, vatCents: inv.vat_cents, totalCents: inv.total_cents, lines: inv.lines || [] }
  } else {
    const gross = full ? left : randToCents(input.amount)
    if (gross === null || gross <= 0) return fail('Type the amount to credit, including VAT if you charged it, like 150 or 150.00.')
    money = creditTotals(gross, Number(inv.vat_rate_bp) || 0, `${reason} (credit against invoice ${inv.number})`)
  }
  if (money.totalCents <= 0) return fail('A credit note needs an amount above zero.')
  if (money.totalCents > left) return fail(`You can credit at most ${formatMoney(left)} on ${inv.number}.`)

  // 1. Claim the amount on the invoice.
  const now = new Date().toISOString()
  const { data: claimed, error: cErr } = await db.from('reseller_client_invoices')
    .update({ credited_cents: already + money.totalCents, updated_at: now })
    .eq('id', inv.id).eq('reseller_id', reseller.id).eq('credited_cents', already).neq('status', 'cancelled').select('id')
  if (cErr) return fail(/credited_cents/.test(cErr.message || '') ? 'Credit notes are not switched on yet. Ask Cardtly.' : cErr.message, 503)
  if (!claimed?.length) return fail('Another credit note was just issued on this invoice. Refresh and try again.', 409)
  const giveBack = () => db.from('reseller_client_invoices').update({ credited_cents: already, updated_at: new Date().toISOString() })
    .eq('id', inv.id).eq('credited_cents', already + money.totalCents)

  // 2. Number it and write it.
  const { data: number, error: nErr } = await db.rpc('reseller_next_credit_number', { p_reseller: reseller.id })
  if (nErr || !number) { await giveBack(); return fail(nErr?.message || 'Could not number the credit note.', 500) }
  const { data: note, error: wErr } = await db.from('reseller_credit_notes').insert({
    reseller_id: reseller.id, invoice_id: inv.id, number, reason,
    currency: inv.currency || 'ZAR', subtotal_cents: money.subtotalCents, vat_rate_bp: money.vatRateBp,
    vat_cents: money.vatCents, total_cents: money.totalCents, lines: money.lines,
    // The issuer as it is now, and the client as the invoice had them.
    from_snapshot: snapshots(profile, badge).from_snapshot, to_snapshot: inv.to_snapshot, created_by: actor,
  }).select('*').maybeSingle()
  if (wErr || !note) { await giveBack(); return fail(wErr?.message || 'Could not write the credit note.', 500) }

  // 3. Fully credited and not paid: settled, so it is never chased.
  if (creditable({ ...inv, credited_cents: already + money.totalCents }) === 0 && inv.status !== 'paid') {
    await db.from('reseller_client_invoices').update({ status: 'credited', updated_at: new Date().toISOString() }).eq('id', inv.id).eq('reseller_id', reseller.id)
  }

  if (input.send === true) {
    const sent = await sendCreditNote(db, reseller, note.id)
    if ('error' in sent) return { ok: true, id: note.id, note: `Credit note ${number} issued, but ${sent.error}` }
    return { ok: true, id: note.id, note: `Credit note ${number} for ${formatMoney(money.totalCents)} sent to ${sent.to}.` }
  }
  return { ok: true, id: note.id, note: `Credit note ${number} for ${formatMoney(money.totalCents)} issued. Download it or send it from the invoice.` }
}

export async function creditDocView(note: any, invoice: any): Promise<DocView> {
  const f = note.from_snapshot || invoice.from_snapshot || {}
  return {
    kind: 'credit_note',
    number: note.number,
    issuedAt: note.issued_at,
    dueAt: null,
    currency: note.currency || 'ZAR',
    subtotalCents: note.subtotal_cents || 0, vatRateBp: note.vat_rate_bp || 0, vatCents: note.vat_cents || 0, totalCents: note.total_cents || 0,
    // Names the invoice it undoes: a credit note nobody can match is no use.
    notes: `Credit against invoice ${invoice.number}${invoice.issued_at ? ` of ${longDate(String(invoice.issued_at).slice(0, 10))}` : ''}. Reason: ${note.reason}`,
    lines: (note.lines || []).map((l: any) => ({ description: l.description, qty: l.qty, unitPriceCents: l.unitPriceCents, lineTotalCents: l.lineTotalCents ?? Math.round(l.qty * l.unitPriceCents) })),
    ...(await issuerForPdf(f)),
    to: note.to_snapshot || invoice.to_snapshot || { name: 'Client' },
    // Nobody pays a credit note.
    bank: null,
  }
}

/** The credit note email, in the reseller's name. Nothing in it names Cardtly. */
export function creditNoteEmail(note: any, invoice: any): { subject: string; html: string; fromName: string } {
  const f = note.from_snapshot || invoice.from_snapshot || {}
  const issuer = String(f.tradingName || f.legalName || 'Your supplier')
  const fromName = issuer.replace(/["<>\\\r\n]/g, '').slice(0, 70) || 'Invoices'
  const to = note.to_snapshot || invoice.to_snapshot || {}
  const title = documentTitle('credit_note', f.vatNumber).toLowerCase().replace(/^\w/, c => c.toUpperCase())
  const accent = /^#[0-9a-f]{6}$/i.test(f.accent || '') ? f.accent : '#111111'
  const amount = formatMoney(note.total_cents || 0, note.currency || 'ZAR')
  const owed = outstandingCents(invoice)
  const footer = [f.legalName, f.regNumber ? `Reg. ${f.regNumber}` : null, f.vatNumber ? `VAT ${f.vatNumber}` : null, f.address].filter(Boolean).map(esc).join(' &middot; ')
  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;margin:0 auto;padding:28px 24px;color:#111;background:#fff">
      <div style="border-bottom:3px solid ${accent};padding-bottom:14px;margin-bottom:20px">
        ${emailHeader(f, issuer)}
      </div>
      <p style="margin:0 0 12px;font-size:15px">Hi ${esc(to.contactPerson || to.name || 'there')},</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6">Please find attached ${esc(title.toLowerCase())} <strong>${esc(note.number)}</strong> for <strong>${esc(amount)}</strong> against invoice <strong>${esc(invoice.number)}</strong>.</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6">Reason: ${esc(note.reason)}</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6">${owed > 0 ? `${esc(formatMoney(owed, note.currency || 'ZAR'))} is still to pay on invoice ${esc(invoice.number)}.` : invoice.status === 'paid' ? 'We will be in touch about the refund.' : `Nothing more is owed on invoice ${esc(invoice.number)}.`}</p>
      <p style="margin:20px 0 0;font-size:15px">Thank you,<br>${esc(issuer)}</p>
      ${f.email || f.phone ? `<p style="margin:6px 0 0;font-size:13px;color:#666">${[f.email, f.phone].filter(Boolean).map(esc).join(' &middot; ')}</p>` : ''}
      ${footer ? `<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #eee;font-size:11px;color:#999">${footer}</p>` : ''}
    </div>`
  return { subject: `${title} ${note.number} from ${fromName}`, html, fromName }
}

/** Email a credit note to the invoice's client, with a copy to the reseller. */
export async function sendCreditNote(db: any, reseller: Reseller, id: string): Promise<{ ok: true; to: string } | Fail> {
  const blocked = writable(reseller)
  if (blocked) return blocked
  const { data: note } = await db.from('reseller_credit_notes').select('*').eq('id', id).eq('reseller_id', reseller.id).maybeSingle()
  if (!note) return fail('That credit note is not one of yours.', 404)
  const { data: invoice } = await db.from('reseller_client_invoices').select('*').eq('id', note.invoice_id).eq('reseller_id', reseller.id).maybeSingle()
  if (!invoice) return fail('The invoice for that credit note is missing.', 404)
  const key = process.env.RESEND_API_KEY
  if (!key) return fail('Email is not configured.', 503)
  const to = String(note.to_snapshot?.email || invoice.to_snapshot?.email || '').trim()
  if (!isEmail(to)) return fail('This client has no email address.')
  const withCopies = await withCc(db, invoice)
  const ccList = (cleanEmailList(withCopies.billing_cc || '') || []).filter(c => c !== to)
  const replyTo = isEmail(note.from_snapshot?.email) ? note.from_snapshot.email : null
  const view = await creditDocView(note, invoice)
  let pdf: Buffer
  try { pdf = await renderDocumentPdf(view) } catch (e: any) { return fail(`Could not make the PDF: ${e?.message || 'unknown error'}`, 500) }
  const { subject, html, fromName } = creditNoteEmail(note, invoice)
  const { error } = await new Resend(key).emails.send({
    from: `${fromName} <${INVOICE_SENDER}>`,
    to,
    ...(ccList.length ? { cc: ccList } : {}),
    ...(replyTo ? { replyTo, bcc: [replyTo] } : {}),
    subject, html,
    attachments: [{ filename: pdfFilename(view), content: pdf.toString('base64') }],
  })
  const at = new Date().toISOString()
  if (error) {
    await db.from('reseller_credit_notes').update({ send_error: error.message || 'not sent' }).eq('id', note.id)
    return fail(`The email did not send: ${error.message || 'unknown error'}`, 502)
  }
  await db.from('reseller_credit_notes').update({ sent_at: at, sent_to: to, send_error: null }).eq('id', note.id)
  return { ok: true, to }
}

// ── What the reseller's page shows ──────────────────────────────────────────

export async function invoicingOverview(db: any, reseller: Reseller) {
  const profile = await getProfile(db, reseller.id)
  if (profile === 'off') return { ready: false as const }
  const [clients, billing, invoices] = await Promise.all([
    listResellerClients(db, reseller.id),
    db.from('reseller_client_billing').select('*').eq('reseller_id', reseller.id),
    db.from('reseller_client_invoices').select('*').eq('reseller_id', reseller.id).order('created_at', { ascending: false }).limit(300),
  ])
  const today = sastDate()
  const billingRows = billing.data || []
  // Credit notes, grouped by invoice. Empty before migration 113.
  const { data: notes } = await db.from('reseller_credit_notes')
    .select('id, invoice_id, number, reason, total_cents, issued_at, sent_at, send_error')
    .eq('reseller_id', reseller.id).order('issued_at', { ascending: true })
  const creditsByInvoice = new Map<string, any[]>()
  for (const n of notes || []) {
    const list = creditsByInvoice.get(n.invoice_id) || []
    list.push({ id: n.id, number: n.number, reason: n.reason, totalCents: n.total_cents, issuedAt: n.issued_at, sentAt: n.sent_at, sendError: n.send_error })
    creditsByInvoice.set(n.invoice_id, list)
  }
  return {
    ready: true as const,
    today,
    profile,
    // No saved details yet: shown, and saving falls back if migration 112 is missing.
    remindersReady: profile ? 'reminders_on' in profile : true,
    creditsReady: profile ? 'credit_prefix' in profile : false,
    // The badge switch (migration 114), and the level whose badge it is, so
    // the page can show it. The switch is left out of the level here.
    badgeReady: profile ? 'show_badge' in profile : true,
    badgeLevel: await levelNow(db, reseller.id),
    gaps: profileGaps(profile),
    clients: clients.filter(c => !c.offBill).map(c => {
      const b = billingRows.find((r: any) => r.client_kind === c.kind && r.client_id === c.id) || null
      return {
        id: c.id, kind: c.kind, name: c.name, seats: c.seats, state: c.state, email: c.ownerEmail, term: c.term,
        billing: b && {
          id: b.id, billToName: b.bill_to_name, billToEmail: b.bill_to_email, ccEmails: b.cc_emails,
          contactPerson: b.contact_person, address: b.address, vatNumber: b.vat_number, description: b.description,
          unitPriceCents: b.unit_price_cents, term: b.term, invoiceDay: b.invoice_day,
          nextInvoiceOn: b.next_invoice_on, autoSend: b.auto_send, active: b.active,
        },
      }
    }),
    invoices: (invoices.data || []).map((i: any) => ({
      id: i.id, number: i.number, status: i.status, display: displayStatus(i, today),
      clientName: i.to_snapshot?.name || 'Client', totalCents: i.total_cents, issuedAt: i.issued_at, dueAt: i.due_at,
      periodStart: i.period_start, periodEnd: i.period_end, sentAt: i.sent_at, sendError: i.send_error,
      scheduled: !!i.period_start,
      // Null before migration 112.
      reminderStage: typeof i.reminder_stage === 'number' ? i.reminder_stage : null,
      lastRemindedAt: i.last_reminded_at || null,
      // Credit notes (migration 113). creditable is what can still be credited.
      creditedCents: Number(i.credited_cents) || 0,
      creditableCents: creditable(i),
      outstandingCents: outstandingCents(i),
      credits: creditsByInvoice.get(i.id) || [],
      nextReminderOn: i.status === 'sent' && i.due_at && typeof i.reminder_stage === 'number' && i.reminder_stage < REMINDER_LADDER.length
        ? addDays(i.due_at, REMINDER_LADDER[i.reminder_stage]) : null,
    })),
  }
}

/** A sample invoice on the reseller's current details, to check the look. */
export async function previewView(db: any, reseller: Reseller, profile: Profile | null): Promise<DocView> {
  const p: Profile = profile || {
    reseller_id: reseller.id, legal_name: reseller.name, trading_name: null, reg_number: null, vat_number: null, vat_rate_bp: 1500,
    email: reseller.email, phone: reseller.phone, address: null, website: null, logo_url: null, accent: null,
    bank_name: null, account_name: null, account_number: null, branch_code: null, account_type: null,
    payment_terms_days: 7, invoice_prefix: 'INV', next_invoice_number: 1001, footer_note: null,
  }
  const today = sastDate()
  const line = scheduledLine({ description: 'Digital business cards', unitPriceCents: 8900, term: 'monthly' }, 5, periodFor('monthly', today).label)
  const totals = invoiceTotals([line], { vatNumber: p.vat_number, vatRateBp: p.vat_rate_bp })
  return docViewFor({
    number: `${p.invoice_prefix}-${p.next_invoice_number}`, issued_at: new Date().toISOString(), due_at: dueDate(today, p.payment_terms_days),
    subtotal_cents: totals.subtotalCents, vat_rate_bp: totals.vatRateBp, vat_cents: totals.vatCents, total_cents: totals.totalCents,
    lines: totals.lines, ...snapshots(p, await badgeNow(db, reseller.id, p)),
    to_snapshot: { name: 'Example Client (Pty) Ltd', contactPerson: 'Accounts', email: 'accounts@example.co.za', address: '1 Example Street, Johannesburg' },
    notes: 'This is a preview. It shows your details as your clients will see them.',
  })
}

export { getProfile as getResellerBillingProfile }
