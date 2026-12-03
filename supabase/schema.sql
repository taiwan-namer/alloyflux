-- AlloyFlux / ai-usage-platform — Supabase (Postgres) schema
-- 在 Supabase SQL Editor 整份執行一次即可。

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT,
  hidden INT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_conversations_user_active
  ON conversations(user_id, updated_at DESC)
  WHERE deleted_at IS NULL AND hidden = 0;
CREATE INDEX IF NOT EXISTS idx_conversations_user_trash
  ON conversations(user_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

-- 舊庫升級：軟刪除／隱藏（會議室計費殼）欄位
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS hidden INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  model TEXT,
  source_id TEXT,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  official_cost_points DOUBLE PRECISION,
  charged_points DOUBLE PRECISION,
  quota_label TEXT,
  quota_used_pct DOUBLE PRECISION,
  quota_before_pct DOUBLE PRECISION,
  quota_after_pct DOUBLE PRECISION,
  upstream_model_version TEXT,
  job_id TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('supplier', 'platform')),
  provider TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'api_key',
  encrypted_key TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  monthly_cap_points DOUBLE PRECISION,
  share_limit_pct DOUBLE PRECISION NOT NULL DEFAULT 80,
  quota_json TEXT,
  quota_updated_at BIGINT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  -- 綁定此貨源的平台使用者（供給者／管理員）；派發仍用全部 enabled 貨源
  owner_user_id TEXT,
  -- 夥伴移除採軟刪：停派並從控制台隱藏，用量／分潤歷史仍可對帳
  removed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_sources_owner ON sources(owner_user_id);

CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('topup', 'usage', 'source_usage', 'supplier_earn')),
  amount_points DOUBLE PRECISION NOT NULL,
  ref_id TEXT,
  note TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_usage_ref
  ON ledger(type, ref_id) WHERE type = 'usage' AND ref_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_earn_ref
  ON ledger(type, ref_id) WHERE type = 'supplier_earn' AND ref_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS supplier_accounts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS supplier_nodes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES supplier_accounts(id),
  label TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  credential_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  accepting_jobs INTEGER NOT NULL DEFAULT 1,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  daily_job_limit INTEGER NOT NULL DEFAULT 500,
  jobs_today INTEGER NOT NULL DEFAULT 0,
  jobs_today_date TEXT,
  last_seen_at BIGINT,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_supplier_nodes_account ON supplier_nodes(account_id);

CREATE TABLE IF NOT EXISTS node_capabilities (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES supplier_nodes(id) ON DELETE CASCADE,
  auth_source_type TEXT NOT NULL CHECK (
    auth_source_type IN ('official_api', 'local_model', 'allowed_third_party', 'mock')
  ),
  provider_key TEXT NOT NULL,
  model_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  UNIQUE (node_id, provider_key, model_id)
);
CREATE INDEX IF NOT EXISTS idx_node_caps_node ON node_capabilities(node_id);

CREATE TABLE IF NOT EXISTS node_heartbeats (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES supplier_nodes(id) ON DELETE CASCADE,
  at BIGINT NOT NULL,
  active_jobs INTEGER NOT NULL DEFAULT 0,
  accepting_jobs INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_node_hb_node ON node_heartbeats(node_id, at);

CREATE TABLE IF NOT EXISTS inference_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  messages_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'assigned', 'running', 'completed', 'failed', 'cancelled', 'timeout')
  ),
  assigned_node_id TEXT,
  result_text TEXT,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  platform_cost_points DOUBLE PRECISION,
  charged_points DOUBLE PRECISION,
  supplier_reward_points DOUBLE PRECISION,
  settlement_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (settlement_status IN ('pending', 'settled', 'skipped')),
  settlement_key TEXT UNIQUE,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  assigned_at BIGINT,
  started_at BIGINT,
  completed_at BIGINT,
  timeout_at BIGINT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  signature TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON inference_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_node ON inference_jobs(assigned_node_id, status);

