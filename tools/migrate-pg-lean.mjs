#!/usr/bin/env node
/**
 * 輕量搬家腳本：從舊 Postgres（OLD_DATABASE_URL / DATABASE_URL）複製完整 schema、
 * 所有核心帳號／API Key／訂閱池／點數／工作區表，加上指定要保留的活躍會議室，
 * 到新的免費 Postgres（NEW_DATABASE_URL）。
 *
 * 用法：
 *   NEW_DATABASE_URL="postgresql://..." node --env-file=.env.production.local tools/migrate-pg-lean.mjs
 */
import postgres from "postgres";

const oldUrl = (process.env.OLD_DATABASE_URL || process.env.DATABASE_URL || "").trim();
const newUrl = (process.env.NEW_DATABASE_URL || "").trim();
if (!oldUrl || !newUrl) {
  console.error("Missing OLD_DATABASE_URL/DATABASE_URL or NEW_DATABASE_URL");
  process.exit(1);
}

const KEEP_SESSIONS = (process.env.KEEP_SESSIONS || "sess_ee53908e402b493a9bef,sess_8f68823af6fd450eb664")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const FULL_COPY_TABLES = new Set([
  "users",
  "user_api_keys",
  "sources",
  "ledger",
  "user_memories",
  "local_runners",
  "strategy_workspaces",
  "strategy_templates",
  "model_catalog_snapshots",
  "codex_turn_states",
  "prompt_cache_sticky",
  "redeem_codes",
  "redeem_redemptions",
  "supplier_accounts",
  "supplier_earnings",
  "supplier_nodes",
  "supplier_settlements",
]);

const oldSql = postgres(oldUrl, { max: 1, max_pipeline: 1, prepare: false, ssl: "require", connect_timeout: 15 });
const newSql = postgres(newUrl, { max: 1, max_pipeline: 1, prepare: false, ssl: "require", connect_timeout: 15 });

async function buildCreateTableSql(tableName) {
  const cols = await oldSql`
    SELECT
      a.attname AS col_name,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS col_type,
      a.attnotnull AS not_null,
      pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS col_default
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef ad ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
    WHERE a.attrelid = (${`public."${tableName}"`})::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum
  `;
  const pks = await oldSql`
    SELECT a.attname AS col_name
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = (${`public."${tableName}"`})::regclass AND i.indisprimary
    ORDER BY array_position(i.indkey, a.attnum)
  `;
  const defs = cols.map((c) => {
    const parts = [`"${c.col_name}"`, c.col_type];
    if (c.col_default !== null) parts.push(`DEFAULT ${c.col_default}`);
    if (c.not_null) parts.push("NOT NULL");
    return "  " + parts.join(" ");
  });
  if (pks.length) {
    defs.push(`  PRIMARY KEY (${pks.map((p) => `"${p.col_name}"`).join(", ")})`);
  }
  return `CREATE TABLE IF NOT EXISTS public."${tableName}" (\n${defs.join(",\n")}\n)`;
}

async function copyRows(tableName, rows, batchSize = 200) {
  if (!rows.length) return 0;
  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => `"${c}"`).join(", ");
  let inserted = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const values = [];
    const placeholders = chunk.map((row, rIdx) => {
      const ph = cols.map((c, cIdx) => {
        values.push(row[c] === undefined ? null : row[c]);
        return `$${rIdx * cols.length + cIdx + 1}`;
      });
      return `(${ph.join(", ")})`;
    });
    const q = `INSERT INTO public."${tableName}" (${colList}) VALUES ${placeholders.join(", ")} ON CONFLICT DO NOTHING`;
    await newSql.unsafe(q, values);
    inserted += chunk.length;
  }
  return inserted;
}

try {
  // 1. Recreate all public tables & non-PK indexes on new DB
  const tables = await oldSql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
  console.log(`Found ${tables.length} public tables. Creating schema on Neon...`);
  for (const { tablename } of tables) {
    const ddl = await buildCreateTableSql(tablename);
    await newSql.unsafe(ddl);
  }
  const indexes = await oldSql`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND indexname NOT LIKE '%_pkey'
  `;
  for (const { indexdef } of indexes) {
    const safeDef = indexdef.replace(/^CREATE (UNIQUE )?INDEX /i, "CREATE $1INDEX IF NOT EXISTS ");
    await newSql.unsafe(safeDef).catch(() => {});
  }
  console.log("Schema + indexes ready on Neon.");

  // 2. Copy all core tables in full
  for (const t of FULL_COPY_TABLES) {
    const exists = tables.some((x) => x.tablename === t);
    if (!exists) continue;
    const rows = await oldSql.unsafe(`SELECT * FROM public."${t}"`);
    const n = await copyRows(t, rows);
    if (n > 0) console.log(`  [FULL] ${t.padEnd(28)} -> ${n} rows`);
  }

  // 3. Copy selected active strategy sessions + their messages, reports, dispatches
  if (KEEP_SESSIONS.length) {
    const sessRows = await oldSql`SELECT * FROM public.strategy_sessions WHERE id = ANY(${KEEP_SESSIONS})`;
    console.log(`  [KEEP] strategy_sessions            -> ${await copyRows("strategy_sessions", sessRows)} rows`);
    const msgRows = await oldSql`SELECT * FROM public.strategy_session_messages WHERE session_id = ANY(${KEEP_SESSIONS}) ORDER BY created_at ASC`;
    console.log(`  [KEEP] strategy_session_messages    -> ${await copyRows("strategy_session_messages", msgRows, 100)} rows`);
    const repRows = await oldSql`SELECT * FROM public.strategy_session_reports WHERE session_id = ANY(${KEEP_SESSIONS}) ORDER BY created_at ASC`;
    console.log(`  [KEEP] strategy_session_reports     -> ${await copyRows("strategy_session_reports", repRows, 50)} rows`);
    const dispRows = await oldSql`SELECT * FROM public.strategy_dispatch_items WHERE session_id = ANY(${KEEP_SESSIONS}) ORDER BY created_at ASC`;
    console.log(`  [KEEP] strategy_dispatch_items      -> ${await copyRows("strategy_dispatch_items", dispRows, 100)} rows`);
  }

  // 4. Copy latest 30 regular conversations + their messages
  const convRows = await oldSql`SELECT * FROM public.conversations ORDER BY updated_at DESC LIMIT 30`;
  const convIds = convRows.map((c) => c.id);
  console.log(`  [RECENT] conversations              -> ${await copyRows("conversations", convRows)} rows`);
  if (convIds.length) {
    const cMsgs = await oldSql`SELECT * FROM public.messages WHERE conversation_id = ANY(${convIds}) ORDER BY created_at ASC`;
    console.log(`  [RECENT] messages                   -> ${await copyRows("messages", cMsgs, 100)} rows`);
  }

  // 5. Verify final DB size on Neon
  const [sz] = await newSql`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size`;
  const [uCnt] = await newSql`SELECT count(*)::int AS c FROM public.users`;
  const [sCnt] = await newSql`SELECT count(*)::int AS c FROM public.sources`;
  const [kCnt] = await newSql`SELECT count(*)::int AS c FROM public.user_api_keys`;
  const [rCnt] = await newSql`SELECT count(*)::int AS c FROM public.strategy_sessions`;
  console.log("\nMIGRATION_COMPLETE:", { db_size: sz.db_size, users: uCnt.c, sources: sCnt.c, api_keys: kCnt.c, sessions: rCnt.c });
} finally {
  await oldSql.end();
  await newSql.end();
}
