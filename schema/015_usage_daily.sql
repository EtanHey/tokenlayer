-- Durable daily usage totals across every harness, kept forever (no TTL).
-- Day is the Israel calendar date (Asia/Jerusalem). ReplacingMergeTree(updated_at) keyed by
-- (day, machine, harness, client, project, model) makes reruns and replayed days idempotent (never doubles).
-- Read with FINAL (or GROUP BY with argMax(..., updated_at)).
CREATE TABLE IF NOT EXISTS tokenlayer.usage_daily
(
    day                   Date,
    machine               LowCardinality(String),
    harness               LowCardinality(String),
    client                LowCardinality(String),
    project               LowCardinality(String),
    model                 LowCardinality(String),
    sessions              UInt64                 CODEC(T64, ZSTD(3)),
    messages              UInt64                 CODEC(T64, ZSTD(3)),
    input_tokens          UInt64                 CODEC(T64, ZSTD(3)),
    output_tokens         UInt64                 CODEC(T64, ZSTD(3)),
    cache_read_tokens     UInt64                 CODEC(T64, ZSTD(3)),
    cache_creation_tokens UInt64                 CODEC(T64, ZSTD(3)),
    reasoning_tokens      UInt64                 CODEC(T64, ZSTD(3)),
    source                LowCardinality(String),
    source_paths          UInt32                 CODEC(T64, ZSTD(3)),
    updated_at            DateTime64(3, 'UTC')   DEFAULT now64(3) CODEC(Delta, ZSTD(3))
)
ENGINE = ReplacingMergeTree(updated_at)
PARTITION BY toYYYYMM(day)
ORDER BY (day, machine, harness, client, project, model)
SETTINGS non_replicated_deduplication_window = 10000;

-- Provenance log for backfill and rollup runs that wrote rows to usage_daily (no TTL).
CREATE TABLE IF NOT EXISTS tokenlayer.usage_daily_runs
(
    ran_at       DateTime64(3, 'UTC')   DEFAULT now64(3) CODEC(Delta, ZSTD(3)),
    kind         LowCardinality(String),
    machine      LowCardinality(String),
    since_day    Nullable(Date),
    cutoff_day   Nullable(Date),
    first_day    Nullable(Date),
    last_day     Nullable(Date),
    source_paths UInt32                 CODEC(T64, ZSTD(3)),
    rows_written UInt64                 CODEC(T64, ZSTD(3))
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ran_at)
ORDER BY (ran_at, kind, machine)
SETTINGS non_replicated_deduplication_window = 10000;
