import crypto from 'crypto';

export type HardwareConnectionStatus =
  | 'not_connected'
  | 'connecting'
  | 'connected'
  | 'receiving_data'
  | 'device_offline'
  | 'connection_error';

export interface BoundHardwareDevice {
  id: string;
  user_id: string;
  device_id: string;
  device_name: string;
  connection_status?: HardwareConnectionStatus;
  last_seen?: string | null;
  wifi_rssi?: number | null;
  battery_pct?: number | null;
  bpm_sensor_model?: string | null;
  gyro_sensor_model?: string | null;
  firmware_version?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface NormalizedHardwareReadingRow {
  user_id: string;
  hardware_device_id: string;
  device_id: string;
  source: string;
  session_id: string | null;
  heart_rate: number | null;
  spo2: number | null;
  gyro_x: number | null;
  gyro_y: number | null;
  gyro_z: number | null;
  activity: string | null;
  battery_pct: number | null;
  wifi_rssi: number | null;
  recorded_at: string;
}

export interface RawHardwareReadingPayload {
  device_id?: unknown;
  source?: unknown;
  session_id?: unknown;
  heart_rate?: unknown;
  bpm?: unknown;
  spo2?: unknown;
  gyro_x?: unknown;
  gyro_y?: unknown;
  gyro_z?: unknown;
  activity?: unknown;
  battery_pct?: unknown;
  wifi_rssi?: unknown;
  recorded_at?: unknown;
}

const MAX_BATCH_SIZE = 100;
const STALE_OFFLINE_THRESHOLD_MS = 60_000;

export function hashDeviceToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

export function generateDeviceToken(): { rawToken: string; tokenHash: string } {
  const rawToken = `ltw_dev_${crypto.randomBytes(24).toString('base64url')}`;
  return {
    rawToken,
    tokenHash: hashDeviceToken(rawToken),
  };
}

export function extractDeviceTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const xDevice = headers['x-device-token'];
  if (typeof xDevice === 'string' && xDevice.trim()) {
    return xDevice.trim();
  }
  if (Array.isArray(xDevice) && xDevice[0]?.trim()) {
    return xDevice[0].trim();
  }

  const authHeader = headers.authorization;
  const authStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof authStr === 'string' && authStr.startsWith('Bearer ')) {
    const token = authStr.slice(7).trim();
    if (token.startsWith('ltw_dev_')) {
      return token;
    }
  }
  return null;
}

