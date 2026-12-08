-- 111: resellers invoice their own clients. (Andre, 2026-12-08.)
--
-- "We invoice the reseller and they must invoice their own client on whatever
-- price they sold the products at." Cardtly's invoice to the reseller is
-- unchanged (migration 094). This is the reseller's invoice to ITS client,
-- from the reseller's company, with its logo, details and bank account, at its
-- own price. None of it is Cardtly's books: these rows never touch invoices,
-- billing_clients or any Cardtly report.
--
--   reseller_billing_profiles   the reseller as an issuer: names, VAT, address,
--                               logo, bank details, payment terms, numbering.
--   reseller_client_billing     how the reseller bills one client (a team or a
--                               Solo card): who to, what, how much, monthly or
--                               yearly, and the next date an invoice is due.
--   reseller_client_invoices    the invoices, with snapshots of who sent them
--                               and to whom, so a reprint never changes.
--
-- Service role only, like every reseller table: the reseller page reads and
-- writes through /api/reseller/invoicing, scoped to the reseller the login runs.

-- ── The reseller as an issuer ───────────────────────────────────────────────
create table if not exists public.reseller_billing_profiles (
  reseller_id          uuid primary key references public.resellers(id) on delete cascade,
  legal_name           text not null,
  trading_name         text,
  reg_number           text,
  vat_number           text,
  vat_rate_bp          integer not null default 1500 check (vat_rate_bp between 0 and 10000),
  email                text,
  phone                text,
  address              text,
  website              text,
  logo_url             text,
  accent               text,
  bank_name            text,
  account_name         text,
  account_number       text,
  branch_code          text,
  account_type         text,
  payment_terms_days   integer not null default 7 check (payment_terms_days between 0 and 90),
  invoice_prefix       text not null default 'INV' check (invoice_prefix ~ '^[A-Za-z0-9]{1,8}$'),
  next_invoice_number  integer not null default 1001 check (next_invoice_number between 1 and 99999999),
  footer_note          text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
alter table public.reseller_billing_profiles enable row level security;
grant select, insert, update, delete on public.reseller_billing_profiles to service_role;

-- The next number, taken in one statement so two invoices issued at the same
-- moment can never share one.
create or replace function public.reseller_next_invoice_number(p_reseller uuid)
returns text
language sql
set search_path = public
as $$
  update public.reseller_billing_profiles
     set next_invoice_number = next_invoice_number + 1, updated_at = now()
   where reseller_id = p_reseller
  returning invoice_prefix || '-' || (next_invoice_number - 1)::text;
$$;
revoke all on function public.reseller_next_invoice_number(uuid) from public, anon, authenticated;
grant execute on function public.reseller_next_invoice_number(uuid) to service_role;

-- ── How one client is billed ────────────────────────────────────────────────
create table if not exists public.reseller_client_billing (
  id                uuid primary key default gen_random_uuid(),
  reseller_id       uuid not null references public.resellers(id) on delete cascade,
  -- organizations.id for a team, reseller_solo_clients.id for a Solo card.
  client_kind       text not null check (client_kind in ('team', 'solo')),
  client_id         uuid not null,
  bill_to_name      text not null,
  bill_to_email     text not null,
  cc_emails         text,
  contact_person    text,
  address           text,
  vat_number        text,
  description       text not null default 'Digital business cards',
  -- The reseller's own price for one seat (a Solo card is one) for one term.
  unit_price_cents  integer not null check (unit_price_cents >= 0),
  term              text not null default 'monthly' check (term in ('monthly', 'yearly')),
  -- Monthly: the day of the month the invoice goes out. Yearly: unused.
  invoice_day       smallint not null default 1 check (invoice_day between 1 and 28),
  -- The next date an invoice is due to go out (SAST). Null when stopped.
  next_invoice_on   date,
  -- true: sent on the day. false: drafted on the day for the reseller to send.
  auto_send         boolean not null default true,
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (reseller_id, client_kind, client_id)
);
create index if not exists reseller_client_billing_due_idx on public.reseller_client_billing(next_invoice_on) where active;
alter table public.reseller_client_billing enable row level security;
grant select, insert, update, delete on public.reseller_client_billing to service_role;

-- ── The invoices ────────────────────────────────────────────────────────────
create table if not exists public.reseller_client_invoices (
  id              uuid primary key default gen_random_uuid(),
  reseller_id     uuid not null references public.resellers(id) on delete cascade,
  billing_id      uuid references public.reseller_client_billing(id) on delete set null,
  client_kind     text check (client_kind in ('team', 'solo')),
  client_id       uuid,
  -- Null while a draft: a number is taken only when it is issued.
  number          text,
  status          text not null default 'draft' check (status in ('draft', 'sent', 'paid', 'cancelled')),
  -- The period a scheduled invoice covers. Null on a one-off invoice.
  period_start    date,
  period_end      date,
  issued_at       timestamptz,
  due_at          date,
  sent_at         timestamptz,
  sent_to         text,
  send_error      text,
  paid_at         timestamptz,
  currency        text not null default 'ZAR',
  subtotal_cents  integer not null default 0,
  vat_rate_bp     integer not null default 0,
  vat_cents       integer not null default 0,
  total_cents     integer not null default 0,
  lines           jsonb not null default '[]'::jsonb,
  from_snapshot   jsonb,
  to_snapshot     jsonb,
  bank_snapshot   jsonb,
  notes           text,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- A scheduled period is invoiced once, however often the daily run fires.
  unique (billing_id, period_start),
  unique (reseller_id, number)
);
create index if not exists reseller_client_invoices_reseller_idx on public.reseller_client_invoices(reseller_id, created_at desc);
alter table public.reseller_client_invoices enable row level security;
grant select, insert, update, delete on public.reseller_client_invoices to service_role;

-- Proof: three tables with RLS on, and the numbering function.
select c.relname as table_name, c.relrowsecurity as rls_on
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relname in ('reseller_billing_profiles', 'reseller_client_billing', 'reseller_client_invoices')
 order by c.relname;

select p.proname, pg_get_function_identity_arguments(p.oid) as args
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'reseller_next_invoice_number';
