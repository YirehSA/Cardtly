import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { Resend } from 'resend'
import { renderTrialEmail, type TrialEmailKind } from '@/lib/trial-email-templates'
import { denyIfNotCron } from '@/lib/cron-auth'
import { sendOpsDigest } from '@/lib/ops-digest'
import { FROM_EMAIL } from '@/lib/email'
import { optedOut, listUnsubscribeHeaders, unsubscribeFooterHtml } from '@/lib/email-optout'
import { sendPaymentFailedEmails } from '@/lib/payment-reminders'
import { expireCancelledSubscriptions } from '@/lib/subscription-expiry'
import { subscriptionState } from '@/lib/plan-server'
import { orgEntitlesMembers } from '@/lib/org-billing'
import { isMissingColumn } from '@/lib/pg-errors'

// Trial reminder emails. Triggered daily by Vercel Cron (see vercel.json).
//
// On day 61 a personal card stops serving (app/card/[slug]/page.tsx). Nobody
// should discover that by handing someone a dead link, so this warns twice
// before it happens and once after:
//
//   trial_7d       7 days out  - "here is what you would lose"
//   trial_1d       1 day out   - last call
//   trial_expired  after       - the card is down, here is how to get it back
//
// Idempotency lives in the DB, not here: trial_emails has a unique
// (user_id, kind), so a user who sits in the "within 7 days" window for a
// week still only gets one 7-day email. See migration 026.
//
// Secured with CRON_SECRET (see lib/cron-auth), required in production.
//
// Each of these asks for a subscription, so it is direct marketing under POPIA
// section 69: every one carries an unsubscribe link and List-Unsubscribe
// headers, and anyone who has switched trial reminders off is skipped before
// a claim is taken (lib/email-optout). If that list cannot be read, no trial
// email goes out at all, and the rest of this job (invoices, payment
// warnings, webhooks) runs as usual.

export const maxDuration = 60

const DAY_MS = 24 * 60 * 60 * 1000

// How long after making a card somebody still counts as new.
//
// It is a window rather than "since the last run" for the same reason the
// thresholds below are "at or under": if a run is missed, or Vercel fires late,
// nobody should silently lose their only welcome. Seven days of slack, and the
// dedupe in trial_emails means the slack can never turn into a second send.
//
// It also decides who is too late to welcome. Measured against production when
// this shipped, a 7-day window covered exactly one card - the signup from the
// night before - and left every older account alone, which is the point: a
// "welcome, your card is live" arriving three weeks late reads as a system
// that has lost track of you.
const WELCOME_WINDOW_DAYS = 7

/** Profiles with a trial date, and trial_tier once migration 109 has run. A
 *  missing column falls back to the read from before, so the reminders keep
 *  running in the meantime. */
async function readTrialProfiles(admin: any): Promise<{ data: any[] | null; error: any }> {
  const run = (cols: string) => admin.from('profiles').select(cols).not('trial_ends_at', 'is', null)
  let res = await run('user_id, name, trial_ends_at, trial_tier')
  if (res.error && isMissingColumn(res.error)) res = await run('user_id, name, trial_ends_at')
  return res
}

// "Choose a plan" (migration 109): from a day after the card was made, and not
// for an account that has sat there for more than a month.
const CHOOSE_FROM_DAYS = 1
const CHOOSE_UNTIL_DAYS = 30

function cardAgeDays(createdAt: string | null, now: number): number {
  if (!createdAt) return Infinity // unknown age: treat as old, never welcome
  const ms = new Date(createdAt).getTime()
  if (!Number.isFinite(ms)) return Infinity
  return (now - ms) / DAY_MS
}

type Kind = TrialEmailKind

