import { Router } from 'express';
import { getSupabaseAdmin } from '../database/supabase.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import type { EcgSample, EcgSession } from '../../src/types/health.ts';

const router = Router();

const BATCH_SIZE = 500;

function isMissingEcgTable(err: { code?: string; message?: string } | null): boolean {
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

router.get('/sessions', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.json({ sessions: [], storageMode: 'browser_local' });
      return;
    }

    const { data, error } = await admin
      .from('ecg_sessions')
      .select('*')
      .eq('user_id', req.user!.id)
      .order('start_time', { ascending: false })
      .limit(50);

    if (error) {
      if (isMissingEcgTable(error)) {
        res.json({
          sessions: [],
          storageMode: 'browser_local',
          migrationRequired: true,
        });
        return;
      }
      throw new Error(error.message);
    }

    const sessionIds = (data || []).map((row) => String(row.id));
    const batchesBySession = new Map<string, EcgSample[]>();

    if (sessionIds.length > 0) {
      const { data: batchRows } = await admin
        .from('ecg_sample_batches')
        .select('session_id, batch_index, samples')
        .eq('user_id', req.user!.id)
        .in('session_id', sessionIds)
        .order('batch_index', { ascending: true });

      for (const b of batchRows || []) {
        const sid = String(b.session_id);
        const list = batchesBySession.get(sid) || [];
        if (Array.isArray(b.samples)) {
          list.push(...(b.samples as EcgSample[]));
        }
        batchesBySession.set(sid, list);
      }
    }

    const sessions: EcgSession[] = (data || []).map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      deviceId: String(row.device_id || 'esp32-ad8232-usb'),
      deviceName: String(row.device_name || 'ESP32 + AD8232 ECG (USB Serial)'),
      portLabel: typeof row.port_label === 'string' ? row.port_label : null,
      baudRate: Number(row.baud_rate) || 115200,
      startTime: String(row.start_time),
      endTime: String(row.end_time),
      durationSeconds: Number(row.duration_seconds) || 0,
      samplingHz: Number(row.sampling_hz) || 0,
      sampleCount: Number(row.sample_count) || 0,
      validBpmCount: Number(row.valid_bpm_count) || 0,
      avgBpm: row.avg_bpm !== null && row.avg_bpm !== undefined ? Number(row.avg_bpm) : null,
      minBpm: row.min_bpm !== null && row.min_bpm !== undefined ? Number(row.min_bpm) : null,
      maxBpm: row.max_bpm !== null && row.max_bpm !== undefined ? Number(row.max_bpm) : null,
      avgRrMs: row.avg_rr_ms !== null && row.avg_rr_ms !== undefined ? Number(row.avg_rr_ms) : null,
      leadOffEvents: Number(row.lead_off_events) || 0,
      leadOffLog: Array.isArray(row.lead_off_log) ? row.lead_off_log : [],
      bpmReadings: Array.isArray(row.bpm_readings) ? row.bpm_readings : [],
      signalQualityScore: Number(row.signal_quality_score) || 0,
      signalQualityLabel: (row.signal_quality_label || 'No Signal') as EcgSession['signalQualityLabel'],
      malformedPacketCount: Number(row.malformed_packet_count) || 0,
      samples: batchesBySession.get(String(row.id)) || [],
      syncedToSupabase: true,
      createdAt: String(row.created_at || row.start_time),
    }));

    res.json({ sessions, storageMode: 'supabase' });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to load ECG sessions.',
    });
  }
});

router.post('/sessions', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const body = (req.body || {}) as Partial<EcgSession>;
    if (!body.id || !body.startTime || !body.endTime) {
      res.status(400).json({ error: 'Session id, startTime, and endTime are required.' });
      return;
    }

    const admin = getSupabaseAdmin();
    if (!admin) {
      res.status(201).json({
        saved: true,
        storageMode: 'browser_local',
        sessionId: body.id,
      });
      return;
    }

    const samples = Array.isArray(body.samples) ? body.samples.slice(0, 15000) : [];

    const sessionRow = {
      id: String(body.id).slice(0, 120),
      user_id: req.user!.id,
      device_id: String(body.deviceId || 'esp32-ad8232-usb').slice(0, 80),
      device_name: String(body.deviceName || 'ESP32 + AD8232 ECG (USB Serial)').slice(0, 100),
      port_label: typeof body.portLabel === 'string' ? body.portLabel.slice(0, 120) : null,
      baud_rate: Number(body.baudRate) || 115200,
      start_time: body.startTime,
      end_time: body.endTime,
      duration_seconds: Number(body.durationSeconds) || 0,
      sampling_hz: Number(body.samplingHz) || 0,
      sample_count: Number(body.sampleCount) || samples.length,
      valid_bpm_count: Number(body.validBpmCount) || 0,
      avg_bpm: body.avgBpm ?? null,
      min_bpm: body.minBpm ?? null,
      max_bpm: body.maxBpm ?? null,
      avg_rr_ms: body.avgRrMs ?? null,
      lead_off_events: Number(body.leadOffEvents) || 0,
      lead_off_log: Array.isArray(body.leadOffLog) ? body.leadOffLog.slice(0, 200) : [],
      bpm_readings: Array.isArray(body.bpmReadings) ? body.bpmReadings.slice(0, 2000) : [],
      signal_quality_score: Math.min(100, Math.max(0, Math.round(Number(body.signalQualityScore) || 0))),
      signal_quality_label: String(body.signalQualityLabel || 'No Signal').slice(0, 32),
      malformed_packet_count: Number(body.malformedPacketCount) || 0,
    };

    const { error: sessionErr } = await admin
      .from('ecg_sessions')
      .upsert(sessionRow, { onConflict: 'id' });

    if (sessionErr) {
      if (isMissingEcgTable(sessionErr)) {
        res.status(201).json({
          saved: true,
          storageMode: 'browser_local',
          migrationRequired: true,
          sessionId: sessionRow.id,
        });
        return;
      }
      throw new Error(sessionErr.message);
    }

    // Batch waveform samples (chunks of 500) to avoid single-sample DB writes
    if (samples.length > 0) {
      const chunks: Array<Record<string, unknown>> = [];
      for (let idx = 0; idx < samples.length; idx += BATCH_SIZE) {
        const slice = samples.slice(idx, idx + BATCH_SIZE);
        chunks.push({
          session_id: sessionRow.id,
          user_id: req.user!.id,
          batch_index: Math.floor(idx / BATCH_SIZE),
          start_timestamp_ms: slice[0]?.timestampMs ?? 0,
          end_timestamp_ms: slice[slice.length - 1]?.timestampMs ?? 0,
          sample_count: slice.length,
          samples: slice,
        });
      }

      const { error: batchErr } = await admin
        .from('ecg_sample_batches')
        .upsert(chunks, { onConflict: 'session_id,batch_index' });

      if (batchErr && !isMissingEcgTable(batchErr)) {
        throw new Error(batchErr.message);
      }
    }

    res.status(201).json({
      saved: true,
      storageMode: 'supabase',
      sessionId: sessionRow.id,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to save ECG session.',
    });
  }
});

router.delete('/sessions/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) {
      res.json({ deleted: true, storageMode: 'browser_local' });
      return;
    }

    const { error } = await admin
      .from('ecg_sessions')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.user!.id);

    if (error && !isMissingEcgTable(error)) {
      throw new Error(error.message);
    }

    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to delete ECG session.',
    });
  }
});

export default router;
