import { NextResponse } from 'next/server'
import { requireReseller } from '@/lib/reseller'
import { saveLogo, MAX_LOGO_UPLOAD_BYTES } from '@/lib/reseller-invoicing'

// The logo on a reseller's invoices. Multipart: a "file" field, or "remove".
// The bytes are checked and the logo shrunk in lib/reseller-invoicing (PNG,
// JPG or WebP, up to 2 MB uploaded).

export const runtime = 'nodejs'

export async function POST(request: Request) {
  const gate = await requireReseller()
  if ('error' in gate) return gate.error
  const form = await request.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: 'Send the logo as a file.' }, { status: 400 })

  let bytes: Buffer | null = null
  if (!form.get('remove')) {
    const file = form.get('file')
    if (!file || typeof file === 'string') return NextResponse.json({ error: 'Choose a PNG, JPG or WebP file.' }, { status: 400 })
    if (file.size > MAX_LOGO_UPLOAD_BYTES) return NextResponse.json({ error: 'That logo is over 2 MB. Save a smaller PNG, JPG or WebP.' }, { status: 400 })
    bytes = Buffer.from(await file.arrayBuffer())
  }
  const res = await saveLogo(gate.db, gate.reseller, bytes)
  return 'error' in res
    ? NextResponse.json({ error: res.error }, { status: res.status })
    : NextResponse.json(res)
}
