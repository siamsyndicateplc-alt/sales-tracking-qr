-- API keys for the SST Data Catalog (run on sst_db). Only a SHA-256 hash of each key is stored.
CREATE TABLE IF NOT EXISTS public.catalog_api_keys (
    id           BIGSERIAL PRIMARY KEY,
    key_hash     TEXT NOT NULL UNIQUE,
    key_prefix   TEXT NOT NULL,              -- first chars, for identifying a key in lists
    label        TEXT NOT NULL,              -- app / person that uses the key
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    use_count    BIGINT NOT NULL DEFAULT 0
);
