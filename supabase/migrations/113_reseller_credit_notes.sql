-- 113: credit notes on resellers' invoices to their clients.
-- (Andre, 2026-12-08: "Add credit notes for reseller invoices too".)
--
-- A credit note takes back all or part of an invoice the reseller issued, in
-- the reseller's name like the invoice (lib/reseller-invoicing). It has its own
-- numbers (CN-1001 onwards by default), names the invoice it credits, and uses
-- that invoice's VAT rate, the same rules as Cardtly's own credit notes.
--
--   reseller_billing_profiles.credit_prefix / next_credit_number
--                                   the credit note numbering.
--   reseller_client_invoices.credited_cents
--                                   how much of the invoice has been credited.
--                                   Moved compare-and-set BEFORE a note is
--                                   numbered, so two at once can never credit
--                                   more than the invoice.
--   reseller_client_invoices.status 'credited' once fully credited: it is then
--                                   settled and never chased.
--   reseller_credit_notes           the notes, with snapshots like invoices.

alter table public.reseller_billing_profiles
  add column if not exists credit_prefix text not null default 'CN' check (credit_prefix ~ '^[A-Za-z0-9]{1,8}$');
alter table public.reseller_billing_profiles
  add column if not exists next_credit_number integer not null default 1001 check (next_credit_number between 1 and 99999999);

-- What heads the reseller's invoices and emails (Andre, 2026-12-08: "give the
-- option to remove the typing. Either display both or just one"): its logo
-- and name, the logo alone, or the name alone.
alter table public.reseller_billing_profiles
  add column if not exists header_style text not null default 'both' check (header_style in ('both', 'logo', 'name'));

alter table public.reseller_client_invoices
  add column if not exists credited_cents integer not null default 0 check (credited_cents >= 0);

alter table public.reseller_client_invoices
  drop constraint if exists reseller_client_invoices_status_check;
alter table public.reseller_client_invoices
  add constraint reseller_client_invoices_status_check
  check (status in ('draft', 'sent', 'paid', 'cancelled', 'credited'));

create table if not exists public.reseller_credit_notes (
  id              uuid primary key default gen_random_uuid(),
  reseller_id     uuid not null references public.resellers(id) on delete cascade,
  -- Restrict: an invoice with a credit note against it stays on record.
  invoice_id      uuid not null references public.reseller_client_invoices(id) on delete restrict,
  number          text not null,
  reason          text not null,
  issued_at       timestamptz not null default now(),
  currency        text not null default 'ZAR',
  subtotal_cents  integer not null check (subtotal_cents >= 0),
  vat_rate_bp     integer not null default 0,
  vat_cents       integer not null default 0,
  total_cents     integer not null check (total_cents > 0),
  lines           jsonb not null default '[]'::jsonb,
  from_snapshot   jsonb,
  to_snapshot     jsonb,
  sent_at         timestamptz,
  sent_to         text,
  send_error      text,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  unique (reseller_id, number)
);
create index if not exists reseller_credit_notes_invoice_idx on public.reseller_credit_notes(invoice_id);
alter table public.reseller_credit_notes enable row level security;
grant select, insert, update, delete on public.reseller_credit_notes to service_role;

create or replace function public.reseller_next_credit_number(p_reseller uuid)
returns text
language sql
set search_path = public
as $$
  update public.reseller_billing_profiles
     set next_credit_number = next_credit_number + 1, updated_at = now()
   where reseller_id = p_reseller
  returning credit_prefix || '-' || (next_credit_number - 1)::text;
$$;
revoke all on function public.reseller_next_credit_number(uuid) from public, anon, authenticated;
grant execute on function public.reseller_next_credit_number(uuid) to service_role;

-- Proof: the table with RLS on, and the numbering function.
select c.relname as table_name, c.relrowsecurity as rls_on
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relname = 'reseller_credit_notes';

select p.proname, pg_get_function_identity_arguments(p.oid) as args
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'reseller_next_credit_number';
