import { NextResponse } from 'next/server'
import { requireReseller } from '@/lib/reseller'
import { saveLogo } from '@/lib/reseller-invoicing'

// The logo on a reseller's invoices. Multipart: a "file" field, or "remove".
// The bytes are checked in lib/reseller-invoicing (PNG or JPEG, 1 MB at most).

export const runtime = 'nodejs'

export async function POST(request: Request) {
  const gate = await requireReseller()
  if ('error' in gate) return gate.error
  const form = await request.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: 'Send the logo as a file.' }, { status: 400 })

  let bytes: Buffer | null = null
  if (!form.get('remove')) {
    const file = form.get('file')
    if (!file || typeof file === 'string') return NextResponse.json({ error: 'Choose a PNG or JPG file.' }, { status: 400 })
    if (file.size > 1024 * 1024) return NextResponse.json({ error: 'That logo is over 1 MB. Save a smaller PNG or JPG.' }, { status: 400 })
    bytes = Buffer.from(await file.arrayBuffer())
  }
  const res = await saveLogo(gate.db, gate.reseller, bytes)
  return 'error' in res
    ? NextResponse.json({ error: res.error }, { status: res.status })
    : NextResponse.json(res)
}
