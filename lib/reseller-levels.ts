// Reseller levels (Andre, 2026-11-16): "get the resellers to levels ... to
// boost their sales".
//
// THE LEVELS. Starter until 100 cards sold, then Bronze at 100, Silver at 250,
// Gold at 500 and Platinum at 1000.
//
// WHAT COUNTS. Every card ever sold (Andre's choice), so a level is never
// lost. A card is a seat a reseller gave a client. Each client counts at the
// most seats it ever had on the reseller's bill, read from
// reseller_seat_months, which only ever rises. A client that later shrinks,
// pauses, cancels or moves off the bill keeps counting at its highest.
//
// THE REWARDS, as Andre chose them: a listing on cardtly.com from Bronze, and
// from Gold the leads Cardtly receives in the reseller's area plus card themes
// only their clients can use. From Bronze, the badge to download. NO PRICE
// PROMISE of any kind (Andre, 2026-11-16: "we don't want to say better pricing
// on seats and nfc cards"); check-reseller-levels holds it.
//
// Pure and client-safe: the Reseller page, the admin screen and the emails
// all read the same table. Guarded by scripts/check-reseller-levels.

export type LevelKey = 'starter' | 'bronze' | 'silver' | 'gold' | 'platinum'

export interface ResellerLevel {
  key: LevelKey
  name: string
  /** Cards sold to reach it. */
  from: number
  /** The badge colour. Readable on the dark and the light dashboard. */
  colour: string
  /** What this level adds, in the reseller's words. */
  rewards: string[]
}

export const RESELLER_LEVELS: readonly ResellerLevel[] = [
  {
    key: 'starter', name: 'Starter', from: 0, colour: '#6b9a86',
    rewards: ['Your own Cardtly card, free', 'Your Reseller page, clients and invoices'],
  },
  {
    key: 'bronze', name: 'Bronze', from: 100, colour: '#b4743c',
    rewards: ['Listed on cardtly.com as a Bronze reseller', 'A Bronze badge for your website and email signature'],
  },
  {
    key: 'silver', name: 'Silver', from: 250, colour: '#8f98a3',
    rewards: ['Listed above Bronze resellers on cardtly.com', 'A Silver badge for your website and email signature'],
  },
  {
    key: 'gold', name: 'Gold', from: 500, colour: '#c9a227',
    rewards: [
      'Leads Cardtly receives in your area',
      'Exclusive card themes only your clients can use',
      'A Gold badge for your website and email signature',
    ],
  },
  {
    key: 'platinum', name: 'Platinum', from: 1000, colour: '#5fa8c4',
    rewards: [
      'First in line for leads in your area',
      'Top of the reseller listing on cardtly.com',
      'A Platinum badge for your website and email signature',
    ],
  },
] as const

const clean = (n: unknown) => Math.max(0, Math.floor(Number(n) || 0))

export function levelByKey(key: unknown): ResellerLevel {
  return RESELLER_LEVELS.find(l => l.key === key) || RESELLER_LEVELS[0]
}

/** The level a total of cards sold has reached. */
export function levelFor(cardsSold: unknown): ResellerLevel {
  const n = clean(cardsSold)
  let at = RESELLER_LEVELS[0]
  for (const l of RESELLER_LEVELS) if (n >= l.from) at = l
  return at
}

/**
 * The level a reseller is at: what its cards sold have earned, or the level
 * Cardtly gave it by hand, whichever is higher (Andre, 2026-12-08: "Switch
 * McG360 to a bronze now so he shows. But only him").
 *
 * The level given by hand is resellers.level, the same column the daily check
 * raises when a level is earned (lib/reseller-levels-server). It only ever
 * goes up, so a level given early stays until the cards sold pass it. And
 * because the check announces a level only when the EARNED one beats the
 * stored one, a reseller given Bronze early is never sent "you reached
 * Bronze" for cards they have not sold.
 */
export function effectiveLevel(cardsSold: unknown, given?: unknown): ResellerLevel {
  const earned = levelFor(cardsSold)
  const g = RESELLER_LEVELS.find(l => l.key === given)
  return g && levelRank(g.key) > levelRank(earned.key) ? g : earned
}

export function levelRank(key: unknown): number {
  return Math.max(0, RESELLER_LEVELS.findIndex(l => l.key === key))
}

export interface LevelProgress {
  cardsSold: number
  level: ResellerLevel
  next: ResellerLevel | null
  /** Cards still to sell for the next level; 0 at Platinum. */
  toNext: number
  /** 0 to 100, through the current level towards the next. 100 at Platinum. */
  percent: number
}

export function levelProgress(cardsSold: unknown, given?: unknown): LevelProgress {
  const n = clean(cardsSold)
  const level = effectiveLevel(n, given)
  const next = RESELLER_LEVELS[levelRank(level.key) + 1] || null
  if (!next) return { cardsSold: n, level, next: null, toNext: 0, percent: 100 }
  const span = next.from - level.from
  return {
    cardsSold: n, level, next,
    toNext: next.from - n,
    percent: Math.min(100, Math.max(0, Math.floor(((n - level.from) / span) * 100))),
  }
}

/** One line for the reseller: where they are and what is next. */
export function progressLine(p: LevelProgress): string {
  const cards = (n: number) => `${n} card${n === 1 ? '' : 's'}`
  if (!p.next) return `${cards(p.cardsSold)} sold. You are at Platinum, the top level.`
  return `${cards(p.cardsSold)} sold. ${cards(p.toNext)} more to ${p.next.name}.`
}

/**
 * Cards ever sold per reseller, from reseller_seat_months rows: each client
 * at the most seats it ever had, added up. Rows of other resellers are kept
 * apart. Pure, so the check can feed it rows.
 */
export function cardsEverSoldFrom(rows: Array<{ reseller_id: string; organization_id: string; peak_seats: unknown }>): Record<string, number> {
  const best = new Map<string, number>()
  for (const r of rows || []) {
    if (!r?.reseller_id || !r?.organization_id) continue
    const k = `${r.reseller_id}|${r.organization_id}`
    best.set(k, Math.max(best.get(k) || 0, clean(r.peak_seats)))
  }
  const out: Record<string, number> = {}
  for (const [k, seats] of best) {
    const id = k.split('|')[0]
    out[id] = (out[id] || 0) + seats
  }
  return out
}
