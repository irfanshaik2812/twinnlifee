import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractDeviceTokenFromHeaders,
  generateDeviceToken,
  hashDeviceToken,
  sanitizeHardwareDeviceRow,
  validateAndNormalizeHardwareReadings,
  type BoundHardwareDevice,
} from '../services/hardwareIngestService.ts';

const MOCK_DEVICE: BoundHardwareDevice = {
  id: '00000000-0000-0000-0000-000000000001',
  user_id: '11111111-1111-1111-1111-111111111111',
  device_id: 'esp32-node-alpha',
  device_name: 'ESP32 Prototype',
};

test('generateDeviceToken creates ltw_dev_ token matching SHA-256 hash and header extraction', () => {
  const { rawToken, tokenHash } = generateDeviceToken();
  assert.ok(rawToken.startsWith('ltw_dev_'));
  assert.equal(hashDeviceToken(rawToken), tokenHash);

  assert.equal(extractDeviceTokenFromHeaders({ 'x-device-token': rawToken }), rawToken);
  assert.equal(extractDeviceTokenFromHeaders({ authorization: `Bearer ${rawToken}` }), rawToken);
  assert.equal(extractDeviceTokenFromHeaders({ authorization: 'Bearer regular_supabase_jwt' }), null);
});

test('validateAndNormalizeHardwareReadings handles batched BPM + Gyro readings and deduplicates timestamps', () => {
  const result = validateAndNormalizeHardwareReadings(
    {
      device_id: 'esp32-node-alpha',
      session_id: 'walk-session-1',
      wifi_rssi: -58,
      readings: [
        {
          heart_rate: 76,
          gyro_x: 0.1234,
          gyro_y: -0.4567,
          gyro_z: 9.81,
          activity: 'walking',
          recorded_at: '2026-12-01T10:00:00.000Z',
        },
        {
          heart_rate: 76,
          gyro_x: 0.1234,
          gyro_y: -0.4567,
          gyro_z: 9.81,
          recorded_at: '2026-12-01T10:00:00.000Z', // duplicate timestamp
        },
        {
          heart_rate: 82,
          gyro_x: 0.5,
          gyro_y: 0.2,
          gyro_z: 9.75,
          activity: 'active',
          recorded_at: '2026-12-01T10:00:05.000Z',
        },
      ],
    },
    MOCK_DEVICE,
  );

  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].user_id, MOCK_DEVICE.user_id);
  assert.equal(result.rows[0].hardware_device_id, MOCK_DEVICE.id);
  assert.equal(result.rows[0].heart_rate, 76);
  assert.equal(result.rows[1].heart_rate, 82);
  assert.equal(result.latestRssi, -58);
  assert.equal(result.latestRecordedAt, '2026-12-01T10:00:05.000Z');
});

test('validateAndNormalizeHardwareReadings rejects mismatched device_id and out-of-range heart_rate', () => {
  assert.throws(
    () =>
      validateAndNormalizeHardwareReadings(
        { device_id: 'other-user-esp32', heart_rate: 72 },
        MOCK_DEVICE,
      ),
    /does not match/i,
  );

  assert.throws(
    () =>
      validateAndNormalizeHardwareReadings(
        { device_id: 'esp32-node-alpha', heart_rate: 400 },
        MOCK_DEVICE,
      ),
    /must be between 25 and 250/i,
  );
});

test('sanitizeHardwareDeviceRow strips token hash and marks stale devices as device_offline', () => {
  const now = Date.parse('2026-12-01T12:05:00.000Z');
  const sanitized = sanitizeHardwareDeviceRow(
    {
      id: MOCK_DEVICE.id,
      user_id: MOCK_DEVICE.user_id,
      device_id: MOCK_DEVICE.device_id,
      device_name: MOCK_DEVICE.device_name,
      device_token_hash: 'secret_sha256_hash_must_not_leak',
      connection_status: 'receiving_data',
      last_seen: '2026-12-01T12:00:00.000Z', // 5 min stale
    },
    now,
  );

  assert.equal((sanitized as unknown as Record<string, unknown>).device_token_hash, undefined);
  assert.equal(sanitized.connection_status, 'device_offline');
});
