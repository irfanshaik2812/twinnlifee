// Supabase Edge Function: esp32-ingest
// Deploy with: supabase functions deploy esp32-ingest
// Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY secrets in Supabase Edge Function env.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-device-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input.trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function parseOptionalNumber(val: unknown, name: string): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for "${name}".`);
  }
  return num;
}

function parseTimestamp(val: unknown): string {
  if (val === undefined || val === null || val === '') {
    return new Date().toISOString();
  }
  const d = new Date(String(val).trim());
  if (Number.isNaN(d.getTime())) {
    throw new Error('Invalid recorded_at timestamp.');
  }
  if (d.getTime() > Date.now() + 10 * 60 * 1000) {
    throw new Error('recorded_at timestamp cannot be more than 10 minutes in the future.');
  }
  return d.toISOString();
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const serviceKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ error: 'Edge function Supabase credentials are not configured.' }, 503);
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  // Authenticate via per-device token (X-Device-Token or Bearer ltw_dev_*) OR Supabase user JWT
  const xDeviceToken = (req.headers.get('x-device-token') || '').trim();
  const authHeader = (req.headers.get('authorization') || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const deviceToken = xDeviceToken || (bearerToken.startsWith('ltw_dev_') ? bearerToken : '');

  let deviceRow: { id: string; user_id: string; device_id: string } | null = null;

  if (deviceToken) {
    const tokenHash = await sha256Hex(deviceToken);
    const { data, error } = await admin
      .from('hardware_devices')
      .select('id, user_id, device_id')
      .eq('device_token_hash', tokenHash)
      .maybeSingle();

    if (error) return jsonResponse({ error: error.message }, 500);
    if (!data) return jsonResponse({ error: 'Invalid or revoked device token.' }, 401);
    deviceRow = data;
  } else if (bearerToken) {
    const { data: userData, error: userErr } = await admin.auth.getUser(bearerToken);
    if (userErr || !userData?.user) {
      return jsonResponse({ error: 'Invalid or expired authorization token.' }, 401);
    }

    const reqDeviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
    if (!reqDeviceId) {
      return jsonResponse({ error: 'device_id is required when authenticating with a user JWT.' }, 400);
    }

    const { data: devData, error: devErr } = await admin
      .from('hardware_devices')
      .select('id, user_id, device_id')
      .eq('user_id', userData.user.id)
      .eq('device_id', reqDeviceId)
      .maybeSingle();

    if (devErr) return jsonResponse({ error: devErr.message }, 500);
    if (!devData) {
      return jsonResponse({ error: 'Hardware device not registered for this user.' }, 403);
    }
    deviceRow = devData;
  } else {
    return jsonResponse({ error: 'Authentication required. Provide X-Device-Token.' }, 401);
  }

  if (!deviceRow) {
    return jsonResponse({ error: 'Unable to resolve authenticated hardware device.' }, 401);
  }

  if (typeof body.device_id === 'string' && body.device_id.trim() && body.device_id.trim() !== deviceRow.device_id) {
    return jsonResponse({ error: 'Payload device_id does not match authenticated hardware device.' }, 403);
  }

  const rawItems = Array.isArray(body.readings) ? body.readings : [body];
  if (rawItems.length === 0 || rawItems.length > 100) {
    return jsonResponse({ error: 'Provide between 1 and 100 readings per request.' }, 400);
  }

  const normalizedRows: Array<Record<string, unknown>> = [];
  const seenTs = new Set<string>();
  let latestRssi: number | null = parseOptionalNumber(body.wifi_rssi, 'wifi_rssi');
  let latestBattery: number | null = parseOptionalNumber(body.battery_pct, 'battery_pct');

  try {
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i] as Record<string, unknown>;
      const hr = parseOptionalNumber(item.heart_rate ?? item.bpm, 'heart_rate');
      const spo2 = parseOptionalNumber(item.spo2, 'spo2');
      const gx = parseOptionalNumber(item.gyro_x, 'gyro_x');
      const gy = parseOptionalNumber(item.gyro_y, 'gyro_y');
      const gz = parseOptionalNumber(item.gyro_z, 'gyro_z');
      const bat = parseOptionalNumber(item.battery_pct, 'battery_pct') ?? latestBattery;
      const rssi = parseOptionalNumber(item.wifi_rssi, 'wifi_rssi') ?? latestRssi;
      const activity = typeof item.activity === 'string' && item.activity.trim() ? item.activity.trim().slice(0, 64) : null;

      if (hr === null && spo2 === null && gx === null && gy === null && gz === null && activity === null) {
        return jsonResponse({ error: `Reading at index ${i} must contain at least one metric.` }, 400);
      }
      if (hr !== null && (hr < 25 || hr > 250)) {
        return jsonResponse({ error: `Reading at index ${i} heart_rate out of range (25-250).` }, 400);
      }
      if (spo2 !== null && (spo2 < 50 || spo2 > 100)) {
        return jsonResponse({ error: `Reading at index ${i} spo2 out of range (50-100).` }, 400);
      }
      if (bat !== null && (bat < 0 || bat > 100)) {
        return jsonResponse({ error: `Reading at index ${i} battery_pct out of range (0-100).` }, 400);
      }

      const recordedAt = parseTimestamp(item.recorded_at);
      if (seenTs.has(recordedAt)) continue;
      seenTs.add(recordedAt);

      if (rssi !== null) latestRssi = Math.round(rssi);
      if (bat !== null) latestBattery = Number(bat.toFixed(2));

      normalizedRows.push({
        user_id: deviceRow.user_id,
        hardware_device_id: deviceRow.id,
        device_id: deviceRow.device_id,
        source: typeof item.source === 'string' && item.source.trim() ? item.source.trim().slice(0, 64) : 'esp32_hardware',
        session_id: typeof item.session_id === 'string' && item.session_id.trim()
          ? item.session_id.trim().slice(0, 80)
          : typeof body.session_id === 'string' && body.session_id.trim()
            ? body.session_id.trim().slice(0, 80)
            : null,
        heart_rate: hr !== null ? Number(hr.toFixed(2)) : null,
        spo2: spo2 !== null ? Number(spo2.toFixed(2)) : null,
        gyro_x: gx !== null ? Number(gx.toFixed(4)) : null,
        gyro_y: gy !== null ? Number(gy.toFixed(4)) : null,
        gyro_z: gz !== null ? Number(gz.toFixed(4)) : null,
        activity,
        battery_pct: latestBattery,
        wifi_rssi: latestRssi,
        recorded_at: recordedAt,
      });
    }
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Invalid telemetry payload.' }, 400);
  }

  const { error: upsertErr } = await admin
    .from('hardware_readings')
    .upsert(normalizedRows, {
      onConflict: 'user_id,device_id,recorded_at',
      ignoreDuplicates: true,
    });

  if (upsertErr) {
    return jsonResponse({ error: upsertErr.message }, 500);
  }

  const updateFields: Record<string, unknown> = {
    connection_status: 'receiving_data',
    last_seen: new Date().toISOString(),
  };
  if (latestRssi !== null) updateFields.wifi_rssi = latestRssi;
  if (latestBattery !== null) updateFields.battery_pct = latestBattery;

  await admin
    .from('hardware_devices')
    .update(updateFields)
    .eq('id', deviceRow.id)
    .eq('user_id', deviceRow.user_id);

  return jsonResponse(
    {
      ingested: normalizedRows.length,
      device_id: deviceRow.device_id,
      connection_status: 'receiving_data',
    },
    201,
  );
});