export async function GET(request: Request) {
  const denied = denyIfNotCron(request)
  if (denied) return denied

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const resendKey = process.env.RESEND_API_KEY
  if (!url || !serviceKey || !resendKey) {
    return NextResponse.json({ error: 'Not configured' }, { status: 503 })
  }

  // ?dry=1 reports exactly who would be emailed, and sends nothing. Safe to
  // run against production before letting the real thing loose.
  const dryRun = new URL(request.url).searchParams.get('dry') === '1'

  const admin = createAdminClient(url, serviceKey) as any

  const [{ data: profiles, error: profErr }, { data: subs, error: subErr }, { data: teamCards }, { data: cards }, { data: alreadySent }, { data: orgs }] =
    await Promise.all([
      // With trial_tier (migration 109) when it exists, so new accounts that
      // have not chosen a plan are told to choose, not that a trial ended.
      readTrialProfiles(admin),
      // Every row, not just status = 'active': whether a subscription still
      // serves is subscriptionState's call (see below), and it needs the
      // past_due and cancelled rows to make it.
      admin.from('whop_subscriptions').select('user_id, status, subscription_tier, past_due_since, cancel_at'),
      admin.from('team_cards').select('user_id').not('user_id', 'is', null),
      admin.from('cards').select('user_id, name, slug, created_at'),
      admin.from('trial_emails').select('user_id, kind'),
      // Appended last on purpose: Promise.all binds by position.
      admin.from('organizations').select('admin_user_id, suspended_at, business_plan_active, billing_period, trial_ends_at'),
    ])

  // If trial_ends_at does not exist yet (migration 024 unapplied), this
  // errors and profiles is null. Do nothing rather than guess.
  if (profErr) {
    return NextResponse.json({ error: 'profiles read failed', detail: profErr.message }, { status: 500 })
  }

  // Without the subscription list, every paying customer would look like a
  // lapsed trialist and be told their card is offline. Do nothing instead.
  if (subErr) {
    return NextResponse.json({ error: 'subscriptions read failed', detail: subErr.message }, { status: 500 })
  }

  // Paying means THE CARD IS SERVED, decided by the same subscriptionState the
  // public card page uses. This used to be status = 'active' alone, so the day
  // a renewal failed the row went past_due, the customer dropped out of this
  // set, and the next run emailed "your card is offline, your trial has ended"
  // while the card was live in its 7-day grace window and they had never been
  // on a trial. It happened to a comped customer and to a test account on
  // 2026-09-23. Using the page's own rule means the two cannot disagree.
  const paid = new Set((subs || [])
    .filter((s: any) => subscriptionState(s).serves)
    .map((s: any) => s.user_id).filter(Boolean))
  // Anyone who has ever had a subscription row. When their card goes offline
  // it is because a subscription ended, not a trial, and the email says so.
  const everSubscribed = new Set((subs || []).map((s: any) => s.user_id).filter(Boolean))
  // A claimed team member's card is served by their org and is never gated on
  // their personal trial, so "your card is about to go offline" would be a
  // lie. Excluded outright.
  const teamMembers = new Set((teamCards || []).map((t: any) => t.user_id).filter(Boolean))
  // And a team's owner, while the team is live: the company pays for them too,
  // and getUserPlan counts them as covered. Without this the administrator of
  // a team paid by invoice was emailed "your trial is ending" by their own
  // supplier (JETOUR Bryanston, 2026-10-07).
  for (const o of (orgs || []) as any[]) {
    if (o.admin_user_id && orgEntitlesMembers(o)) teamMembers.add(o.admin_user_id)
  }
  const sent = new Set((alreadySent || []).map((r: any) => `${r.user_id}:${r.kind}`))
  const stopped = await optedOut(admin, 'trial_reminders')
  const unsubscribed = (userId: string) => !stopped || stopped.has(userId)

  const cardByUser: Record<string, { name: string | null; slug: string | null; createdAt: string | null }> = {}
  for (const c of (cards || []) as any[]) {
    if (c.user_id && !cardByUser[c.user_id]) {
      cardByUser[c.user_id] = { name: c.name, slug: c.slug, createdAt: c.created_at ?? null }
    }
  }

  const { data: authData } = await admin.auth.admin.listUsers({ perPage: 1000 })
  const emailByUser: Record<string, string> = {}
  for (const u of authData?.users || []) if (u.id && u.email) emailByUser[u.id] = u.email

  const now = Date.now()
  const queue: Array<{ userId: string; to: string; kind: Kind; firstName: string; slug: string | null; daysLeft: number; endedBecause?: 'trial' | 'subscription' }> = []

  for (const p of (profiles || []) as any[]) {
    const userId = p.user_id
    if (!userId) continue
    if (paid.has(userId)) continue        // paying or comped: nothing is ending
    if (teamMembers.has(userId)) continue // covered by their organization
    if (unsubscribed(userId)) continue    // switched trial reminders off
    // Has not chosen a plan or taken the trial (migration 109): nothing is
    // ending. It gets the "choose a plan" email below instead.
    if (p.trial_tier === 'none') continue

    // No personal card means nothing goes offline, so there is nothing to warn
    // about. Emailing here would be spam.
    const card = cardByUser[userId]
    if (!card) continue

    const to = emailByUser[userId]
    if (!to) continue

    const endsMs = new Date(p.trial_ends_at).getTime()
    if (!Number.isFinite(endsMs)) continue // fails open elsewhere; never email on a bad date

    const msLeft = endsMs - now

    // Thresholds are "at or under", not "on exactly day N". If a cron run is
    // missed, or Vercel fires late, someone can jump from 8 days to 6 without
    // ever landing on 7. Anchoring to the boundary rather than the day means
    // they still get the email, just later than ideal.
    let kind: Kind | null = null
    if (msLeft <= 0) kind = 'trial_expired'
    else if (msLeft <= 1 * DAY_MS) kind = 'trial_1d'
    else if (msLeft <= 7 * DAY_MS) kind = 'trial_7d'
    if (!kind) continue

    // A signup now gets 7 days, which satisfies the 7-day threshold on the very
    // first run - so without this a brand new user would be greeted by "7 days
    // left on your trial" within hours of joining, alongside the welcome below.
    // Two emails at once, one of them a countdown, is a poor first day. For
    // their first week the welcome IS the notice, and it carries the same
    // number. A longer trial from a code still gets its 7-day warning later.
    if (kind === 'trial_7d' && cardAgeDays(card.createdAt, now) <= WELCOME_WINDOW_DAYS) continue

    if (sent.has(`${userId}:${kind}`)) continue

    queue.push({
      userId,
      to,
      kind,
      firstName: (card.name || p.name || '').split(' ')[0] || 'there',
      slug: card.slug,
      daysLeft: Math.max(0, Math.ceil(msLeft / DAY_MS)),
      endedBecause: everSubscribed.has(userId) ? 'subscription' : 'trial',
    })
  }

  // Welcome: your card is live.
  //
  // A separate pass rather than another branch in the loop above, because the
  // rules genuinely differ - that loop is about something ending, this is about
  // something starting - and because the loop above is the one that must not
  // break. It appends to the same queue, so the claim-send-release handling
  // below covers it unchanged.
  //
  // The trigger is the card, not the signup: an account with no card has no
  // link to be told about, and the whole point is to get the link in front of
  // somebody. Trial users only - "you have N days to try everything" is the
  // wrong thing to say to a customer who has already paid.
  for (const p of (profiles || []) as any[]) {
    const userId = p.user_id
    if (!userId) continue
    if (paid.has(userId)) continue
    if (teamMembers.has(userId)) continue
    if (unsubscribed(userId)) continue

    if (p.trial_tier === 'none') continue // not live until a plan is chosen
    const card = cardByUser[userId]
    if (!card) continue
    if (cardAgeDays(card.createdAt, now) > WELCOME_WINDOW_DAYS) continue

    // Never claim a card is live when it is not. Anyone whose trial has already
    // run out gets the expired email from the loop above instead.
    const msLeft = new Date(p.trial_ends_at).getTime() - now
    if (!Number.isFinite(msLeft) || msLeft <= 0) continue

    const to = emailByUser[userId]
    if (!to) continue
    if (sent.has(`${userId}:card_live`)) continue

    queue.push({
      userId,
      to,
      kind: 'card_live',
      firstName: (card.name || p.name || '').split(' ')[0] || 'there',
      slug: card.slug,
      daysLeft: Math.max(1, Math.ceil(msLeft / DAY_MS)),
    })
  }

  // "Your card is ready: choose a plan" (Andre, 2026-11-20). Once, to a new
  // account that made its card but has not chosen Solo or Pro or taken the
  // trial (trial_tier 'none'). Same queue, so the claim-send-release handling
  // below covers it; its kind is allowed by migration 109.
  for (const p of (profiles || []) as any[]) {
    const userId = p.user_id
    if (!userId || p.trial_tier !== 'none') continue
    if (paid.has(userId)) continue
    if (teamMembers.has(userId)) continue
    if (unsubscribed(userId)) continue
    const card = cardByUser[userId]
    if (!card) continue
    const age = cardAgeDays(card.createdAt, now)
    if (age < CHOOSE_FROM_DAYS || age > CHOOSE_UNTIL_DAYS) continue
    const to = emailByUser[userId]
    if (!to) continue
    if (sent.has(`${userId}:choose_plan`)) continue
    queue.push({
      userId,
      to,
      kind: 'choose_plan',
      firstName: (card.name || p.name || '').split(' ')[0] || 'there',
      slug: card.slug,
      daysLeft: 0,
    })
  }

  if (dryRun) {
    return NextResponse.json({
      ok: true,
      dry_run: true,
      would_send: queue.length,
      // How many have switched trial reminders off; 'unreadable' means none were sent.
      unsubscribed: stopped ? stopped.size : 'unreadable',
      breakdown: queue.reduce((a: Record<string, number>, q) => ({ ...a, [q.kind]: (a[q.kind] || 0) + 1 }), {}),
      recipients: queue.map(q => ({ to: q.to, kind: q.kind, daysLeft: q.daysLeft })),
      payments: await sendPaymentFailedEmails(admin, resendKey, true),
      expiries: await expireCancelledSubscriptions(admin, true),
    })
  }

  const resend = new Resend(resendKey)
  let delivered = 0
  const failed: string[] = []
  const blocked: string[] = []

  for (const q of queue) {
    // Claim first. If a second run is already in flight for this user, its
    // insert loses on unique(user_id, kind) and it skips, so only one email
    // goes out.
    const { error: claimErr } = await admin
      .from('trial_emails')
      .insert({ user_id: q.userId, kind: q.kind })
    if (claimErr) {
      // 23505 is that unique violation, which is the expected race and not a
      // problem. Anything else is, and used to be swallowed by the same
      // `continue`: the first card_live run hit the kind check constraint
      // (23514) on all of them and still reported ok with delivered 0 and no
      // errors, which reads exactly like "there was nobody to email".
      if (claimErr.code !== '23505') blocked.push(`${q.kind}/${q.to}: ${claimErr.code} ${claimErr.message}`)
      continue
    }

    try {
      const { subject, html } = renderTrialEmail({ ...q, unsubscribeHtml: unsubscribeFooterHtml(q.userId, 'trial_reminders') })
      await resend.emails.send({ from: FROM_EMAIL, to: q.to, subject, html, headers: listUnsubscribeHeaders(q.userId, 'trial_reminders') })
      delivered++
    } catch (e) {
      // Release the claim so tomorrow's run tries again. Missing someone's
      // only warning is worse than a rare duplicate.
      await admin.from('trial_emails').delete().eq('user_id', q.userId).eq('kind', q.kind)
      failed.push(q.to)
    }
  }

  // Ride-along: teams whose trial lapsed, and debit orders nobody has
  // collected. Nothing enforces either, so without this they are only visible
  // to someone who happens to open the admin. Runs last and never affects the
  // reminders above; a failure here is reported, not thrown.
  const ops = await sendOpsDigest(admin, resendKey)

  // Same ride-along shape: a failed-payment warning for anyone inside the
  // grace window who has not been told yet. Runs after the trial reminders and
  // never affects them.
  const payments = await sendPaymentFailedEmails(admin, resendKey)

  // blocked is surfaced rather than counted, because the message is the whole
  // value: "delivered 0 of 1" says something went wrong, only the constraint
  // name says what.
  // Webhook deliveries ride along here.
  //
  // They want their own cron every few minutes, but Vercel's Hobby plan caps
  // an account at two cron jobs running no more than daily, and adding a third
  // rejects the entire deployment - which is exactly what happened, blocking
  // four commits with no symptom other than a feature that never appeared.
  //
  // Piggybacking means a queued lead can wait until the next daily run, which
  // is poor but honest, and it never sits forever. On Pro, give the webhook
  // cron its own entry in vercel.json at */5 and delete this.
  let webhooks: any = null
  try {
    const { deliverPending } = await import('@/lib/webhook-dispatch')
    webhooks = await deliverPending(admin, 100)
  } catch {
    webhooks = { error: 'delivery pass failed' }
  }

  // Recurring invoice DRAFTS ride along here too, for the same reason as the
  // webhooks above: two cron slots, both spoken for, and a third rejects the
  // whole deployment.
  //
  // Daily is the right cadence anyway. A schedule generates when it comes
  // within its lead days of falling due, so a run missed on one day is picked
  // up the next, and the idempotency guard in lib/recurring-invoices means a
  // double run cannot bill anybody twice. Nothing here sends: it drafts, and a
  // person approves.
  let recurring: any = null
  try {
    const { generateRecurringDrafts, adjustSeatChanges } = await import('@/lib/recurring-invoices')
    // Adjustments FIRST. A seat change on the same day a monthly draft falls
    // due should be settled against the period that is ending, not trail after
    // the invoice for the period that is starting.
    const seats = await adjustSeatChanges(admin)
    const drafts = await generateRecurringDrafts(admin)
    recurring = { ...drafts, seats }
  } catch (e: any) {
    recurring = { error: e?.message || 'recurring pass failed' }
  }

  // Resellers ride along too. Record every live client's seats against this
  // month first, then draft last month's invoice for each reseller. Drafts
  // only, claimed per reseller per month, so a second run bills nobody twice
  // and a missed 1st is picked up the next day. See lib/reseller-billing.
  let resellers: any = null
  try {
    const { recordAllResellerSeats, draftResellerInvoices } = await import('@/lib/reseller-billing')
    const { syncAllResellerFreeCards } = await import('@/lib/reseller-comp')
    const seats = await recordAllResellerSeats(admin)
    const drafts = await draftResellerInvoices(admin)
    // A reseller's own card is free while they are one: make it so for any
    // whose Paystack subscription has since been cancelled, and stop it for
    // any that ended.
    const freeCards = await syncAllResellerFreeCards(admin)
    // Cardtly Solo cards resellers sold (lib/reseller-solo): on Solo while
    // live, off when paused, cancelled, deleted or their reseller ended.
    const { syncAllSoloCards } = await import('@/lib/reseller-solo')
    const soloCards = await syncAllSoloCards(admin)
    // Resellers' own invoices to their clients (lib/reseller-invoicing): every
    // one due today is issued, and sent unless the reseller checks it first.
    // Its own catch, so a problem here never hides the passes above.
    let clientInvoices: any = null
    try {
      const { runResellerInvoicing, runResellerReminders } = await import('@/lib/reseller-invoicing')
      clientInvoices = await runResellerInvoicing(admin)
      // Then payment reminders on their overdue invoices, 3, 14 and 30 days
      // after the due date, for resellers that have them on.
      clientInvoices = { ...clientInvoices, reminders: await runResellerReminders(admin) }
    } catch (e: any) {
      clientInvoices = { error: e?.message || 'reseller invoicing failed' }
    }
    // Levels last, after today's seats are recorded: a new level is announced
    // once, and the monthly progress email goes on the first run of a month.
    const { checkResellerLevels } = await import('@/lib/reseller-levels-server')
    const levels = await checkResellerLevels(admin)
    resellers = { seats, drafts, freeCards, soloCards, clientInvoices, levels }
  } catch (e: any) {
    resellers = { error: e?.message || 'reseller pass failed' }
  }

  // Overdue invoices. Marking them is unconditional - an invoice a day late IS
  // overdue and should read that way long before anybody emails about it.
  // SENDING is off unless somebody has turned it on, because a chaser is still
  // an email arriving in a client's inbox with our name on it, and the house
  // rule here is that a person approves a send.
  let overdue: any = null
  try {
    const { findOverdue, markOverdue } = await import('@/lib/overdue-chasing')
    const marked = await markOverdue(admin)
    const { rows, autoSend } = await findOverdue(admin)
    if (!autoSend) {
      overdue = { ...marked, waiting: rows.length, autoSend: false }
    } else {
      const { sendInvoiceReminder } = await import('@/lib/send-invoice')
      let sent = 0
      const failed: string[] = []
      for (const row of rows) {
        const r = await sendInvoiceReminder(admin, row, null)
        if (r.ok) sent++
        else failed.push(`${row.number}: ${r.error}`)
      }
      overdue = { ...marked, sent, failed, autoSend: true }
    }
  } catch (e: any) {
    overdue = { error: e?.message || 'overdue pass failed' }
  }

  // Self-service cancellations whose paid period has ended. Housekeeping
  // only - access already stopped at cancel_at - so it runs last and cannot
  // disturb anything above it. See lib/subscription-expiry.
  const expiries = await expireCancelledSubscriptions(admin)

  return NextResponse.json({
    ok: blocked.length === 0,
    delivered,
    failed: failed.length,
    considered: queue.length,
    unsubscribed: stopped ? stopped.size : 'unreadable',
    webhooks,
    recurring,
    resellers,
    overdue,
    ...(blocked.length ? { blocked } : {}),
    ops,
    payments,
    expiries,
  })
}
