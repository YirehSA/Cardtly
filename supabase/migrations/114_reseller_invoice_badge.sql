-- 114: the level badge on resellers' invoices to their clients.
-- (Andre, 2026-12-08: "Can we add that badge to the invoice also, maybe right
-- bottom corner".)
--
-- From Bronze up, in the bottom-right corner of every page of a reseller's
-- invoices and credit notes, at the level the reseller held when the document
-- was issued (kept in from_snapshot, so a reprint never changes). The badge
-- says "Cardtly reseller", so the reseller can turn it off:
--
--   reseller_billing_profiles.show_badge   on unless the reseller turns it off.
--
-- Until this runs, documents carry the badge and the switch is not shown.
-- The table is the service role's only (migration 111), so the new column
-- needs no grant of its own.

alter table public.reseller_billing_profiles
  add column if not exists show_badge boolean not null default true;

-- Proof: the column.
select table_name, column_name, column_default
  from information_schema.columns
 where table_schema = 'public'
   and table_name = 'reseller_billing_profiles'
   and column_name = 'show_badge';
