import { Router } from 'express';
import { getSupabaseAdmin } from '../database/supabase.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import {
  extractDeviceTokenFromHeaders,
  generateDeviceToken,
  hashDeviceToken,
  sanitizeHardwareDeviceRow,
  validateAndNormalizeHardwareReadings,
  type BoundHardwareDevice,
  type HardwareConnectionStatus,
} from '../services/hardwareIngestService.ts';

const router = Router();

const MISSING_HARDWARE_TABLES_MSG =
  'Hardware tables (public.hardware_devices / public.hardware_readings) are not yet created in Supabase. Run supabase/migrations/20261201_hardware_tables.sql in Supabase SQL Editor first.';

function isMissingTableError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = err.code || '';
  const msg = (err.message || '').toLowerCase();
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist')
  );
}

router.get('/devices', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const { data, error } = await admin
      .from('hardware_devices')
      .select(
        'id, user_id, device_id, device_name, bpm_sensor_model, gyro_sensor_model, connection_status, wifi_rssi, battery_pct, firmware_version, last_seen, created_at, updated_at',
      )
      .eq('user_id', req.user!.id)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    const devices = (data || []).map((row) => sanitizeHardwareDeviceRow(row as Record<string, unknown>));
    res.json({ devices });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to list hardware devices.',
    });
  }
});

router.post('/devices/register', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const rawDeviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
    const deviceId = rawDeviceId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);

    if (!deviceId || deviceId.length < 2) {
      res.status(400).json({
        error: 'A valid device_id (2-64 alphanumeric/hyphen characters) is required.',
      });
      return;
    }

    const deviceName =
      typeof body.device_name === 'string' && body.device_name.trim()
        ? body.device_name.trim().slice(0, 80)
        : 'ESP32 Health Node';
    const bpmSensorModel =
      typeof body.bpm_sensor_model === 'string' && body.bpm_sensor_model.trim()
        ? body.bpm_sensor_model.trim().slice(0, 64)
        : null;
    const gyroSensorModel =
      typeof body.gyro_sensor_model === 'string' && body.gyro_sensor_model.trim()
        ? body.gyro_sensor_model.trim().slice(0, 64)
        : null;
    const firmwareVersion =
      typeof body.firmware_version === 'string' && body.firmware_version.trim()
        ? body.firmware_version.trim().slice(0, 32)
        : null;

    const { rawToken, tokenHash } = generateDeviceToken();

    const { data, error } = await admin
      .from('hardware_devices')
      .upsert(
        {
          user_id: req.user!.id,
          device_id: deviceId,
          device_name: deviceName,
          bpm_sensor_model: bpmSensorModel,
          gyro_sensor_model: gyroSensorModel,
          firmware_version: firmwareVersion,
          device_token_hash: tokenHash,
          connection_status: 'not_connected',
        },
        { onConflict: 'user_id,device_id' },
      )
      .select(
        'id, user_id, device_id, device_name, bpm_sensor_model, gyro_sensor_model, connection_status, wifi_rssi, battery_pct, firmware_version, last_seen, created_at, updated_at',
      )
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    res.status(201).json({
      device: sanitizeHardwareDeviceRow(data as Record<string, unknown>),
      deviceToken: rawToken,
      notice: 'Store this deviceToken in your ESP32 firmware now; only its SHA-256 hash is kept server-side.',
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to register hardware device.',
    });
  }
});

router.post('/devices/:deviceId/rotate-token', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const { rawToken, tokenHash } = generateDeviceToken();
    const { data, error } = await admin
      .from('hardware_devices')
      .update({ device_token_hash: tokenHash })
      .eq('user_id', req.user!.id)
      .eq('device_id', req.params.deviceId)
      .select(
        'id, user_id, device_id, device_name, bpm_sensor_model, gyro_sensor_model, connection_status, wifi_rssi, battery_pct, firmware_version, last_seen, created_at, updated_at',
      )
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    if (!data) {
      res.status(404).json({ error: 'Hardware device not found for this account.' });
      return;
    }

    res.json({
      device: sanitizeHardwareDeviceRow(data as Record<string, unknown>),
      deviceToken: rawToken,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to rotate device token.',
    });
  }
});

router.post('/devices/:deviceId/status', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const requested = String((req.body as { connection_status?: string })?.connection_status || '');
    const allowed: HardwareConnectionStatus[] = [
      'not_connected',
      'connecting',
      'connected',
      'device_offline',
      'connection_error',
    ];
    if (!allowed.includes(requested as HardwareConnectionStatus)) {
      res.status(400).json({ error: 'Invalid connection_status value.' });
      return;
    }

    const { data, error } = await admin
      .from('hardware_devices')
      .update({ connection_status: requested })
      .eq('user_id', req.user!.id)
      .eq('device_id', req.params.deviceId)
      .select(
        'id, user_id, device_id, device_name, bpm_sensor_model, gyro_sensor_model, connection_status, wifi_rssi, battery_pct, firmware_version, last_seen, created_at, updated_at',
      )
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    if (!data) {
      res.status(404).json({ error: 'Hardware device not found for this account.' });
      return;
    }

    res.json({ device: sanitizeHardwareDeviceRow(data as Record<string, unknown>) });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to update hardware device status.',
    });
  }
});

