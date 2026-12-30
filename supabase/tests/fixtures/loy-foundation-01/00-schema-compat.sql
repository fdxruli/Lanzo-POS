-- The FIN01 snapshot predates the pharmacy catalog snapshot fields used by
-- the candidate. These additive columns reproduce the production contract in
-- the disposable PostgreSQL fixture only.
alter table public.pos_products
  add column if not exists laboratory_id text;

-- The loyalty-only fixture predates F02's Cloud laboratory catalog. Provide
-- its minimal canonical shape so LOY-EXCLUSIONS-CATALOG-01 can run against
-- disposable data without applying pharmacy migrations to a shared project.
create table if not exists public.pos_laboratories (
  id text primary key,
  license_id uuid not null references public.licenses(id) on delete cascade,
  name text not null,
  name_key text not null,
  is_active boolean not null default true,
  deleted_at timestamptz null,
  unique (license_id, id)
);
alter table public.pos_laboratories enable row level security;
revoke all on public.pos_laboratories from public, anon, authenticated, service_role;
alter table public.pos_sale_items
  add column if not exists laboratory_id_snapshot text,
  add column if not exists laboratory_name_snapshot text;
