// Resellers invoice their own clients (Andre, 2026-12-08).
//
// WHAT THIS PROTECTS:
//   1. The dates. Monthly on the reseller's day (1st to 28th) for that calendar
//      month; yearly on the anniversary for twelve months; South African days;
//      a missed run catches up without invoicing a period twice; a paused
//      client is skipped, a cancelled one stops.
//   2. The money. The reseller's own price per card times the cards on the day;
//      VAT only when the reseller gave a VAT number.
//   3. It comes from the reseller, not Cardtly. The PDF is white-label (no
//      Cardtly tagline, gradient, QR or logo) and the email names only the
//      reseller, from its company name, with replies and a copy to it.
//   4. Scoped to the reseller. Every reseller-facing read and write is tied to
//      the reseller the login runs; an admin preview only reads; the tables
//      are closed to the browser.
//   5. Numbers are never reused: taken in one statement, only for an invoice
//      that has none, and a numbered invoice can be cancelled but not deleted.
//   6. The level badge (Andre, 2026-12-08): from Bronze up, bottom-right on
//      every page, kept on the document as issued, only as a data URI, and
//      only when the reseller answered yes.
//
// Run: node scripts/check-reseller-invoicing.mjs

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let fail = 0
const bad = (msg) => { console.error(`  FAIL ${msg}`); fail++ }
const read = (p) => { try { return readFileSync(p, 'utf8').replace(/\r/g, '') } catch { return '' } }
const eq = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`) }
const has = (src, re, what) => { if (!re.test(src)) bad(what) }

// ── Compile the rules (ES modules) and the PDF layout (CommonJS) ────────────
const out = mkdtempSync(join(tmpdir(), 'reseller-invoicing-'))
const outPdf = mkdtempSync(join(tmpdir(), 'reseller-invoicing-pdf-'))
let R, D
try {
  execFileSync(process.execPath,
    ['node_modules/typescript/bin/tsc', 'lib/reseller-invoicing-rules.ts', 'lib/billing-docs.ts', 'lib/reseller-levels.ts', '--outDir', out,
     '--module', 'es2020', '--target', 'es2020', '--moduleResolution', 'node', '--skipLibCheck'], { stdio: 'pipe' })
  for (const f of readdirSync(out).filter(f => f.endsWith('.js'))) {
    writeFileSync(join(out, f), readFileSync(join(out, f), 'utf8').replace(/from '(\.\/[^']+)'/g, "from '$1.mjs'"))
    renameSync(join(out, f), join(out, f.replace(/\.js$/, '.mjs')))
  }
  R = await import(pathToFileURL(join(out, 'reseller-invoicing-rules.mjs')).href)
  execFileSync(process.execPath,
    ['node_modules/typescript/bin/tsc', 'lib/pdf/invoice-document.ts', '--outDir', outPdf,
     '--module', 'commonjs', '--target', 'es2020', '--moduleResolution', 'node', '--skipLibCheck', '--esModuleInterop'], { stdio: 'pipe' })
  D = await import(pathToFileURL(join(outPdf, 'pdf', 'invoice-document.js')).href)
} catch (e) {
  console.error('check-reseller-invoicing: could not compile')
  console.error(String(e.stdout || e.message).slice(0, 800))
  process.exit(1)
} finally {
  try { rmSync(out, { recursive: true, force: true }) } catch {}
}

// ── 1. Dates ────────────────────────────────────────────────────────────────
eq(R.sastDate(new Date('2026-11-30T22:30:00Z')), '2026-12-01', '00:30 SAST on the 1st is the 1st')
eq(R.sastDate(new Date('2026-11-30T21:30:00Z')), '2026-11-30', '23:30 SAST on the 30th is still the 30th')
eq(R.periodFor('monthly', '2026-12-15'), { start: '2026-12-01', end: '2026-12-31', label: 'December 2026' }, 'a monthly invoice covers its calendar month')
eq(R.periodFor('monthly', '2028-02-01').end, '2028-02-29', 'February in a leap year')
eq(R.periodFor('yearly', '2026-12-08'), { start: '2026-12-08', end: '2027-12-07', label: '8 December 2026 to 7 December 2027' }, 'a yearly invoice covers twelve months')
eq(R.nextIssueDate('monthly', '2026-12-01', 1), '2027-01-01', 'monthly on the 1st moves to the next 1st, across a year')
eq(R.nextIssueDate('monthly', '2027-01-28', 28), '2027-02-28', 'the 28th exists in February')
eq(R.nextIssueDate('yearly', '2026-12-08', 1), '2027-12-08', 'yearly moves a year on')
eq(R.nextIssueDate('yearly', '2028-02-29', 1), '2029-02-28', 'a year after 29 February is 28 February')
eq(R.defaultFirstIssue('monthly', '2026-12-08', 1), '2027-01-01', 'the 1st has passed, so the first invoice is next month')
eq(R.defaultFirstIssue('monthly', '2026-12-08', 15), '2026-12-15', 'the 15th is still to come this month')
eq(R.defaultFirstIssue('monthly', '2026-12-08', 8), '2026-12-08', 'today is the invoice day')
eq(R.defaultFirstIssue('yearly', '2026-12-08', 1), '2026-12-08', 'a yearly client starts today')
eq(R.dueDate('2026-12-01', 7), '2026-12-08', 'due seven days after issue')

// The planner: catch up, never twice, paused skipped, cancelled stops.
let p = R.plan('monthly', '2026-12-01', 1, '2026-12-01', 'live')
eq([p.invoice.map(x => x.on), p.next, p.stop], [['2026-12-01'], '2027-01-01', false], 'due today: one invoice, next month next')
p = R.plan('monthly', '2026-10-01', 1, '2026-12-08', 'live')
eq([p.invoice.map(x => x.label), p.next], [['October 2026', 'November 2026', 'December 2026'], '2027-01-01'], 'missed runs catch up, one invoice a month')
p = R.plan('monthly', '2027-01-01', 1, '2026-12-08', 'live')
eq([p.invoice.length, p.next], [0, '2027-01-01'], 'nothing is due before its date')
p = R.plan('monthly', '2026-12-01', 1, '2026-12-08', 'paused')
eq([p.invoice.length, p.skip, p.next], [0, ['December 2026'], '2027-01-01'], 'a paused client is skipped and the date moves on')
p = R.plan('monthly', '2026-12-01', 1, '2026-12-08', 'cancelled')
eq([p.invoice.length, p.stop, p.next], [0, true, null], 'a cancelled client stops being invoiced')
p = R.plan('yearly', '2026-12-08', 1, '2026-12-08', 'live')
eq([p.invoice[0]?.end, p.next], ['2027-12-07', '2027-12-08'], 'yearly: one invoice, next year next')
p = R.plan('monthly', '2020-01-01', 1, '2026-12-08', 'live')
eq(p.invoice.length, 12, 'a long gap catches up at most twelve at a time')

// ── 2. Money ────────────────────────────────────────────────────────────────
const line = R.scheduledLine({ description: 'Digital business cards', unitPriceCents: 8900, term: 'monthly' }, 5, 'December 2026')
eq(line, { description: 'Digital business cards: 5 cards, monthly, December 2026', qty: 5, unitPriceCents: 8900 }, 'the scheduled line')
let t = R.invoiceTotals([line], { vatNumber: null, vatRateBp: 1500 })
eq([t.subtotalCents, t.vatCents, t.totalCents], [44500, 0, 44500], 'not VAT registered: no VAT')
t = R.invoiceTotals([line], { vatNumber: '4123456789', vatRateBp: 1500 })
eq([t.subtotalCents, t.vatCents, t.totalCents], [44500, 6675, 51175], 'VAT registered: 15% added')
eq(R.scheduledLine({ description: '', unitPriceCents: 3500, term: 'yearly' }, 1, 'x').description, 'Digital business cards: 1 card, yearly, x', 'a Solo card is one card')
eq([R.randToCents('89'), R.randToCents('R89.50'), R.randToCents('1 200'), R.randToCents('89,5'), R.randToCents('abc'), R.randToCents('89.555'), R.randToCents('')],
  [8900, 8950, 120000, 8950, null, null, null], 'typed prices')
eq(R.cleanEmailList('a@b.co, C@D.co'), ['a@b.co', 'c@d.co'], 'copy-to addresses')
eq(R.cleanEmailList('nope'), null, 'a copy-to that is not an address is refused')
eq(R.cleanEmailList('a@b.co,b@b.co,c@b.co,d@b.co,e@b.co,f@b.co'), null, 'at most five copy-to addresses')
eq(R.displayStatus({ status: 'sent', due_at: '2026-12-01' }, '2026-12-08'), 'overdue', 'sent and past due is overdue')
eq(R.displayStatus({ status: 'paid', due_at: '2026-12-01' }, '2026-12-08'), 'paid', 'paid is never overdue')

// ── 3. From the reseller, not Cardtly ───────────────────────────────────────
const view = {
  kind: 'invoice', number: 'INV-1001', issuedAt: '2026-12-08T07:00:00Z', dueAt: '2026-12-15', currency: 'ZAR',
  subtotalCents: 44500, vatRateBp: 0, vatCents: 0, totalCents: 44500,
  lines: [{ ...line, lineTotalCents: 44500 }],
  from: { legalName: 'Spark Marketing (Pty) Ltd', email: 'accounts@spark.example' },
  to: { name: 'Acme' },
}
const plain = JSON.stringify(D.invoiceDocument({ ...view, stationery: { qr: 'data:x', swoosh: 'data:y' } }))
const white = JSON.stringify(D.invoiceDocument({ ...view, whiteLabel: { accent: '#ff0066' }, stationery: { qr: null, swoosh: null } }))
if (!/YOUR ESSENCE/.test(plain) || !/cardtlyRule/.test(plain)) bad('the check could not find Cardtly\'s own marks on a Cardtly invoice; it is testing the wrong thing')
if (/YOUR ESSENCE/.test(white)) bad('a reseller\'s invoice carries Cardtly\'s tagline')
if (/cardtlyRule/.test(white)) bad('a reseller\'s invoice carries Cardtly\'s gradient rule')
if (/SCAN TO SAVE/.test(white)) bad('a reseller\'s invoice carries Cardtly\'s QR caption')
if (/cardtly/i.test(white.replace(/cardtlyRule/g, ''))) bad('a reseller\'s invoice mentions Cardtly somewhere')
if (!/#ff0066/.test(white)) bad('a reseller\'s invoice should draw its rule in the reseller\'s colour')

// ── 6. The level badge (Andre, 2026-12-08) ──────────────────────────────────
eq(R.invoiceBadge('starter', true), null, 'no badge at Starter: it goes on from Bronze, like the listing')
eq(R.invoiceBadge('bronze', true), 'bronze', 'a Bronze reseller has the Bronze badge')
eq(R.invoiceBadge('platinum', undefined), 'platinum', 'the badge is on until the reseller says no')
eq(R.invoiceBadge('gold', false), null, 'a reseller who said no gets no badge')
eq(R.invoiceBadge('nonsense', true), null, 'an unknown level draws nothing')
eq(R.invoiceBadge(null, true), null, 'no level, no badge')
{
  const findSrc = (node, src) => {
    if (!node || typeof node !== 'object') return null
    // A PDF node: { type, style, props: { src, fixed }, children } (lib/pdf/nodes).
    if (node.props && node.props.src === src) return node
    for (const v of Object.values(node)) { const f = findSrc(v, src); if (f) return f }
    return null
  }
  const tree = (whiteLabel) => JSON.parse(JSON.stringify(D.invoiceDocument({ ...view, whiteLabel, stationery: { qr: null, swoosh: null } })))
  const BADGE = 'data:image/png;base64,iVBORw0KGgo='
  const node = findSrc(tree({ accent: '#ff0066', badge: BADGE }), BADGE)
  if (!node) bad('a reseller\'s invoice with a badge does not draw it')
  else {
    const st = node.style || {}
    if (node.props.fixed !== true) bad('the badge must be on every page (fixed)')
    if (st.position !== 'absolute' || typeof st.right !== 'number' || typeof st.bottom !== 'number') bad('the badge must be placed in the bottom-right corner')
    else {
      if (st.right > 60) bad('the badge must sit in the right-hand corner')
      if (st.bottom + st.height > 64) bad('the badge must stay inside the page\'s 64pt bottom padding, or it can land on a line item')
      if (st.right + st.width > 110) bad('the badge must stay clear of the footer line, which stops 110pt from the right edge')
    }
  }
  // Only a data URI is drawn: an address would put cardtly.com in the PDF.
  const url = 'https://www.cardtly.com/badges/reseller-bronze.png'
  if (findSrc(tree({ badge: url }), url)) bad('a badge given as an address must not be drawn')
}
const lib0 = read('lib/reseller-invoicing.ts')
// Looked up before a number is taken (or a credit claimed), and kept.
has(lib0, /if \(inv\.number\) return inv\n[^\n]*\n  const badge = await badgeNow\(db, inv\.reseller_id, profile\)\n[\s\S]{0,300}rpc\('reseller_next_invoice_number'[\s\S]{0,700}\.\.\.snapshots\(profile, badge\)/, 'an invoice must look the badge up before taking a number, and keep it')
has(lib0, /const badge = await badgeNow\(db, reseller\.id, profile\)[\s\S]{0,2500}\/\/ 1\. Claim the amount[\s\S]{0,1500}from_snapshot: snapshots\(profile, badge\)\.from_snapshot/, 'a credit note must look the badge up before claiming or numbering, and keep it')
has(lib0, /headerStyle: cleanHeaderStyle\(profile\.header_style\),\s*badge,/, 'the badge goes in the issuer snapshot')
has(lib0, /badge: await badgeForPdf\(f\.badge\)/, 'reseller documents must draw the badge kept on them, not today\'s')
has(lib0, /const uri = `data:image\/png;base64,\$\{png\.toString\('base64'\)\}`/, 'the badge must reach the PDF as a data URI')
has(lib0, /if \(profile\?\.show_badge === false\) return null/, 'a reseller who said no must get no badge')
has(lib0, /show_badge: input\.show_badge !== false/, 'the reseller\'s answer must be saved')
has(lib0, /for \(const later of \['reminders_on', 'header_style', 'show_badge'\]\)/, 'saving must still work before migration 114')
{
  const ui = read('components/reseller/ResellerInvoicing.tsx')
  has(ui, /Would you like your reseller badge on your invoices\?/, 'the reseller must be asked whether they want the badge')
  has(ui, /show_badge: showBadge/, 'the answer must be sent when the details are saved')
  const cfg = read('next.config.js')
  has(cfg, /'\/api\/reseller\/\*\*': \[[^\]]*'\.\/public\/badges\/reseller-\*\.png'/, 'the badges must travel with the reseller PDF routes')
  has(cfg, /'\/api\/cron\/trial-reminders': \[[^\]]*'\.\/public\/badges\/reseller-\*\.png'/, 'the badges must travel with the daily run that sends invoices')
  has(read('supabase/migrations/114_reseller_invoice_badge.sql'), /add column if not exists show_badge boolean not null default true;/, '114 must add show_badge, on by default')
}

const render = read('lib/pdf/render.ts')
has(render, /if \(d\.whiteLabel\) return renderPdfTree\(invoiceDocument\(\{ \.\.\.d, stationery: \{ qr: null, swoosh: null \} \}\)\)/, 'render must give a white-label invoice no Cardtly logo or stationery')
has(render, /if \(d\.whiteLabel\) return `\$\{kind\}-\$\{d\.number \|\| 'DRAFT'\}\.pdf`/, 'a reseller\'s PDF must not be named Cardtly-Invoice')

const lib = read('lib/reseller-invoicing.ts')
has(lib, /async function issuerForPdf[\s\S]{0,900}whiteLabel: \{\s*accent: f\.accent \|\| null,/, 'every reseller document must render white-label')
const docFns = (lib.match(/export async function (docViewFor|creditDocView)[\s\S]*?\n\}/g) || [])
if (docFns.length !== 2) bad('could not find docViewFor and creditDocView')
for (const fn of docFns) if (!/\.\.\.\(await issuerForPdf\(f\)\)/.test(fn)) bad('every reseller PDF (invoice and credit note) must take its header from issuerForPdf, white-label')
has(lib, /from: `\$\{fromName\} <\$\{INVOICE_SENDER\}>`/, 'the email must be From the reseller\'s company name')
has(lib, /\.\.\.\(replyTo \? \{ replyTo, bcc: \[replyTo\] \} : \{\}\)/, 'replies must go to the reseller, with a copy to it')
for (const name of ['resellerInvoiceEmail', 'creditNoteEmail', 'emailHeader']) {
  const fn = (lib.match(new RegExp(`(export )?function ${name}[\\s\\S]*?\\n\\}`)) || [''])[0]
  if (!fn) bad(`could not find ${name}`)
  else if (/cardtly/i.test(fn.replace(/\/\/.*$/gm, ''))) bad(`${name}: an email to a reseller's client must not mention Cardtly`)
}
if (/BILLING_CC|hello@cardtly\.com/.test(lib)) bad('a reseller\'s invoices must not be copied to Cardtly\'s billing mailbox')

