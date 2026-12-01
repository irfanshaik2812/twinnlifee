-- =============================================================================
-- LifeTwin AI — Additive ESP32 Hardware Telemetry Migration
-- Creates public.hardware_devices and public.hardware_readings strictly
-- separated from Smartwatch browser-local ZIP/CSV/JSON data.
-- Safe to run multiple times (idempotent & non-destructive).
-- =============================================================================

-- Ensure UUID generation helper is available
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Registered ESP32 Hardware Devices
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hardware_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT 'ESP32 Health Node',
  bpm_sensor_model TEXT,
  gyro_sensor_model TEXT,
  device_token_hash TEXT NOT NULL,
  connection_status TEXT NOT NULL DEFAULT 'not_connected'
    CHECK (
      connection_status IN (
        'not_connected',
        'connecting',
        'connected',
        'receiving_data',
        'device_offline',
        'connection_error'
      )
    ),
  wifi_rssi INTEGER CHECK (wifi_rssi IS NULL OR (wifi_rssi >= -120 AND wifi_rssi <= 0)),
  battery_pct NUMERIC(5,2) CHECK (battery_pct IS NULL OR (battery_pct >= 0 AND battery_pct <= 100)),
  firmware_version TEXT,
  last_seen TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hardware_devices_user_device_unique UNIQUE (user_id, device_id)
);

-- -----------------------------------------------------------------------------
-- 2. ESP32 Hardware Sensor Readings (BPM + Gyroscope X/Y/Z + Activity)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hardware_readings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  hardware_device_id UUID NOT NULL REFERENCES public.hardware_devices(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'esp32_hardware',
  session_id TEXT,
  heart_rate NUMERIC(6,2) CHECK (heart_rate IS NULL OR (heart_rate >= 25 AND heart_rate <= 250)),
  spo2 NUMERIC(5,2) CHECK (spo2 IS NULL OR (spo2 >= 50 AND spo2 <= 100)),
  gyro_x NUMERIC(10,4),
  gyro_y NUMERIC(10,4),
  gyro_z NUMERIC(10,4),
  activity TEXT,
  battery_pct NUMERIC(5,2) CHECK (battery_pct IS NULL OR (battery_pct >= 0 AND battery_pct <= 100)),
  wifi_rssi INTEGER CHECK (wifi_rssi IS NULL OR (wifi_rssi >= -120 AND wifi_rssi <= 0)),
  recorded_at TIMESTAMPTZ NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hardware_readings_dedupe_unique UNIQUE (user_id, device_id, recorded_at)
);

-- -----------------------------------------------------------------------------
-- 3. Indexes for Fast Timeline, Session, and Token Lookup
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_hardware_devices_user_id
  ON public.hardware_devices (user_id);

CREATE INDEX IF NOT EXISTS idx_hardware_devices_token_hash
  ON public.hardware_devices (device_token_hash);

CREATE INDEX IF NOT EXISTS idx_hardware_readings_user_recorded_at
  ON public.hardware_readings (user_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_hardware_readings_device_recorded_at
  ON public.hardware_readings (hardware_device_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_hardware_readings_session_id
  ON public.hardware_readings (user_id, session_id, recorded_at DESC)
  WHERE session_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. Updated-at Maintenance Trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_hardware_devices_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hardware_devices_updated_at ON public.hardware_devices;
CREATE TRIGGER trg_hardware_devices_updated_at
  BEFORE UPDATE ON public.hardware_devices
  FOR EACH ROW
  EXECUTE FUNCTION public.set_hardware_devices_updated_at();

-- -----------------------------------------------------------------------------
-- 5. Row Level Security (Strict Per-User Isolation) & Grants
-- -----------------------------------------------------------------------------
ALTER TABLE public.hardware_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hardware_readings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.hardware_devices FROM anon;
REVOKE ALL ON public.hardware_readings FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.hardware_devices TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hardware_readings TO authenticated;

-- Policies for public.hardware_devices
DROP POLICY IF EXISTS "hardware_devices_select_own" ON public.hardware_devices;
CREATE POLICY "hardware_devices_select_own"
  ON public.hardware_devices
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "hardware_devices_insert_own" ON public.hardware_devices;
CREATE POLICY "hardware_devices_insert_own"
  ON public.hardware_devices
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "hardware_devices_update_own" ON public.hardware_devices;
CREATE POLICY "hardware_devices_update_own"
  ON public.hardware_devices
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "hardware_devices_delete_own" ON public.hardware_devices;
CREATE POLICY "hardware_devices_delete_own"
  ON public.hardware_devices
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- Policies for public.hardware_readings
DROP POLICY IF EXISTS "hardware_readings_select_own" ON public.hardware_readings;
CREATE POLICY "hardware_readings_select_own"
  ON public.hardware_readings
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "hardware_readings_insert_own" ON public.hardware_readings;
CREATE POLICY "hardware_readings_insert_own"
  ON public.hardware_readings
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.hardware_devices d
      WHERE d.id = hardware_device_id
        AND d.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "hardware_readings_update_own" ON public.hardware_readings;
CREATE POLICY "hardware_readings_update_own"
  ON public.hardware_readings
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.hardware_devices d
      WHERE d.id = hardware_device_id
        AND d.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "hardware_readings_delete_own" ON public.hardware_readings;
CREATE POLICY "hardware_readings_delete_own"
  ON public.hardware_readings
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 6. Enable Supabase Realtime for Live Telemetry Updates
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.hardware_devices;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.hardware_readings;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;
END
$$;
