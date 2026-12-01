-- =============================================================================
-- LifeTwin AI — Additive ESP32 + AD8232 USB Serial ECG Session Storage
-- Stores ECG monitoring sessions and batched waveform chunks with strict RLS.
-- Safe to run multiple times (idempotent & non-destructive).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. ECG Monitoring Sessions
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ecg_sessions (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL DEFAULT 'esp32-ad8232-usb',
  device_name TEXT NOT NULL DEFAULT 'ESP32 + AD8232 ECG (USB Serial)',
  port_label TEXT,
  baud_rate INTEGER NOT NULL DEFAULT 115200,
  start_time TIMESTAMPTZ NOT NULL,
  end_time TIMESTAMPTZ NOT NULL,
  duration_seconds NUMERIC(10,2) NOT NULL DEFAULT 0,
  sampling_hz NUMERIC(6,2) NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  valid_bpm_count INTEGER NOT NULL DEFAULT 0,
  avg_bpm NUMERIC(6,2) CHECK (avg_bpm IS NULL OR (avg_bpm >= 25 AND avg_bpm <= 250)),
  min_bpm NUMERIC(6,2) CHECK (min_bpm IS NULL OR (min_bpm >= 25 AND min_bpm <= 250)),
  max_bpm NUMERIC(6,2) CHECK (max_bpm IS NULL OR (max_bpm >= 25 AND max_bpm <= 250)),
  avg_rr_ms NUMERIC(8,2) CHECK (avg_rr_ms IS NULL OR (avg_rr_ms >= 200 AND avg_rr_ms <= 3000)),
  lead_off_events INTEGER NOT NULL DEFAULT 0,
  lead_off_log JSONB NOT NULL DEFAULT '[]'::jsonb,
  bpm_readings JSONB NOT NULL DEFAULT '[]'::jsonb,
  signal_quality_score INTEGER NOT NULL DEFAULT 0 CHECK (signal_quality_score >= 0 AND signal_quality_score <= 100),
  signal_quality_label TEXT NOT NULL DEFAULT 'No Signal',
  malformed_packet_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- -----------------------------------------------------------------------------
-- 2. Batched ECG Waveform Sample Chunks (avoids single-sample DB write storms)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ecg_sample_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id TEXT NOT NULL REFERENCES public.ecg_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  batch_index INTEGER NOT NULL,
  start_timestamp_ms BIGINT NOT NULL DEFAULT 0,
  end_timestamp_ms BIGINT NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  samples JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ecg_sample_batches_session_idx_unique UNIQUE (session_id, batch_index)
);

-- -----------------------------------------------------------------------------
-- 3. Indexes
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_ecg_sessions_user_start
  ON public.ecg_sessions (user_id, start_time DESC);

CREATE INDEX IF NOT EXISTS idx_ecg_sample_batches_session
  ON public.ecg_sample_batches (session_id, batch_index ASC);

CREATE INDEX IF NOT EXISTS idx_ecg_sample_batches_user
  ON public.ecg_sample_batches (user_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 4. Row Level Security & Grants
-- -----------------------------------------------------------------------------
ALTER TABLE public.ecg_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ecg_sample_batches ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ecg_sessions FROM anon;
REVOKE ALL ON public.ecg_sample_batches FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.ecg_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ecg_sample_batches TO authenticated;

DROP POLICY IF EXISTS "ecg_sessions_select_own" ON public.ecg_sessions;
CREATE POLICY "ecg_sessions_select_own"
  ON public.ecg_sessions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ecg_sessions_insert_own" ON public.ecg_sessions;
CREATE POLICY "ecg_sessions_insert_own"
  ON public.ecg_sessions
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "ecg_sessions_update_own" ON public.ecg_sessions;
CREATE POLICY "ecg_sessions_update_own"
  ON public.ecg_sessions
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "ecg_sessions_delete_own" ON public.ecg_sessions;
CREATE POLICY "ecg_sessions_delete_own"
  ON public.ecg_sessions
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ecg_sample_batches_select_own" ON public.ecg_sample_batches;
CREATE POLICY "ecg_sample_batches_select_own"
  ON public.ecg_sample_batches
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ecg_sample_batches_insert_own" ON public.ecg_sample_batches;
CREATE POLICY "ecg_sample_batches_insert_own"
  ON public.ecg_sample_batches
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.ecg_sessions s
      WHERE s.id = session_id
        AND s.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "ecg_sample_batches_delete_own" ON public.ecg_sample_batches;
CREATE POLICY "ecg_sample_batches_delete_own"
  ON public.ecg_sample_batches
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);
