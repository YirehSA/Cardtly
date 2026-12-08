import { pdf } from '@react-pdf/renderer'
import { invoiceDocument, type DocView } from './invoice-document'
import { CARDTLY_LOGO_DATA_URI, CARDTLY_QR_DATA_URI, CARDTLY_SWOOSH_DATA_URI } from './logo'
import type { PdfNode } from './nodes'

// Node only. @react-pdf needs Node streams and pdfkit's font files, so every
// route that calls this must declare `export const runtime = 'nodejs'` or it
// fails on the edge runtime with an unhelpful module error.

export async function renderDocumentPdf(d: DocView): Promise<Buffer> {
  // pdf() with no argument builds the PDFDocument and the empty ROOT container
  // without running the React reconciler. Assigning the tree straight onto the
  // container is what skipping React costs: one line, and the layout engine
  // and pdfkit setup below it are used exactly as they are meant to be.
  // Filled in here rather than in invoice-document, which has to stay free of
  // assets and the filesystem: it is compiled and run on its own by
  // scripts/check-pdf-document. A document that carries its own logo keeps it,
  // which is what makes an issued document reproducible.
  // A reseller's invoice (d.whiteLabel) carries none of Cardtly's marks: no
  // Cardtly logo when it has none of its own, and no letterhead stationery.
  if (d.whiteLabel) return renderPdfTree(invoiceDocument({ ...d, stationery: { qr: null, swoosh: null } }))

  const withLogo: DocView = {
    ...d,
    from: d.from.logoUrl ? d.from : { ...d.from, logoUrl: CARDTLY_LOGO_DATA_URI },
    // The letterhead's own QR and corner graphic, unless the caller has already
    // decided otherwise.
    stationery: d.stationery ?? { qr: CARDTLY_QR_DATA_URI, swoosh: CARDTLY_SWOOSH_DATA_URI },
  }

  return renderPdfTree(invoiceDocument(withLogo))
}

/** Any document tree to a PDF. See the note above on skipping the reconciler. */
export async function renderPdfTree(tree: PdfNode): Promise<Buffer> {
  const instance: any = pdf()
  instance.container.document = tree

  const stream = await instance.toBuffer()
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

/** Filename a client sees when they save the attachment. */
export function pdfFilename(d: DocView): string {
  const kind = d.kind === 'credit_note' ? 'Credit-Note'
    : d.kind === 'quote' ? 'Quote'
    : d.kind === 'purchase_order' ? 'Purchase-Order'
    : 'Invoice'
  // A reseller's invoice is named for nobody but the invoice.
  if (d.whiteLabel) return `${kind}-${d.number || 'DRAFT'}.pdf`
  return `Cardtly-${kind}-${d.number || 'DRAFT'}.pdf`
}

export type { DocView }