CREATE TABLE IF NOT EXISTS job_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES inference_jobs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error_message TEXT,
  started_at BIGINT NOT NULL,
  finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_job_attempts_job ON job_attempts(job_id);

CREATE TABLE IF NOT EXISTS supplier_earnings (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  reward_points DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_earnings_account ON supplier_earnings(account_id, created_at);

CREATE TABLE IF NOT EXISTS supplier_settlements (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  period_start BIGINT NOT NULL,
  period_end BIGINT NOT NULL,
  total_points DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'paid')),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  api_key TEXT NOT NULL UNIQUE,
  api_key_hint TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'supplier')),
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_api_key ON users(api_key);

CREATE TABLE IF NOT EXISTS redeem_codes (
  code TEXT PRIMARY KEY,
  points DOUBLE PRECISION NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT,
  note TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS redeem_redemptions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL REFERENCES redeem_codes(code),
  user_id TEXT NOT NULL REFERENCES users(id),
  points DOUBLE PRECISION NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (code, user_id)
);

-- 管理員「一鍵更新模型」探測快照（四大訂閱池上游目錄 vs 平台 MODELS）
CREATE TABLE IF NOT EXISTS model_catalog_snapshots (
  id TEXT PRIMARY KEY,
  fetched_at BIGINT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_catalog_snapshots_at ON model_catalog_snapshots(fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_redeem_user ON redeem_redemptions(user_id, created_at);

CREATE TABLE IF NOT EXISTS user_memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  fact TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'fact',
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_user_memories_user_cat ON user_memories(user_id, category, updated_at DESC);
-- 既有庫升級（可重跑）
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'fact';

-- 本串對話狀態筆記（不跟 8 輪視窗丟棄；每輪注入上游）
CREATE TABLE IF NOT EXISTS conversation_states (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  goal TEXT NOT NULL DEFAULT '',
  hard_constraints TEXT NOT NULL DEFAULT '[]',
  decisions TEXT NOT NULL DEFAULT '[]',
  progress TEXT NOT NULL DEFAULT '[]',
  open_questions TEXT NOT NULL DEFAULT '[]',
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  covered_through_created_at BIGINT NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_states_updated
  ON conversation_states(updated_at);

-- 較早對話歷史摘要塊（整則批次吸收後落庫；注入時只帶最近幾塊）
CREATE TABLE IF NOT EXISTS conversation_history_summaries (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  from_created_at BIGINT NOT NULL,
  to_created_at BIGINT NOT NULL,
  from_message_id TEXT,
  to_message_id TEXT,
  summary_text TEXT NOT NULL,
  token_est INTEGER NOT NULL DEFAULT 0,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_history_summaries_conv
  ON conversation_history_summaries(conversation_id, to_created_at DESC);

CREATE TABLE IF NOT EXISTS user_api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  -- 伺服器材料：ak_hmac$… 單向雜湊（遷移前可能殘留 sk_ 明文；見 F7 遷移工具）
  api_key TEXT NOT NULL UNIQUE,
  key_hint TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_user ON user_api_keys(user_id, created_at);
ALTER TABLE user_api_keys ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE user_api_keys ADD COLUMN IF NOT EXISTS revoked_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_user_api_keys_active
  ON user_api_keys(user_id, created_at DESC)
  WHERE status = 'active';

-- Strategy loop（automax ↔ AlloyFlux ↔ Cursor）
CREATE TABLE IF NOT EXISTS strategy_loop_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL DEFAULT '',
  strategy_version TEXT NOT NULL DEFAULT '',
  git_commit TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '{}',
  review_excerpt TEXT NOT NULL DEFAULT '',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  session_id TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
ALTER TABLE strategy_loop_runs ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_strategy_loop_runs_user
  ON strategy_loop_runs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_loop_runs_session
  ON strategy_loop_runs(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  profile_id TEXT NOT NULL DEFAULT '',
  strategy_version TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'collecting',
  model TEXT NOT NULL DEFAULT '',
  pending_instructions_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_sessions_user
  ON strategy_sessions(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS strategy_session_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  structured_json TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_model TEXT;
ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_role TEXT;
ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS speaker_label TEXT;
ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS turn_id TEXT;
ALTER TABLE strategy_session_messages ADD COLUMN IF NOT EXISTS completion_status TEXT;
CREATE INDEX IF NOT EXISTS idx_strategy_session_messages_sess
  ON strategy_session_messages(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS strategy_workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  template_id TEXT NOT NULL DEFAULT 'automax',
  memory_json TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_strategy_workspaces_user
  ON strategy_workspaces(user_id, updated_at DESC);

ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT '';
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS topic TEXT NOT NULL DEFAULT '';
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '';
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS summary_updated_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS auto_dispatch INT NOT NULL DEFAULT 1;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS pause_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS models_json TEXT;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS template_id TEXT;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock TEXT;
ALTER TABLE strategy_sessions ADD COLUMN IF NOT EXISTS turn_lock_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_strategy_sessions_workspace
  ON strategy_sessions(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS strategy_dispatch_items (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  instruction_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  dispatched_at BIGINT,
  done_at BIGINT,
  started_at BIGINT,
  executing_at BIGINT,
  reported_at BIGINT
);
ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS started_at BIGINT;
ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS executing_at BIGINT;
ALTER TABLE strategy_dispatch_items ADD COLUMN IF NOT EXISTS reported_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_strategy_dispatch_session
  ON strategy_dispatch_items(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_dispatch_user_status
  ON strategy_dispatch_items(user_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS strategy_loop_plans (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_code',
  hypotheses_json TEXT NOT NULL DEFAULT '[]',
  change_requests_json TEXT NOT NULL DEFAULT '[]',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  raw_analysis TEXT NOT NULL DEFAULT '',
  round_index INT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_loop_plans_user_status
  ON strategy_loop_plans(user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_loop_code_results (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  files_changed_json TEXT NOT NULL DEFAULT '[]',
  checks_ok INT NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_loop_code_results_plan
  ON strategy_loop_code_results(plan_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_loop_retros (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  window_hours INT NOT NULL DEFAULT 12,
  summary_json TEXT NOT NULL DEFAULT '{}',
  next_hypotheses_json TEXT NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_loop_retros_user
  ON strategy_loop_retros(user_id, created_at DESC);

-- Runner heartbeat／選夾（runtime：lib/local-runner.ts）
CREATE TABLE IF NOT EXISTS local_runners (
  user_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL DEFAULT '',
  root_dirs TEXT NOT NULL DEFAULT '[]',
  folders TEXT NOT NULL DEFAULT '[]',
  executors TEXT NOT NULL DEFAULT '[]',
  last_seen_at BIGINT NOT NULL DEFAULT 0,
  pending_setup TEXT NOT NULL DEFAULT '',
  setup_status TEXT NOT NULL DEFAULT ''
);
ALTER TABLE local_runners ADD COLUMN IF NOT EXISTS pending_setup TEXT NOT NULL DEFAULT '';
ALTER TABLE local_runners ADD COLUMN IF NOT EXISTS setup_status TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS strategy_session_reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'analysis',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  chars INT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_session_reports_sess
  ON strategy_session_reports(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  stages_json TEXT NOT NULL DEFAULT '[]',
  quick_prompts_json TEXT NOT NULL DEFAULT '[]',
  recommended_models_json TEXT NOT NULL DEFAULT '[]',
  system_prompt TEXT NOT NULL DEFAULT '',
  stream_lead_preface TEXT NOT NULL DEFAULT '',
  enabled INT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 100,
  is_builtin INT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompt_cache_sticky (
  sticky_key TEXT PRIMARY KEY,
  preferred_source_id TEXT,
  turn_state TEXT,
  updated_at BIGINT NOT NULL
);
