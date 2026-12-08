import { NextResponse } from 'next/server'
import { requireReseller, serviceDb } from '@/lib/reseller'
import { requireAdmin } from '@/lib/admin-api'

/**
 * Who a reseller page request is for. A reseller's own login sees its own
 * reseller. An admin may pass ?as=<reseller id> to see any reseller's page
 * exactly as its main login does ("View as reseller"). Only reads may use it:
 * every write goes through requireReseller and never reads ?as=, so a preview
 * can never change anything.
 */
export async function resellerViewer(request: Request): Promise<
  { reseller: any; db: any; userId: string | null; preview: boolean } | { error: NextResponse }
> {
  const as = new URL(request.url).searchParams.get('as')
  if (!as) {
    const gate = await requireReseller()
    if ('error' in gate) return gate
    return { reseller: gate.reseller, db: gate.db, userId: gate.user.id, preview: false }
  }
  const admin = await requireAdmin()
  if ('error' in admin) return admin
  const db = serviceDb()
  const { data: reseller } = await db.from('resellers').select('*').eq('id', as).maybeSingle()
  if (!reseller) return { error: NextResponse.json({ error: 'No such reseller.' }, { status: 404 }) }
  return { reseller, db, userId: null, preview: true }
}
