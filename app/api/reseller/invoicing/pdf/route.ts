import { NextResponse } from 'next/server'
import { resellerViewer } from '@/lib/reseller-viewer'
import { renderDocumentPdf, pdfFilename } from '@/lib/pdf/render'
import { docViewFor, creditDocView, getProfile, previewView } from '@/lib/reseller-invoicing'

// One of the reseller's invoices as a PDF (?id=), one of its credit notes
// (?credit=), or a sample on its current
// details (?preview=1) to check how its invoices look. Scoped to the reseller
// this login runs, or an admin's ?as= preview, which only reads.

export const runtime = 'nodejs'

export async function GET(request: Request) {
  const gate = await resellerViewer(request)
  if ('error' in gate) return gate.error
  const { db, reseller } = gate
  const url = new URL(request.url)

  let view
  if (url.searchParams.get('credit')) {
    const { data: note } = await db.from('reseller_credit_notes').select('*')
      .eq('id', String(url.searchParams.get('credit') || '')).eq('reseller_id', reseller.id).maybeSingle()
    if (!note) return NextResponse.json({ error: 'That credit note is not one of yours.' }, { status: 404 })
    const { data: inv } = await db.from('reseller_client_invoices').select('*').eq('id', note.invoice_id).eq('reseller_id', reseller.id).maybeSingle()
    if (!inv) return NextResponse.json({ error: 'The invoice for that credit note is missing.' }, { status: 404 })
    view = await creditDocView(note, inv)
  } else if (url.searchParams.get('preview')) {
    const profile = await getProfile(db, reseller.id)
    view = await previewView(db, reseller, profile === 'off' ? null : profile)
  } else {
    const { data: inv } = await db.from('reseller_client_invoices').select('*')
      .eq('id', String(url.searchParams.get('id') || '')).eq('reseller_id', reseller.id).maybeSingle()
    if (!inv) return NextResponse.json({ error: 'That invoice is not one of yours.' }, { status: 404 })
    view = await docViewFor(inv)
  }

  try {
    const pdf = await renderDocumentPdf(view)
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${pdfFilename(view)}"`,
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (e: any) {
    return NextResponse.json({ error: `Could not make the PDF: ${e?.message || 'unknown error'}` }, { status: 500 })
  }
}
