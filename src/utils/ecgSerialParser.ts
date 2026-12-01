import type { EcgBpmPoint, EcgLeadOffEvent, EcgSample } from '../types/health.ts';

export type EcgParseResult =
  | { ok: true; sample: EcgSample }
  | { ok: false; rawLine: string; error: string };

/**
 * Stateful line buffer for Web Serial chunked streams.
 * Handles partial lines split across USB packets as well as multiple lines in a single chunk.
 */
export class SerialLineAssembler {
  private buffer = '';

  pushChunk(chunk: string): string[] {
    if (!chunk) return [];
    this.buffer += chunk;

    // Protect memory if corrupt binary stream arrives without newlines
    if (this.buffer.length > 64_000) {
      this.buffer = this.buffer.slice(-8_000);
    }

    const lines: string[] = [];
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (rawLine.length > 0) {
        lines.push(rawLine);
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
    return lines;
  }

  flush(): string | null {
    const rem = this.buffer.trim();
    this.buffer = '';
    return rem.length > 0 ? rem : null;
  }

  reset(): void {
    this.buffer = '';
  }
}

function coerceBoolean(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  }
  return false;
}

/**
 * Parses a single serial line from ESP32 + AD8232 firmware.
 * Strictly separates raw ADC samples (ecg_value) from firmware-calculated BPM.
 * Never invents or estimates BPM from raw ADC values.
 */