// ── 4. Scoped to the reseller ───────────────────────────────────────────────
has(lib, /async function ownInvoice[\s\S]{0,300}\.eq\('id', id\)\.eq\('reseller_id', reseller\.id\)/, 'an invoice is only ever found among the reseller\'s own')
has(lib, /export async function stopClientBilling[\s\S]{0,400}\.eq\('id', billingId\)\.eq\('reseller_id', reseller\.id\)/, 'stopping billing must be scoped to the reseller')
has(lib, /export async function createOneOff[\s\S]{0,700}\.eq\('id', String\(input\.billing_id \|\| ''\)\)\.eq\('reseller_id', reseller\.id\)/, 'a one-off invoice must be for one of the reseller\'s own clients')
has(lib, /from\('organizations'\)\.select\('\*'\)\.eq\('id', clientId\)\.eq\('reseller_id', resellerId\)/, 'a team client must be the reseller\'s')
has(lib, /from\('reseller_solo_clients'\)\.select\('\*'\)\.eq\('id', clientId\)\.eq\('reseller_id', resellerId\)/, 'a Solo client must be the reseller\'s')
for (const fn of ['saveProfile', 'saveLogo', 'saveClientBilling', 'stopClientBilling', 'sendInvoice', 'setInvoiceStatus', 'createOneOff']) {
  has(lib, new RegExp(`export async function ${fn}[\\s\\S]{0,250}?const blocked = writable\\(reseller\\)`), `${fn} must refuse while the reseller is on hold or ended`)
}
const route = read('app/api/reseller/invoicing/route.ts')
const post = route.slice(route.indexOf('export async function POST'))
has(post, /const gate = await requireReseller\(\)/, 'invoicing writes must go through requireReseller')
if (/searchParams|resellerViewer/.test(post)) bad('invoicing POST must never read ?as=: a preview cannot write')
has(read('app/api/reseller/invoicing/pdf/route.ts'), /\.eq\('id', String\(url\.searchParams\.get\('id'\) \|\| ''\)\)\.eq\('reseller_id', reseller\.id\)/, 'a PDF is only served for the reseller\'s own invoice')
has(read('app/api/reseller/invoicing/logo/route.ts'), /const gate = await requireReseller\(\)/, 'the logo upload must be the reseller\'s own login')
has(lib, /bytes\[0\] === 0x89 && bytes\[1\] === 0x50/, 'the logo must be checked by its bytes (PNG)')
// The logo: up to 2 MB in, shrunk and recompressed before it is stored, and
// only ever stored as PNG or JPEG, which are what the PDF can draw.
has(lib, /export const MAX_LOGO_UPLOAD_BYTES = 2 \* 1024 \* 1024/, 'logos may be up to 2 MB')
has(lib, /bytes\.length > MAX_LOGO_UPLOAD_BYTES/, 'the logo upload size must be capped at 2 MB')
has(read('app/api/reseller/invoicing/logo/route.ts'), /file\.size > MAX_LOGO_UPLOAD_BYTES/, 'the logo route must refuse over 2 MB before reading it')
has(lib, /const small = await compressLogo\(bytes\)[\s\S]{0,300}upload\(path, small\.bytes/, 'the logo must be compressed before it is stored, and only the compressed copy stored')
has(lib, /resize\(\{ width: LOGO_MAX_PX, height: LOGO_MAX_PX, fit: 'inside', withoutEnlargement: true \}\)/, 'the logo must be shrunk, never enlarged')
has(lib, /meta\.hasAlpha\s*\?\s*\{ bytes: await resized\.png\(/, 'a logo with transparency must stay a PNG')
has(lib, /\.jpeg\(\{ quality: 85, mozjpeg: true \}\)/, 'a logo without transparency must be stored as a compressed JPEG')
if (/upload\(path, bytes/.test(lib)) bad('the uncompressed upload must never be stored')

// ── Payment reminders ───────────────────────────────────────────────────────
eq(R.REMINDER_LADDER, [3, 14, 30], 'the reminder ladder matches Cardtly\'s own (3, 14, 30 days)')
eq(R.daysBetween('2026-12-01', '2026-12-08'), 7, 'days between')
const rd = (status, due, stage, today) => R.reminderDue({ status, due_at: due, reminder_stage: stage }, today)
eq(rd('sent', '2026-12-01', 0, '2026-12-03'), 0, 'two days late: no reminder yet')
eq(rd('sent', '2026-12-01', 0, '2026-12-04'), 1, 'three days late: the first reminder')
eq(rd('sent', '2026-12-01', 1, '2026-12-04'), 0, 'the first reminder is never sent twice')
eq(rd('sent', '2026-12-01', 1, '2026-12-15'), 2, 'fourteen days late: the second')
eq(rd('sent', '2026-12-01', 0, '2026-12-20'), 2, 'reminders switched on late: one reminder, at the latest rung, not two')
eq(rd('sent', '2026-12-01', 2, '2026-12-31'), 3, 'thirty days late: the final reminder')
eq(rd('sent', '2026-12-01', 3, '2027-03-01'), 0, 'nothing after the final reminder')
eq(rd('paid', '2026-12-01', 0, '2026-12-20'), 0, 'a paid invoice is never chased')
eq(rd('cancelled', '2026-12-01', 0, '2026-12-20'), 0, 'a cancelled invoice is never chased')
eq(rd('draft', '2026-12-01', 0, '2026-12-20'), 0, 'an unsent invoice is never chased')
eq([R.isFinalReminder(2), R.isFinalReminder(3)], [false, true], 'the third reminder is the final one')
has(lib, /\.update\(\{ reminder_stage: stage, last_reminded_at: at, updated_at: at \}\)\s*\.eq\('id', inv\.id\)\.eq\('reminder_stage', from\)\.eq\('status', 'sent'\)/, 'a reminder must claim its stage compare-and-set, and only on an unpaid invoice, before it sends')
has(lib, /if \('error' in sent\) \{\s*await db\.from\('reseller_client_invoices'\)\.update\(\{ reminder_stage: from/, 'a reminder that failed to send must give its stage back')
has(lib, /if \(!r \|\| r\.status === 'ended' \|\| !p \|\| p\.reminders_on === false\) continue/, 'reminders must respect the reseller\'s switch, and stop for an ended reseller')
has(lib, /If you have already paid, thank you, and please ignore this reminder\./, 'a reminder must tell a client who has paid to ignore it')
has(lib, /if \(reminder\) return error \?/, 'a reminder must not overwrite the invoice\'s own sent record')
has(read('app/api/cron/trial-reminders/route.ts'), /reminders: await runResellerReminders\(admin\)/, 'the daily run must send reseller reminders')
has(route, /case 'remind':\s*return reply\(await remindNow\(db, reseller, String\(body\.invoice_id \|\| ''\)\)\)/, 'the reseller can send a reminder by hand')
has(lib, /export async function remindNow[\s\S]{0,200}const blocked = writable\(reseller\)[\s\S]{0,120}const inv = await ownInvoice\(db, reseller, id\)/, 'a manual reminder is the reseller\'s own invoice, refused while on hold')
// ── The top of the invoice, and the logo's size ─────────────────────────────
eq(R.headerParts('both', true), { logo: true, name: true }, 'logo and name')
eq(R.headerParts('logo', true), { logo: true, name: false }, 'logo only')
eq(R.headerParts('name', true), { logo: false, name: true }, 'name only')
eq(R.headerParts('logo', false), { logo: false, name: true }, 'logo only with no logo still shows the name')
eq(R.headerParts('nonsense', true), { logo: true, name: true }, 'an unknown choice is logo and name')
eq(R.logoBox(1600, 400, 'both'), { width: 150, height: 37.5 }, 'a wide logo beside the name keeps its shape')
eq(R.logoBox(1600, 400, 'logo'), { width: 210, height: 52.5 }, 'a wide logo alone is drawn larger, same shape')
eq(R.logoBox(800, 800, 'both'), { width: 52, height: 52 }, 'a square logo beside the name')
eq(R.logoBox(300, 900, 'logo'), { width: 24, height: 72 }, 'a tall logo keeps its shape')
eq(R.logoBox(0, 100, 'both'), null, 'no size, no box')
{
  const base = { ...view, from: { ...view.from, tradingName: 'BrandHeader', logoUrl: 'data:image/png;base64,iVBORw0KGgo=' } }
  const logoOnly = JSON.stringify(D.invoiceDocument({ ...base, whiteLabel: { showLogo: true, showName: false, logoBox: { width: 210, height: 52.5 } }, stationery: { qr: null, swoosh: null } }))
  const nameOnly = JSON.stringify(D.invoiceDocument({ ...base, whiteLabel: { showLogo: false, showName: true }, stationery: { qr: null, swoosh: null } }))
  if (/BrandHeader/.test(logoOnly)) bad('"Logo only" must leave the typed name out of the header')
  if (!/"width":210/.test(logoOnly) || !/"height":52\.5/.test(logoOnly)) bad('the logo must be drawn at the size worked out for its shape')
  if (!/BrandHeader/.test(nameOnly)) bad('"Name only" must show the name')
  if (/iVBORw0KGgo/.test(nameOnly)) bad('"Name only" must leave the logo out')
}
has(lib, /const img = sharp\(await trimmedLogo\(bytes\)/, 'an uploaded logo must have its empty border trimmed before it is stored')
has(lib, /const trimmed = await trimmedLogo\(buf\)/, 'a logo must be trimmed when the PDF is drawn too, for logos uploaded before trimming')
has(lib, /header_style: cleanHeaderStyle\(input\.header_style\)/, 'the header choice must be saved')
has(lib, /headerStyle: cleanHeaderStyle\(profile\.header_style\)/, 'the header choice must be snapshotted on each invoice')

// ── Credit notes ────────────────────────────────────────────────────────────
eq(R.creditable({ status: 'sent', number: 'INV-1', total_cents: 51175, credited_cents: 0 }), 51175, 'an untouched invoice can be credited in full')
eq(R.creditable({ status: 'paid', number: 'INV-1', total_cents: 51175, credited_cents: 11500 }), 39675, 'what is left after a credit')
eq(R.creditable({ status: 'draft', number: null, total_cents: 51175, credited_cents: 0 }), 0, 'a draft without a number cannot be credited')
eq(R.creditable({ status: 'cancelled', number: 'INV-1', total_cents: 51175, credited_cents: 0 }), 0, 'a cancelled invoice cannot be credited')
eq(R.outstandingCents({ status: 'sent', total_cents: 51175, credited_cents: 11500 }), 39675, 'still to pay after a credit')
eq(R.outstandingCents({ status: 'credited', total_cents: 51175, credited_cents: 51175 }), 0, 'nothing to pay once fully credited')
const ct = R.creditTotals(11500, 1500, 'x')
eq([ct.subtotalCents, ct.vatCents, ct.totalCents], [10000, 1500, 11500], 'a R115 credit at 15% VAT is R100 plus R15')
eq(R.creditTotals(5000, 0, 'x').totalCents, 5000, 'no VAT, no VAT')
eq(R.reminderDue({ status: 'sent', due_at: '2026-12-01', reminder_stage: 0, total_cents: 1000, credited_cents: 1000 }, '2026-12-20'), 0, 'a fully credited invoice is never chased')
eq(R.reminderDue({ status: 'sent', due_at: '2026-12-01', reminder_stage: 0, total_cents: 1000, credited_cents: 400 }, '2026-12-20'), 2, 'a part-credited invoice is still chased')
eq(R.displayStatus({ status: 'credited', due_at: '2026-12-01' }, '2026-12-20'), 'credited', 'credited is shown as credited, never overdue')
const issueFn = (lib.match(/export async function issueCreditNote[\s\S]*?\n\}/) || [''])[0]
if (!issueFn) bad('could not find issueCreditNote')
else {
  has(issueFn, /const blocked = writable\(reseller\)[\s\S]{0,100}const inv = await ownInvoice\(db, reseller,/, 'a credit note is on the reseller\'s own invoice, refused while on hold')
  const claimAt = issueFn.search(/\.eq\('credited_cents', already\)/)
  const numberAt = issueFn.indexOf("rpc('reseller_next_credit_number'")
  const writeAt = issueFn.indexOf(".from('reseller_credit_notes').insert(")
  if (claimAt < 0) bad('a credit must be claimed on the invoice compare-and-set on what had been credited')
  if (!(claimAt < numberAt && numberAt < writeAt)) bad('a credit must be claimed before it is numbered, and numbered before it is written')
  has(issueFn, /if \(money\.totalCents > left\) return fail/, 'a credit note can never take an invoice below zero')
  has(issueFn, /if \(nErr \|\| !number\) \{ await giveBack\(\)/, 'a failed numbering must give the claim back')
  has(issueFn, /if \(wErr \|\| !note\) \{ await giveBack\(\)/, 'a failed write must give the claim back')
  has(issueFn, /update\(\{ status: 'credited'/, 'a fully credited invoice must be marked credited')
  has(issueFn, /if \(!reason\) return fail/, 'a credit note needs a reason')
}
has(lib, /if \(\(Number\(inv\.credited_cents\) \|\| 0\) > 0\) return fail\('This invoice has a credit note against it/, 'an invoice with a credit note cannot be cancelled')
has(lib, /export async function sendCreditNote[\s\S]{0,300}\.eq\('id', id\)\.eq\('reseller_id', reseller\.id\)/, 'a credit note is only sent for the reseller\'s own')
has(lib, /\/\/ Nobody pays a credit note\.\s*bank: null,/, 'a credit note carries no banking block')
has(read('app/api/reseller/invoicing/pdf/route.ts'), /from\('reseller_credit_notes'\)\.select\('\*'\)\s*\.eq\('id', String\(url\.searchParams\.get\('credit'\) \|\| ''\)\)\.eq\('reseller_id', reseller\.id\)/, 'a credit note PDF is only served for the reseller\'s own')
has(route, /case 'credit':\s*return reply\(await issueCreditNote\(db, reseller, body\.credit \|\| \{\}, user\.id\)\)/, 'the reseller can issue a credit note')
const mig113 = read('supabase/migrations/113_reseller_credit_notes.sql')
has(mig113, /alter table public\.reseller_credit_notes enable row level security;/, 'RLS on reseller_credit_notes')
has(mig113, /grant select, insert, update, delete on public\.reseller_credit_notes to service_role;/, 'reseller_credit_notes is for the service role')
if (/reseller_credit_notes to (anon|authenticated)/.test(mig113)) bad('reseller_credit_notes must not be granted to the browser')
has(mig113, /revoke all on function public\.reseller_next_credit_number\(uuid\) from public, anon, authenticated;/, 'the credit numbering function must be closed to the browser')
has(mig113, /references public\.reseller_client_invoices\(id\) on delete restrict/, 'an invoice with a credit note against it can never be deleted')
has(mig113, /check \(status in \('draft', 'sent', 'paid', 'cancelled', 'credited'\)\)/, 'invoices can be credited')
has(mig113, /header_style text not null default 'both' check \(header_style in \('both', 'logo', 'name'\)\)/, 'migration 113 must add the header choice')

const mig112 = read('supabase/migrations/112_reseller_invoice_reminders.sql')
has(mig112, /reminder_stage smallint not null default 0 check \(reminder_stage between 0 and 3\)/, 'migration 112 must add reminder_stage')

const mig = read('supabase/migrations/111_reseller_invoicing.sql')
for (const t of ['reseller_billing_profiles', 'reseller_client_billing', 'reseller_client_invoices']) {
  has(mig, new RegExp(`alter table public\\.${t} enable row level security;`), `RLS on ${t}`)
  has(mig, new RegExp(`grant select, insert, update, delete on public\\.${t} to service_role;`), `${t} is for the service role`)
  if (new RegExp(`${t} to (anon|authenticated)`).test(mig)) bad(`${t} must not be granted to the browser`)
}
has(mig, /revoke all on function public\.reseller_next_invoice_number\(uuid\) from public, anon, authenticated;/, 'the numbering function must be closed to the browser')
has(mig, /unique \(billing_id, period_start\)/, 'a scheduled period must be invoiced once')
has(mig, /unique \(reseller_id, number\)/, 'an invoice number is used once per reseller')

// ── 5. Numbers ──────────────────────────────────────────────────────────────
has(lib, /rpc\('reseller_next_invoice_number', \{ p_reseller: inv\.reseller_id \}\)/, 'numbers come from the one-statement counter')
has(lib, /\.eq\('id', inv\.id\)\.is\('number', null\)/, 'a number is only given to an invoice that has none')
has(lib, /if \(inv\.number\) return fail\('An invoice with a number stays on record/, 'a numbered invoice cannot be deleted')
has(lib, /if \(error\?\.code === '23505'\) continue/, 'an already-invoiced period is passed over, not billed again')

// ── Wiring ──────────────────────────────────────────────────────────────────
has(read('app/api/cron/trial-reminders/route.ts'), /clientInvoices = await runResellerInvoicing\(admin\)/, 'the daily run must send resellers\' invoices')
has(read('components/reseller/ResellerPanel.tsx'), /tab === 'billing' && <ResellerInvoicing/, 'the Reseller page must have the Invoice clients tab')
if (!/check-reseller-invoicing\.mjs/.test(read('package.json'))) bad('prebuild must run this check')
for (const f of ['lib/reseller-invoicing.ts', 'lib/reseller-invoicing-rules.ts', 'components/reseller/ResellerInvoicing.tsx', 'supabase/migrations/111_reseller_invoicing.sql', 'app/api/reseller/invoicing/route.ts',
  'supabase/migrations/114_reseller_invoice_badge.sql']) {
  if (read(f).includes(String.fromCharCode(0x2014))) bad(`${f} has an em dash`)
}

try { rmSync(outPdf, { recursive: true, force: true }) } catch {}
if (fail) {
  console.error(`check-reseller-invoicing: ${fail} problem${fail === 1 ? '' : 's'}`)
  process.exit(1)
}
console.log('check-reseller-invoicing: ok (monthly on the day, yearly on the anniversary, SAST, catch-up without doubles, paused skipped, VAT only when registered, white-label PDF and email, scoped to the reseller, numbers never reused, the badge from Bronze when the reseller says yes)')
