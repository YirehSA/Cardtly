import { NextResponse } from 'next/server'
import { requireReseller } from '@/lib/reseller'
import { resellerViewer } from '@/lib/reseller-viewer'
import {
  invoicingOverview, saveProfile, saveClientBilling, stopClientBilling, sendInvoice, setInvoiceStatus, createOneOff, remindNow,
  issueCreditNote, sendCreditNote,
} from '@/lib/reseller-invoicing'

// The reseller's invoices to its own clients (lib/reseller-invoicing). Every
// read and write is scoped to the reseller this login runs; GET alone takes an
// admin's ?as= for "View as reseller", and POST never reads it.

export const runtime = 'nodejs'

export async function GET(request: Request) {
  const gate = await resellerViewer(request)
  if ('error' in gate) return gate.error
  const overview = await invoicingOverview(gate.db, gate.reseller)
  return NextResponse.json({ ...overview, preview: gate.preview })
}

export async function POST(request: Request) {
  const gate = await requireReseller()
  if ('error' in gate) return gate.error
  const { reseller, db, user } = gate
  const body = await request.json().catch(() => ({}))
  const reply = (r: any) => 'error' in r
    ? NextResponse.json({ error: r.error }, { status: r.status || 400 })
    : NextResponse.json(r)

  switch (body.action) {
    case 'save_profile':
      return reply(await saveProfile(db, reseller, body.profile || {}))
    case 'save_billing':
      return reply(await saveClientBilling(db, reseller, body.billing || {}, user.id))
    case 'stop_billing':
      return reply(await stopClientBilling(db, reseller, String(body.billing_id || '')))
    case 'send':
      return reply(await sendInvoice(db, reseller, String(body.invoice_id || ''), body.message))
    case 'remind':
      return reply(await remindNow(db, reseller, String(body.invoice_id || '')))
    // Credit notes (migration 113).
    case 'credit':
      return reply(await issueCreditNote(db, reseller, body.credit || {}, user.id))
    case 'send_credit':
      return reply(await sendCreditNote(db, reseller, String(body.credit_id || '')))
    case 'set_status':
      return reply(await setInvoiceStatus(db, reseller, String(body.invoice_id || ''), body.to))
    case 'one_off':
      return reply(await createOneOff(db, reseller, body.invoice || {}, user.id))
    default:
      return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
  }
}
