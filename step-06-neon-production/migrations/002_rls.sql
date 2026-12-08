-- Step 06 Production Migration: Enable and FORCE Row-Level Security on all 3NF sales tables.
-- Uses `current_setting('app.tenant_id', true)` set inside each transaction via `forTenant(...)`.
-- Both USING (read/update/delete filter) and WITH CHECK (insert/update guard) are enforced.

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
