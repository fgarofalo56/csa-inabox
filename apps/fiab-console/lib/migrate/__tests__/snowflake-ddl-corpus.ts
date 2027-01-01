/**
 * SYNTHETIC Snowflake DDL corpus. It was written by hand for these tests and is
 * customer-SHAPED only: nothing here comes from a customer or a real account.
 *
 * `verdict`, `rows` (section 6 row numbers) and `has` (constructs that must be
 * reported) are hand-written expectations. Do not regenerate them from the
 * implementation: a corpus that copies the code's answers cannot fail.
 */
import type { MigrationVerdict } from '@/lib/migrate/sql-transpile';

export interface CorpusEntry {
  id: string;
  category: 'table' | 'view' | 'procedure' | 'udf' | 'task' | 'stream' | 'stage' | 'pipe' | 'policy' | 'tag' | 'warehouse' | 'grant';
  sql: string;
  verdict: MigrationVerdict;
  rows?: number[];
  has?: string[];
}

const A = 'auto-convertible';
const N = 'needs-review';
const C = 'cannot-match';

export const SNOWFLAKE_CORPUS: CorpusEntry[] = [
  // Tables
  { id: 'tbl-plain', category: 'table', verdict: N, has: ['CREATE TABLE'],
    sql: 'CREATE OR REPLACE TABLE sales.orders (id NUMBER(38,0), placed_at TIMESTAMP_NTZ, note VARCHAR)' },
  { id: 'tbl-transient-variant', category: 'table', verdict: N, has: ['semi-structured/VARIANT'],
    sql: 'CREATE TRANSIENT TABLE raw.events (payload VARIANT) DATA_RETENTION_TIME_IN_DAYS = 1' },
  { id: 'tbl-hybrid', category: 'table', verdict: C, rows: [15],
    sql: 'CREATE OR REPLACE HYBRID TABLE app.sessions (id INT PRIMARY KEY, seen TIMESTAMP_NTZ)' },
  { id: 'tbl-iceberg-managed', category: 'table', verdict: C, rows: [13],
    sql: "CREATE ICEBERG TABLE lake.clicks (id INT) CATALOG = 'SNOWFLAKE' EXTERNAL_VOLUME = 'SNOWFLAKE_MANAGED'" },
  { id: 'tbl-iceberg-own', category: 'table', verdict: N,
    sql: "CREATE ICEBERG TABLE lake.ib (id INT) CATALOG = 'SNOWFLAKE' EXTERNAL_VOLUME = 'my_volume'" },
  { id: 'tbl-search-substring', category: 'table', verdict: C, rows: [16],
    sql: 'ALTER TABLE support.tickets ADD SEARCH OPTIMIZATION ON SUBSTRING(body)' },
  { id: 'tbl-search-equality', category: 'table', verdict: N,
    sql: 'ALTER TABLE support.tickets ADD SEARCH OPTIMIZATION ON EQUALITY(ticket_id)' },

  // Views that convert
  { id: 'view-plain', category: 'view', verdict: A,
    sql: 'CREATE OR REPLACE VIEW mart.v_customers AS SELECT id, name, region FROM core.customers' },
  { id: 'view-nvl', category: 'view', verdict: A, has: ['NVL→COALESCE', 'identifiers'],
    sql: 'CREATE VIEW mart.v_names AS SELECT "Id", NVL(name, \'n/a\') AS display_name FROM core.customers WHERE id > 10' },
  { id: 'view-agg', category: 'view', verdict: A,
    sql: 'CREATE VIEW mart.v_region AS SELECT region, SUM(amount) AS total, COUNT(*) AS n FROM core.sales GROUP BY region' },
  { id: 'view-cte', category: 'view', verdict: A,
    sql: 'CREATE VIEW mart.v_recent AS WITH recent AS (SELECT id, yr FROM core.orders WHERE yr >= 2024) SELECT id FROM recent' },
  { id: 'view-join', category: 'view', verdict: A,
    sql: 'CREATE VIEW mart.v_join AS SELECT a.id, COALESCE(b.score, 0) AS score FROM core.a AS a LEFT JOIN core.b AS b ON a.id = b.id' },
  { id: 'view-iff', category: 'view', verdict: A, has: ['IFF→IIF'],
    sql: 'CREATE VIEW mart.v_qty AS SELECT id, IFF(qty > 0, qty, 0) AS qty_pos FROM core.lines' },
  { id: 'view-case', category: 'view', verdict: A,
    sql: 'CREATE VIEW mart.v_big AS SELECT id, CASE WHEN amount > 100 THEN 1 ELSE 0 END AS is_big FROM core.sales' },
  { id: 'view-cast-decimal', category: 'view', verdict: A,
    sql: 'CREATE VIEW mart.v_money AS SELECT CAST(amount AS DECIMAL(18,2)) AS amount_2dp, TRIM(code) AS code FROM core.sales' },
  { id: 'view-masked-words', category: 'view', verdict: A,
    sql: "CREATE VIEW mart.v_doc AS SELECT id, 'LATERAL FLATTEN x::int PIVOT GENERATOR SECURE VIEW' AS note FROM core.docs -- QUALIFY a::b LIMIT 1\n/* SECURE VIEW ; PIVOT */" },

  // Views and queries that do not
  { id: 'view-cast-colons', category: 'view', verdict: N, has: [':: cast'],
    sql: 'CREATE VIEW mart.v_c AS SELECT amount::NUMBER(10,2) AS a FROM core.sales' },
  { id: 'view-flatten', category: 'view', verdict: N, has: ['LATERAL FLATTEN'],
    sql: 'CREATE VIEW mart.v_f AS SELECT f.value AS item FROM raw.events e, LATERAL FLATTEN(input => e.payload) f' },
  { id: 'view-pivot', category: 'view', verdict: N, has: ['PIVOT/UNPIVOT'],
    sql: "CREATE VIEW mart.v_p AS SELECT * FROM core.monthly PIVOT (SUM(amount) FOR month IN ('JAN', 'FEB'))" },
  { id: 'view-generator', category: 'view', verdict: N, has: ['GENERATOR'],
    sql: 'CREATE VIEW mart.v_cal AS SELECT SEQ4() AS n FROM TABLE(GENERATOR(ROWCOUNT => 365))' },
  { id: 'view-secure', category: 'view', verdict: N, has: ['SECURE VIEW'],
    sql: 'CREATE OR REPLACE SECURE VIEW mart.v_s AS SELECT id FROM core.customers' },
  { id: 'view-secure-materialized', category: 'view', verdict: N, has: ['SECURE VIEW'],
    sql: 'CREATE SECURE MATERIALIZED VIEW mart.mv_s AS SELECT id FROM core.customers' },
  { id: 'view-materialized', category: 'view', verdict: N, has: ['MATERIALIZED VIEW'],
    sql: 'CREATE MATERIALIZED VIEW mart.mv_r AS SELECT region, SUM(amount) AS total FROM core.sales GROUP BY region' },
  { id: 'view-copy-grants', category: 'view', verdict: N, has: ['COPY GRANTS', 'view options'],
    sql: 'CREATE OR REPLACE VIEW mart.v_g COPY GRANTS AS SELECT id FROM core.customers' },
  { id: 'view-column-policy', category: 'view', verdict: N, has: ['masking policy'],
    sql: 'CREATE VIEW mart.v_m (id, email WITH MASKING POLICY gov.mask_email) AS SELECT id, email FROM core.customers' },
  { id: 'view-row-policy', category: 'view', verdict: N, has: ['row access policy'],
    sql: 'CREATE VIEW mart.v_rap WITH ROW ACCESS POLICY gov.by_region ON (region) AS SELECT id, region FROM core.customers' },
  { id: 'view-qualify', category: 'view', verdict: N, has: ['QUALIFY', 'ORDER BY'],
    sql: 'CREATE VIEW mart.v_q AS SELECT id FROM core.t QUALIFY ROW_NUMBER() OVER (PARTITION BY k ORDER BY ts DESC) = 1' },
  { id: 'view-ilike', category: 'view', verdict: N, has: ['pattern match'],
    sql: "CREATE VIEW mart.v_l AS SELECT id FROM core.customers WHERE name ILIKE 'a%'" },
  { id: 'view-variant-path', category: 'view', verdict: N, has: ['variant path'],
    sql: 'CREATE VIEW mart.v_path AS SELECT payload:customer.id AS cid FROM raw.events' },
  { id: 'view-exclude', category: 'view', verdict: N, has: ['SELECT * EXCLUDE/REPLACE/RENAME'],
    sql: 'CREATE VIEW mart.v_x AS SELECT * EXCLUDE (ssn) FROM core.customers' },
  { id: 'view-time-travel', category: 'view', verdict: N, has: ['time travel'],
    sql: 'CREATE VIEW mart.v_tt AS SELECT id FROM core.orders AT(OFFSET => -3600)' },
  { id: 'view-length', category: 'view', verdict: N, has: ['function LENGTH'],
    sql: 'CREATE VIEW mart.v_len AS SELECT LENGTH(code) AS l FROM core.items' },
  { id: 'query-concat-pipe', category: 'view', verdict: N, has: ['|| concatenation'],
    sql: 'SELECT first_name || last_name AS full_name FROM core.people' },
  { id: 'query-account-usage', category: 'view', verdict: C, rows: [24],
    sql: 'SELECT query_id, partitions_scanned, partitions_total FROM snowflake.account_usage.query_history' },
  { id: 'query-operator-stats', category: 'view', verdict: C, rows: [23],
    sql: 'SELECT * FROM TABLE(GET_QUERY_OPERATOR_STATS(LAST_QUERY_ID()))' },
  { id: 'query-agent-fanout', category: 'view', verdict: C, rows: [21],
    sql: 'SELECT DATA_AGENT_RUN(question) FROM support.tickets' },

  // Procedures and functions
  { id: 'proc-sql', category: 'procedure', verdict: N, has: ['stored routine'],
    sql: "CREATE OR REPLACE PROCEDURE ops.purge() RETURNS VARCHAR LANGUAGE SQL AS $$\nBEGIN\n  DELETE FROM ops.log WHERE ts < '2024-01-01';\n  RETURN 'ok';\nEND\n$$" },
  { id: 'proc-scripting-unquoted', category: 'procedure', verdict: N, has: ['stored routine'],
    sql: 'CREATE PROCEDURE ops.touch() RETURNS INT LANGUAGE SQL AS BEGIN\n  SELECT 1;\n  RETURN 1;\nEND' },
  { id: 'proc-javascript', category: 'procedure', verdict: N,
    sql: "CREATE PROCEDURE ops.js() RETURNS STRING LANGUAGE JAVASCRIPT AS 'var a = 1; return a;'" },
  { id: 'udf-sql', category: 'udf', verdict: N,
    sql: "CREATE FUNCTION util.vat(x NUMBER) RETURNS NUMBER AS 'x * 1.2'" },
  { id: 'udf-memoizable', category: 'udf', verdict: C, rows: [10],
    sql: "CREATE FUNCTION util.region_ok(r VARCHAR) RETURNS BOOLEAN MEMOIZABLE AS 'SELECT COUNT(*) > 0 FROM gov.regions WHERE name = r'" },
  { id: 'udaf-python', category: 'udf', verdict: C, rows: [9],
    sql: "CREATE AGGREGATE FUNCTION util.py_median(x FLOAT) RETURNS FLOAT LANGUAGE PYTHON RUNTIME_VERSION = '3.11' HANDLER = 'M' AS $$\nclass M:\n    pass\n$$" },
  { id: 'udf-python-scalar', category: 'udf', verdict: N,
    sql: "CREATE FUNCTION util.py_clean(x VARCHAR) RETURNS VARCHAR LANGUAGE PYTHON RUNTIME_VERSION = '3.11' HANDLER = 'f' AS $$\ndef f(x):\n    return x\n$$" },

  // Tasks, streams, stages, pipes
  { id: 'task', category: 'task', verdict: N,
    sql: "CREATE TASK ops.nightly WAREHOUSE = etl_wh SCHEDULE = 'USING CRON 0 2 * * * UTC' AS CALL ops.purge()" },
  { id: 'stream', category: 'stream', verdict: N,
    sql: 'CREATE STREAM raw.orders_stream ON TABLE raw.orders APPEND_ONLY = TRUE' },
  { id: 'stage', category: 'stage', verdict: N,
    sql: "CREATE STAGE raw.landing URL = 'azure://acct.blob.core.windows.net/landing' STORAGE_INTEGRATION = az_int" },
  { id: 'pipe', category: 'pipe', verdict: N,
    sql: 'CREATE PIPE raw.orders_pipe AUTO_INGEST = TRUE AS COPY INTO raw.orders FROM @raw.landing' },
  { id: 'file-format', category: 'stage', verdict: N,
    sql: 'CREATE FILE FORMAT raw.csv_fmt TYPE = CSV SKIP_HEADER = 1' },

  // Policies and tags
  { id: 'policy-masking', category: 'policy', verdict: N,
    sql: "CREATE MASKING POLICY gov.mask_email AS (v STRING) RETURNS STRING -> CASE WHEN CURRENT_ROLE() = 'PII' THEN v ELSE '***' END" },
  { id: 'policy-row-access', category: 'policy', verdict: N,
    sql: "CREATE ROW ACCESS POLICY gov.by_region AS (r STRING) RETURNS BOOLEAN -> r = 'EU'" },
  { id: 'policy-privacy', category: 'policy', verdict: C, rows: [4],
    sql: "CREATE PRIVACY POLICY gov.dp AS () RETURNS PRIVACY_BUDGET -> PRIVACY_BUDGET(BUDGET_NAME => 'analysts')" },
  { id: 'tag', category: 'tag', verdict: N,
    sql: "CREATE TAG gov.pii ALLOWED_VALUES 'yes', 'no'" },

  // Warehouses and account objects
  { id: 'wh-plain', category: 'warehouse', verdict: N,
    sql: "CREATE WAREHOUSE etl_wh WAREHOUSE_SIZE = 'MEDIUM' AUTO_SUSPEND = 60" },
  { id: 'wh-adaptive', category: 'warehouse', verdict: C, rows: [1],
    sql: 'CREATE ADAPTIVE WAREHOUSE bi_wh' },
  { id: 'wh-snowpark', category: 'warehouse', verdict: C, rows: [12],
    sql: "CREATE WAREHOUSE ml_wh WAREHOUSE_SIZE = 'LARGE' WAREHOUSE_TYPE = 'SNOWPARK-OPTIMIZED'" },
  { id: 'replication-group', category: 'warehouse', verdict: C, rows: [2],
    sql: 'CREATE REPLICATION GROUP dr_rg OBJECT_TYPES = DATABASES ALLOWED_DATABASES = core ALLOWED_ACCOUNTS = org.acct2' },
  { id: 'failover-group', category: 'warehouse', verdict: C, rows: [2],
    sql: 'CREATE FAILOVER GROUP dr_fg OBJECT_TYPES = ROLES ALLOWED_ACCOUNTS = org.acct2' },
  { id: 'rekeying', category: 'warehouse', verdict: C, rows: [7],
    sql: 'ALTER ACCOUNT SET PERIODIC_DATA_REKEYING = TRUE' },
  { id: 'class-instance', category: 'warehouse', verdict: C, rows: [5],
    sql: 'CREATE SNOWFLAKE.CORE.BUDGET ops.team_budget()' },

  // Grants and roles
  { id: 'grant-select', category: 'grant', verdict: N,
    sql: 'GRANT SELECT ON ALL TABLES IN SCHEMA mart TO ROLE analyst' },
  { id: 'grant-role', category: 'grant', verdict: N,
    sql: 'GRANT ROLE analyst TO USER jdoe' },
  { id: 'grant-instance-role', category: 'grant', verdict: C, rows: [5],
    sql: 'GRANT SNOWFLAKE.CORE.BUDGET ROLE ops.team_budget!ADMIN TO ROLE finops' },
  { id: 'secondary-roles-all', category: 'grant', verdict: C, rows: [19],
    sql: 'USE SECONDARY ROLES ALL' },
  { id: 'secondary-roles-none', category: 'grant', verdict: N,
    sql: 'USE SECONDARY ROLES NONE' },
];
