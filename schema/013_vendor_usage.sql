-- Observations from the M4 snapshot; retries converge on (vendor, observed_at).
CREATE TABLE IF NOT EXISTS tokenlayer.vendor_usage
(
    vendor LowCardinality(String),
    observed_at DateTime64(3, 'UTC'),
    pct Float64,
    window LowCardinality(Nullable(String)),
    reset_at Nullable(DateTime64(3, 'UTC'))
)
ENGINE = ReplacingMergeTree
PARTITION BY toDate(observed_at)
ORDER BY (vendor, observed_at)
TTL toDateTime(observed_at) + INTERVAL 30 DAY
SETTINGS non_replicated_deduplication_window = 10000;
