-- One Israel wall hour. The repeated hour in autumn has a single key.
CREATE TABLE IF NOT EXISTS tokenlayer.usage_hourly
(
    day Date,
    hour UInt8,
    machine LowCardinality(String),
    harness LowCardinality(String),
    client LowCardinality(String),
    project LowCardinality(String),
    model LowCardinality(String),
    input_tokens UInt64 CODEC(T64, ZSTD(3)),
    output_tokens UInt64 CODEC(T64, ZSTD(3)),
    cache_read_tokens UInt64 CODEC(T64, ZSTD(3)),
    cache_creation_tokens UInt64 CODEC(T64, ZSTD(3)),
    reasoning_tokens UInt64 CODEC(T64, ZSTD(3)),
    updated_at DateTime64(3, 'UTC') DEFAULT now64(3) CODEC(Delta, ZSTD(3))
)
ENGINE = ReplacingMergeTree(updated_at)
PARTITION BY toYYYYMM(day)
ORDER BY (day, machine, harness, client, project, model, hour)
SETTINGS non_replicated_deduplication_window = 10000;
