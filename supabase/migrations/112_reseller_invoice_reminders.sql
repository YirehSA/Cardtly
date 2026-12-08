-- 112: payment reminders on resellers' invoices to their clients.
-- (Andre, 2026-12-08: "Add payment reminders for reseller invoices too".)
--
-- The same ladder Cardtly chases its own invoices with (migration 073): a
-- reminder 3, 14 and 30 days after the due date, the last one marked final.
-- Sent in the reseller's name, like the invoice (lib/reseller-invoicing).
--
--   reseller_billing_profiles.reminders_on   the reseller's switch. On unless
--                                            they turn it off.
--   reseller_client_invoices.reminder_stage  how many reminders have gone,
--                                            0 to 3. Moved compare-and-set,
--                                            so one is never sent twice.
--   reseller_client_invoices.last_reminded_at when the last one went.

alter table public.reseller_billing_profiles
  add column if not exists reminders_on boolean not null default true;

alter table public.reseller_client_invoices
  add column if not exists reminder_stage smallint not null default 0 check (reminder_stage between 0 and 3);
alter table public.reseller_client_invoices
  add column if not exists last_reminded_at timestamptz;

create index if not exists reseller_client_invoices_chase_idx
  on public.reseller_client_invoices(due_at) where status = 'sent' and reminder_stage < 3;

-- Proof: the three columns.
select table_name, column_name, column_default
  from information_schema.columns
 where table_schema = 'public'
   and ((table_name = 'reseller_billing_profiles' and column_name = 'reminders_on')
     or (table_name = 'reseller_client_invoices' and column_name in ('reminder_stage', 'last_reminded_at')))
 order by table_name, column_name;