export function parseEcgSerialLine(
  rawLine: string,
  seq: number,
  options?: {
    receivedAt?: string;
    strictJsonOnly?: boolean;
  },
): EcgParseResult {
  const line = rawLine.trim();
  const receivedAt = options?.receivedAt || new Date().toISOString();
  const strictJsonOnly = Boolean(options?.strictJsonOnly);

  if (!line) {
    return { ok: false, rawLine, error: 'Empty serial line' };
  }

  // Primary JSON Lines protocol
  if (line.startsWith('{')) {
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, rawLine: line, error: 'JSON line is not an object.' };
      }
      obj = parsed as Record<string, unknown>;
    } catch (err) {
      return {
        ok: false,
        rawLine: line,
        error: `Malformed JSON packet: ${err instanceof Error ? err.message : 'parse error'}`,
      };
    }

    if (obj.type !== undefined && String(obj.type).toLowerCase() !== 'ecg') {
      return {
        ok: false,
        rawLine: line,
        error: `Unsupported telemetry packet type "${String(obj.type)}". Expected "ecg".`,
      };
    }

    const leadOff = coerceBoolean(obj.lead_off ?? obj.leadOff ?? obj.lo);
    const rawAdcCandidate = obj.ecg_value ?? obj.ecgValue ?? obj.ecg ?? obj.adc ?? obj.value;
    const ecgValue = Number(rawAdcCandidate);

    if (!Number.isFinite(ecgValue) || ecgValue < -32768 || ecgValue > 65535) {
      return {
        ok: false,
        rawLine: line,
        error: 'Missing or out-of-range numeric "ecg_value" field.',
      };
    }

    const rawBpm = obj.bpm ?? obj.heart_rate ?? obj.heartRate;
    let bpm: number | null = null;
    if (rawBpm !== undefined && rawBpm !== null && rawBpm !== '') {
      const parsedBpm = Number(rawBpm);
      if (!Number.isFinite(parsedBpm)) {
        return { ok: false, rawLine: line, error: 'Invalid non-numeric "bpm" field in JSON packet.' };
      }
      // 0 means firmware has not locked a valid beat yet; >0 must be physiological & electrodes attached
      if (!leadOff && parsedBpm >= 25 && parsedBpm <= 240) {
        bpm = Math.round(parsedBpm);
      }
    }

    const rawRr = obj.rr_ms ?? obj.rrMs ?? obj.rr;
    let rrMs: number | null = null;
    if (rawRr !== undefined && rawRr !== null && rawRr !== '' && !leadOff) {
      const parsedRr = Number(rawRr);
      if (Number.isFinite(parsedRr) && parsedRr >= 250 && parsedRr <= 2500) {
        rrMs = Math.round(parsedRr);
      }
    }

    const rawTs = obj.timestamp_ms ?? obj.timestampMs ?? obj.ts;
    const timestampMs =
      rawTs !== undefined && Number.isFinite(Number(rawTs)) && Number(rawTs) >= 0
        ? Math.round(Number(rawTs))
        : Date.now();

    return {
      ok: true,
      sample: {
        seq,
        ecgValue,
        bpm,
        rrMs,
        leadOff,
        timestampMs,
        receivedAt,
        format: 'json_lines',
      },
    };
  }

  if (strictJsonOnly) {
    return {
      ok: false,
      rawLine: line,
      error: 'Expected JSON Lines packet ({"type":"ecg",...}), received non-JSON line.',
    };
  }

  // Compatibility Mode 1: Standard SparkFun/Arduino AD8232 demo lead-off marker "!"
  if (line === '!') {
    return {
      ok: true,
      sample: {
        seq,
        ecgValue: 0,
        bpm: null,
        rrMs: null,
        leadOff: true,
        timestampMs: Date.now(),
        receivedAt,
        format: 'numeric_adc',
      },
    };
  }

  // Compatibility Mode 2: Plain numeric ADC line (e.g. "2048") — never interpreted as BPM!
  if (/^-?\d+(?:\.\d+)?$/.test(line)) {
    const val = Number(line);
    if (!Number.isFinite(val) || val < -32768 || val > 65535) {
      return { ok: false, rawLine: line, error: 'Numeric ADC reading out of valid range.' };
    }
    return {
      ok: true,
      sample: {
        seq,
        ecgValue: val,
        bpm: null, // Strictly null: plain ADC output does not provide firmware BPM
        rrMs: null,
        leadOff: false,
        timestampMs: Date.now(),
        receivedAt,
        format: 'numeric_adc',
      },
    };
  }

  // Compatibility Mode 3: Compact numeric CSV "ecg_value,bpm[,lead_off[,timestamp_ms]]"
  if (/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*(?:0|1|true|false))?(?:\s*,\s*\d+)?$/i.test(line)) {
    const parts = line.split(',').map((p) => p.trim());
    const ecgValue = Number(parts[0]);
    const bpmRaw = Number(parts[1]);
    const leadOff = parts[2] ? coerceBoolean(parts[2]) : false;
    const timestampMs = parts[3] && Number.isFinite(Number(parts[3])) ? Number(parts[3]) : Date.now();
    const bpm = !leadOff && Number.isFinite(bpmRaw) && bpmRaw >= 25 && bpmRaw <= 240 ? Math.round(bpmRaw) : null;

    return {
      ok: true,
      sample: {
        seq,
        ecgValue,
        bpm,
        rrMs: null,
        leadOff,
        timestampMs,
        receivedAt,
        format: 'csv_line',
      },
    };
  }

  return {
    ok: false,
    rawLine: line,
    error: `Unrecognized serial format: "${line.slice(0, 80)}"`,
  };
}

