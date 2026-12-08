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
    ['node_modules/typescript/bin/tsc', 'lib/reseller-invoicing-rules.ts', 'lib/billing-docs.ts', '--outDir', out,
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

const render = read('lib/pdf/render.ts')
has(render, /if \(d\.whiteLabel\) return renderPdfTree\(invoiceDocument\(\{ \.\.\.d, stationery: \{ qr: null, swoosh: null \} \}\)\)/, 'render must give a white-label invoice no Cardtly logo or stationery')
has(render, /if \(d\.whiteLabel\) return `\$\{kind\}-\$\{d\.number \|\| 'DRAFT'\}\.pdf`/, 'a reseller\'s PDF must not be named Cardtly-Invoice')

const lib = read('lib/reseller-invoicing.ts')
has(lib, /whiteLabel: \{ accent: f\.accent \|\| null \}/, 'every reseller invoice must render white-label')
has(lib, /from: `\$\{fromName\} <\$\{INVOICE_SENDER\}>`/, 'the email must be From the reseller\'s company name')
has(lib, /\.\.\.\(replyTo \? \{ replyTo, bcc: \[replyTo\] \} : \{\}\)/, 'replies must go to the reseller, with a copy to it')
const emailFn = (lib.match(/export function resellerInvoiceEmail[\s\S]*?\n\}/) || [''])[0]
if (!emailFn) bad('could not find resellerInvoiceEmail')
else if (/cardtly/i.test(emailFn.replace(/\/\/.*$/gm, ''))) bad('the email to a reseller\'s client must not mention Cardtly')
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
for (const f of ['lib/reseller-invoicing.ts', 'lib/reseller-invoicing-rules.ts', 'components/reseller/ResellerInvoicing.tsx', 'supabase/migrations/111_reseller_invoicing.sql', 'app/api/reseller/invoicing/route.ts']) {
  if (read(f).includes(String.fromCharCode(0x2014))) bad(`${f} has an em dash`)
}

try { rmSync(outPdf, { recursive: true, force: true }) } catch {}
if (fail) {
  console.error(`check-reseller-invoicing: ${fail} problem${fail === 1 ? '' : 's'}`)
  process.exit(1)
}
console.log('check-reseller-invoicing: ok (monthly on the day, yearly on the anniversary, SAST, catch-up without doubles, paused skipped, VAT only when registered, white-label PDF and email, scoped to the reseller, numbers never reused)')