function parseOptionalFiniteNumber(value: unknown, fieldName: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for "${fieldName}".`);
  }
  return num;
}

function parseOptionalRecordedAt(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return new Date().toISOString();
  }
  const date = new Date(String(value).trim());
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid recorded_at timestamp. Expected ISO-8601 date string.');
  }
  const nowMs = Date.now();
  if (date.getTime() > nowMs + 10 * 60 * 1000) {
    throw new Error('recorded_at timestamp cannot be more than 10 minutes in the future.');
  }
  if (date.getUTCFullYear() < 2020 || date.getUTCFullYear() > 2100) {
    throw new Error('recorded_at year out of valid range (2020-2100).');
  }
  return date.toISOString();
}

export function validateAndNormalizeHardwareReadings(
  body: unknown,
  device: BoundHardwareDevice,
): {
  rows: NormalizedHardwareReadingRow[];
  latestRssi: number | null;
  latestBatteryPct: number | null;
  latestRecordedAt: string;
} {
  if (!body || typeof body !== 'object') {
    throw new Error('Request body must be a JSON object.');
  }

  const root = body as Record<string, unknown>;
  if (
    typeof root.device_id === 'string' &&
    root.device_id.trim() &&
    root.device_id.trim() !== device.device_id
  ) {
    throw new Error(
      `Payload device_id "${root.device_id.trim()}" does not match authenticated device "${device.device_id}".`,
    );
  }

  const rawItems: RawHardwareReadingPayload[] = Array.isArray(root.readings)
    ? (root.readings as RawHardwareReadingPayload[])
    : [root as RawHardwareReadingPayload];

  if (rawItems.length === 0) {
    throw new Error('At least one sensor reading is required.');
  }
  if (rawItems.length > MAX_BATCH_SIZE) {
    throw new Error(`Batch size exceeds maximum of ${MAX_BATCH_SIZE} readings per request.`);
  }

  const rootSessionId =
    typeof root.session_id === 'string' && root.session_id.trim()
      ? root.session_id.trim().slice(0, 80)
      : null;
  const rootWifiRssi = parseOptionalFiniteNumber(root.wifi_rssi, 'wifi_rssi');
  const rootBatteryPct = parseOptionalFiniteNumber(root.battery_pct, 'battery_pct');

  const rows: NormalizedHardwareReadingRow[] = [];
  const seenTimestamps = new Set<string>();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`Reading at index ${i} must be an object.`);
    }

    if (
      typeof item.device_id === 'string' &&
      item.device_id.trim() &&
      item.device_id.trim() !== device.device_id
    ) {
      throw new Error(
        `Reading at index ${i} device_id "${item.device_id.trim()}" does not match "${device.device_id}".`,
      );
    }

    const heartRate = parseOptionalFiniteNumber(item.heart_rate ?? item.bpm, 'heart_rate');
    const spo2 = parseOptionalFiniteNumber(item.spo2, 'spo2');
    const gyroX = parseOptionalFiniteNumber(item.gyro_x, 'gyro_x');
    const gyroY = parseOptionalFiniteNumber(item.gyro_y, 'gyro_y');
    const gyroZ = parseOptionalFiniteNumber(item.gyro_z, 'gyro_z');
    const batteryPct = parseOptionalFiniteNumber(item.battery_pct, 'battery_pct') ?? rootBatteryPct;
    const wifiRssiRaw = parseOptionalFiniteNumber(item.wifi_rssi, 'wifi_rssi') ?? rootWifiRssi;
    const wifiRssi = wifiRssiRaw !== null ? Math.round(wifiRssiRaw) : null;
    const activity =
      typeof item.activity === 'string' && item.activity.trim()
        ? item.activity.trim().slice(0, 64)
        : null;

    if (
      heartRate === null &&
      spo2 === null &&
      gyroX === null &&
      gyroY === null &&
      gyroZ === null &&
      activity === null
    ) {
      throw new Error(
        `Reading at index ${i} must include at least one sensor metric (heart_rate, spo2, gyro_x/y/z, or activity).`,
      );
    }

    if (heartRate !== null && (heartRate < 25 || heartRate > 250)) {
      throw new Error(`Reading at index ${i} heart_rate (${heartRate}) must be between 25 and 250 bpm.`);
    }
    if (spo2 !== null && (spo2 < 50 || spo2 > 100)) {
      throw new Error(`Reading at index ${i} spo2 (${spo2}) must be between 50 and 100%.`);
    }
    for (const [axis, val] of [
      ['gyro_x', gyroX],
      ['gyro_y', gyroY],
      ['gyro_z', gyroZ],
    ] as const) {
      if (val !== null && (val < -32768 || val > 32768)) {
        throw new Error(`Reading at index ${i} ${axis} (${val}) is out of valid range (-32768 to 32768).`);
      }
    }
    if (batteryPct !== null && (batteryPct < 0 || batteryPct > 100)) {
      throw new Error(`Reading at index ${i} battery_pct (${batteryPct}) must be between 0 and 100.`);
    }
    if (wifiRssi !== null && (wifiRssi < -120 || wifiRssi > 0)) {
      throw new Error(`Reading at index ${i} wifi_rssi (${wifiRssi}) must be between -120 and 0 dBm.`);
    }

    const recordedAt = parseOptionalRecordedAt(item.recorded_at);
    if (seenTimestamps.has(recordedAt)) {
      continue;
    }
    seenTimestamps.add(recordedAt);

    const sessionId =
      typeof item.session_id === 'string' && item.session_id.trim()
        ? item.session_id.trim().slice(0, 80)
        : rootSessionId;

    const sourceStr =
      typeof item.source === 'string' && item.source.trim()
        ? item.source.trim().slice(0, 64)
        : typeof root.source === 'string' && root.source.trim()
          ? root.source.trim().slice(0, 64)
          : 'esp32_hardware';

    rows.push({
      user_id: device.user_id,
      hardware_device_id: device.id,
      device_id: device.device_id,
      source: sourceStr,
      session_id: sessionId,
      heart_rate: heartRate !== null ? Number(heartRate.toFixed(2)) : null,
      spo2: spo2 !== null ? Number(spo2.toFixed(2)) : null,
      gyro_x: gyroX !== null ? Number(gyroX.toFixed(4)) : null,
      gyro_y: gyroY !== null ? Number(gyroY.toFixed(4)) : null,
      gyro_z: gyroZ !== null ? Number(gyroZ.toFixed(4)) : null,
      activity,
      battery_pct: batteryPct !== null ? Number(batteryPct.toFixed(2)) : null,
      wifi_rssi: wifiRssi,
      recorded_at: recordedAt,
    });
  }

  if (rows.length === 0) {
    throw new Error('No unique valid readings remained after deduplication.');
  }

  rows.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const latest = rows[rows.length - 1];

  return {
    rows,
    latestRssi: latest.wifi_rssi,
    latestBatteryPct: latest.battery_pct,
    latestRecordedAt: latest.recorded_at,
  };
}

export function sanitizeHardwareDeviceRow(
  row: Record<string, unknown>,
  nowMs = Date.now(),
): BoundHardwareDevice {
  const rawStatus = (String(row.connection_status || 'not_connected') as HardwareConnectionStatus);
  const lastSeen = typeof row.last_seen === 'string' ? row.last_seen : null;

  let effectiveStatus = rawStatus;
  if (
    (rawStatus === 'connected' || rawStatus === 'receiving_data') &&
    lastSeen &&
    nowMs - new Date(lastSeen).getTime() > STALE_OFFLINE_THRESHOLD_MS
  ) {
    effectiveStatus = 'device_offline';
  }

  return {
    id: String(row.id || ''),
    user_id: String(row.user_id || ''),
    device_id: String(row.device_id || ''),
    device_name: String(row.device_name || 'ESP32 Health Node'),
    bpm_sensor_model: typeof row.bpm_sensor_model === 'string' ? row.bpm_sensor_model : null,
    gyro_sensor_model: typeof row.gyro_sensor_model === 'string' ? row.gyro_sensor_model : null,
    connection_status: effectiveStatus,
    wifi_rssi: typeof row.wifi_rssi === 'number' ? row.wifi_rssi : null,
    battery_pct: typeof row.battery_pct === 'number' ? Number(row.battery_pct) : null,
    firmware_version: typeof row.firmware_version === 'string' ? row.firmware_version : null,
    last_seen: lastSeen,
    created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}