export function computeEcgSignalQuality(params: {
  samples: EcgSample[];
  malformedPacketCount: number;
  expectedHz?: number;
  actualHz?: number;
}): { score: number; label: 'Good' | 'Fair' | 'Poor' | 'No Signal' } {
  const { samples, malformedPacketCount } = params;
  if (samples.length === 0) {
    return { score: 0, label: 'No Signal' };
  }

  const leadOffCount = samples.filter((s) => s.leadOff).length;
  const attachedRatio = 1 - leadOffCount / samples.length;

  // Check if ADC is pinned near rails (0/4095) or completely flat across recent samples
  const validAttached = samples.filter((s) => !s.leadOff);
  let dynamicRangeScore = 0;
  if (validAttached.length >= 10) {
    const vals = validAttached.map((s) => s.ecgValue);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min;
    if (span >= 150) dynamicRangeScore = 30;
    else if (span >= 40) dynamicRangeScore = 20;
    else if (span > 0) dynamicRangeScore = 8;
  } else if (validAttached.length > 0) {
    dynamicRangeScore = 15;
  }

  const bpmAvailableCount = validAttached.filter((s) => s.bpm !== null).length;
  const bpmBonus = bpmAvailableCount > 0 ? 15 : 0;

  const totalPackets = samples.length + malformedPacketCount;
  const packetIntegrityScore = totalPackets > 0 ? Math.round((samples.length / totalPackets) * 15) : 15;

  const rawScore = Math.round(attachedRatio * 40 + dynamicRangeScore + bpmBonus + packetIntegrityScore);
  const score = Math.max(0, Math.min(100, rawScore));

  if (attachedRatio < 0.2) return { score: Math.min(score, 20), label: 'Poor' };
  if (score >= 75) return { score, label: 'Good' };
  if (score >= 45) return { score, label: 'Fair' };
  return { score, label: 'Poor' };
}

export function summarizeEcgSession(params: {
  samples: EcgSample[];
  leadOffLog: EcgLeadOffEvent[];
  malformedPacketCount: number;
  startTime: string;
  endTime: string;
}): {
  durationSeconds: number;
  samplingHz: number;
  sampleCount: number;
  validBpmCount: number;
  avgBpm: number | null;
  minBpm: number | null;
  maxBpm: number | null;
  avgRrMs: number | null;
  bpmReadings: EcgBpmPoint[];
  signalQualityScore: number;
  signalQualityLabel: 'Good' | 'Fair' | 'Poor' | 'No Signal';
} {
  const { samples, leadOffLog, malformedPacketCount, startTime, endTime } = params;
  const startMs = new Date(startTime).getTime();
  const endMs = new Date(endTime).getTime();
  const durationSeconds = Math.max(0.1, Number(((endMs - startMs) / 1000).toFixed(2)));
  const samplingHz =
    samples.length > 1 ? Number((samples.length / durationSeconds).toFixed(1)) : 0;

  // Downsample BPM stream cleanly (~1 Hz or on value changes)
  const bpmReadings: EcgBpmPoint[] = [];
  let lastLoggedTime = 0;
  for (const s of samples) {
    if (!s.leadOff && s.bpm !== null) {
      const ts = new Date(s.receivedAt).getTime();
      if (bpmReadings.length === 0 || ts - lastLoggedTime >= 1000 || bpmReadings[bpmReadings.length - 1].bpm !== s.bpm) {
        bpmReadings.push({ recordedAt: s.receivedAt, bpm: s.bpm, rrMs: s.rrMs });
        lastLoggedTime = ts;
      }
    }
  }

  const validBpms = samples
    .filter((s) => !s.leadOff && s.bpm !== null)
    .map((s) => s.bpm as number);
  const validRrs = samples
    .filter((s) => !s.leadOff && s.rrMs !== null)
    .map((s) => s.rrMs as number);

  const avgBpm =
    validBpms.length > 0
      ? Number((validBpms.reduce((a, b) => a + b, 0) / validBpms.length).toFixed(1))
      : null;
  const minBpm = validBpms.length > 0 ? Math.min(...validBpms) : null;
  const maxBpm = validBpms.length > 0 ? Math.max(...validBpms) : null;
  const avgRrMs =
    validRrs.length > 0
      ? Number((validRrs.reduce((a, b) => a + b, 0) / validRrs.length).toFixed(1))
      : null;

  const quality = computeEcgSignalQuality({
    samples,
    malformedPacketCount,
    actualHz: samplingHz,
  });

  void leadOffLog;

  return {
    durationSeconds,
    samplingHz,
    sampleCount: samples.length,
    validBpmCount: validBpms.length,
    avgBpm,
    minBpm,
    maxBpm,
    avgRrMs,
    bpmReadings,
    signalQualityScore: quality.score,
    signalQualityLabel: quality.label,
  };
}
