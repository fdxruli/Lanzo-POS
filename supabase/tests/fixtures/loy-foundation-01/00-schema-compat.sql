-- The FIN01 snapshot predates the pharmacy catalog snapshot fields used by
-- the candidate. These additive columns reproduce the production contract in
-- the disposable PostgreSQL fixture only.
alter table public.pos_products
  add column if not exists laboratory_id text;
alter table public.pos_sale_items
  add column if not exists laboratory_id_snapshot text,
  add column if not exists laboratory_name_snapshot text;
