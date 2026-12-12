-- Run on sst_db after add_catalog_api_keys.sql
ALTER TABLE public.catalog_api_keys ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'standard';   -- 'standard' | 'restricted'
ALTER TABLE public.catalog_api_keys ADD COLUMN IF NOT EXISTS restricted_tables TEXT[];                  -- tables a restricted key may read
ALTER TABLE public.catalog_api_keys ADD COLUMN IF NOT EXISTS purpose TEXT;                              -- why it was approved
ALTER TABLE public.catalog_api_keys ADD COLUMN IF NOT EXISTS approved_by TEXT;