router.delete('/devices/:deviceId', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const { error } = await admin
      .from('hardware_devices')
      .delete()
      .eq('user_id', req.user!.id)
      .eq('device_id', req.params.deviceId);

    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    res.json({ deleted: true, deviceId: req.params.deviceId });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to delete hardware device.',
    });
  }
});

/**
 * Secure, authenticated ESP32 telemetry ingestion endpoint.
 * Accepts either:
 *  - Per-device API token via `X-Device-Token` or `Authorization: Bearer ltw_dev_...`
 *  - Authenticated Supabase user JWT via `Authorization: Bearer <jwt>` + owned `device_id`
 */
router.post('/ingest', async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase backend is not configured.' });
      return;
    }

    let boundDevice: BoundHardwareDevice | null = null;
    const rawDeviceToken = extractDeviceTokenFromHeaders(req.headers);

    if (rawDeviceToken) {
      const tokenHash = hashDeviceToken(rawDeviceToken);
      const { data, error } = await admin
        .from('hardware_devices')
        .select('id, user_id, device_id, device_name, connection_status')
        .eq('device_token_hash', tokenHash)
        .maybeSingle();

      if (error) {
        if (isMissingTableError(error)) {
          res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
          return;
        }
        throw new Error(error.message);
      }
      if (!data) {
        res.status(401).json({ error: 'Invalid or revoked hardware device token.' });
        return;
      }
      boundDevice = data as BoundHardwareDevice;
    } else {
      const authHeader = req.headers.authorization || '';
      const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!jwt) {
        res.status(401).json({
          error: 'Authentication required. Provide X-Device-Token or Bearer authorization.',
        });
        return;
      }

      const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
      if (userErr || !userData?.user) {
        res.status(401).json({ error: 'Invalid or expired authentication token.' });
        return;
      }

      const targetDeviceId =
        typeof (req.body as { device_id?: unknown })?.device_id === 'string'
          ? (req.body as { device_id: string }).device_id.trim()
          : '';
      if (!targetDeviceId) {
        res.status(400).json({ error: 'device_id is required when authenticating with a user session.' });
        return;
      }

      const { data: devData, error: devErr } = await admin
        .from('hardware_devices')
        .select('id, user_id, device_id, device_name, connection_status')
        .eq('user_id', userData.user.id)
        .eq('device_id', targetDeviceId)
        .maybeSingle();

      if (devErr) {
        if (isMissingTableError(devErr)) {
          res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
          return;
        }
        throw new Error(devErr.message);
      }
      if (!devData) {
        res.status(403).json({
          error: 'Hardware device is not registered to the authenticated account.',
        });
        return;
      }
      boundDevice = devData as BoundHardwareDevice;
    }

    let normalized;
    try {
      normalized = validateAndNormalizeHardwareReadings(req.body, boundDevice);
    } catch (validationErr) {
      res.status(400).json({
        error: validationErr instanceof Error ? validationErr.message : 'Invalid sensor payload.',
      });
      return;
    }

    const { error: insertErr } = await admin
      .from('hardware_readings')
      .upsert(normalized.rows, {
        onConflict: 'user_id,device_id,recorded_at',
        ignoreDuplicates: true,
      });

    if (insertErr) {
      if (isMissingTableError(insertErr)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(insertErr.message);
    }

    const deviceUpdate: Record<string, unknown> = {
      connection_status: 'receiving_data',
      last_seen: new Date().toISOString(),
    };
    if (normalized.latestRssi !== null) deviceUpdate.wifi_rssi = normalized.latestRssi;
    if (normalized.latestBatteryPct !== null) deviceUpdate.battery_pct = normalized.latestBatteryPct;

    await admin
      .from('hardware_devices')
      .update(deviceUpdate)
      .eq('id', boundDevice.id)
      .eq('user_id', boundDevice.user_id);

    res.status(201).json({
      ingested: normalized.rows.length,
      device_id: boundDevice.device_id,
      latest_recorded_at: normalized.latestRecordedAt,
      connection_status: 'receiving_data',
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to ingest hardware sensor readings.',
    });
  }
});

router.get('/readings', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(503).json({ error: 'Supabase admin client is not configured.' });
      return;
    }

    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.trim() : undefined;
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : undefined;
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : undefined;
    const limit = Math.min(Math.max(Number(req.query.limit) || 250, 1), 2000);

    let query = admin
      .from('hardware_readings')
      .select('*')
      .eq('user_id', req.user!.id)
      .order('recorded_at', { ascending: false })
      .limit(limit);

    if (deviceId) query = query.eq('device_id', deviceId);
    if (sessionId) query = query.eq('session_id', sessionId);
    if (startDate) query = query.gte('recorded_at', startDate);
    if (endDate) query = query.lte('recorded_at', endDate);

    const { data, error } = await query;
    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({ error: MISSING_HARDWARE_TABLES_MSG, code: 'MIGRATION_REQUIRED' });
        return;
      }
      throw new Error(error.message);
    }

    res.json({ readings: data || [], count: (data || []).length });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to fetch hardware readings.',
    });
  }
});

export default router;
