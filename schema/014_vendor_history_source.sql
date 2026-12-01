-- Existing sampler rows retain their default; backfill rows carry a private file:line reference.
ALTER TABLE tokenlayer.vendor_usage ADD COLUMN IF NOT EXISTS source String DEFAULT 'snapshot';
