-- Step 07 Multi-Tenant Migration: Enable and FORCE Row-Level Security on all business tables.
-- Enforces tenant isolation at the database engine level for shared-tier companies,
-- while dedicated enterprise companies route through the tenant router to their own Hyperdrive binding.

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['customers', 'categories', 'products', 'orders', 'order_items'] LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I;', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation_%I ON public.%I
           USING (org_id = current_setting(''app.tenant_id'', true))
           WITH CHECK (org_id = current_setting(''app.tenant_id'', true));',
        tbl,
        tbl
      );
    END IF;
  END LOOP;
END $$;
