import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SerialLineAssembler,
  parseEcgSerialLine,
  computeEcgSignalQuality,
  summarizeEcgSession,
} from '../../src/utils/ecgSerialParser.ts';
import type { EcgSample } from '../../src/types/health.ts';

test('SerialLineAssembler handles split chunks, CRLF endings, and multi-line packets', () => {
  const assembler = new SerialLineAssembler();

  assert.deepEqual(assembler.pushChunk('{"type":"ecg","ecg_va'), []);
  const out = assembler.pushChunk(
    'lue":2048,"bpm":74}\r\n{"type":"ecg","ecg_value":2100,"bpm":74}\n{"type":"ecg",',
  );
  assert.deepEqual(out, [
    '{"type":"ecg","ecg_value":2048,"bpm":74}',
    '{"type":"ecg","ecg_value":2100,"bpm":74}',
  ]);

  assert.equal(assembler.flush(), '{"type":"ecg",');
  assert.equal(assembler.flush(), null);
});

test('parseEcgSerialLine parses JSON Lines, lead-off, and optional rr_ms cleanly', () => {
  const valid = parseEcgSerialLine(
    '{"type":"ecg","ecg_value":2150,"bpm":78,"rr_ms":769,"lead_off":false,"timestamp_ms":42000}',
    1,
    { receivedAt: '2026-12-01T10:00:00.000Z' },
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.sample.ecgValue, 2150);
    assert.equal(valid.sample.bpm, 78);
    assert.equal(valid.sample.rrMs, 769);
    assert.equal(valid.sample.leadOff, false);
    assert.equal(valid.sample.timestampMs, 42000);
    assert.equal(valid.sample.format, 'json_lines');
  }

  // Lead-off clears BPM and rr_ms so false heart rates never appear
  const leadOff = parseEcgSerialLine(
    '{"type":"ecg","ecg_value":0,"bpm":80,"rr_ms":750,"lead_off":true,"timestamp_ms":42010}',
    2,
  );
  assert.equal(leadOff.ok, true);
  if (leadOff.ok) {
    assert.equal(leadOff.sample.leadOff, true);
    assert.equal(leadOff.sample.bpm, null);
    assert.equal(leadOff.sample.rrMs, null);
  }

  // Firmware bpm=0 means "no R-peak lock yet" -> null
  const unlocking = parseEcgSerialLine('{"type":"ecg","ecg_value":2048,"bpm":0,"lead_off":false}', 3);
  assert.equal(unlocking.ok, true);
  if (unlocking.ok) {
    assert.equal(unlocking.sample.bpm, null);
  }
});

test('parseEcgSerialLine never interprets plain numeric ADC as BPM and supports CSV/lead-off "!"', () => {
  const adcOnly = parseEcgSerialLine('2048', 1);
  assert.equal(adcOnly.ok, true);
  if (adcOnly.ok) {
    assert.equal(adcOnly.sample.ecgValue, 2048);
    assert.equal(adcOnly.sample.bpm, null);
    assert.equal(adcOnly.sample.format, 'numeric_adc');
  }

  const bang = parseEcgSerialLine('!', 2);
  assert.equal(bang.ok, true);
  if (bang.ok) {
    assert.equal(bang.sample.leadOff, true);
    assert.equal(bang.sample.bpm, null);
  }

  const csv = parseEcgSerialLine('2180,72,0,5000', 3);
  assert.equal(csv.ok, true);
  if (csv.ok) {
    assert.equal(csv.sample.ecgValue, 2180);
    assert.equal(csv.sample.bpm, 72);
    assert.equal(csv.sample.leadOff, false);
    assert.equal(csv.sample.format, 'csv_line');
  }

  const strictReject = parseEcgSerialLine('2048', 4, { strictJsonOnly: true });
  assert.equal(strictReject.ok, false);

  const malformed = parseEcgSerialLine('{"type":"ecg","ecg_value":', 5);
  assert.equal(malformed.ok, false);
});

test('computeEcgSignalQuality & summarizeEcgSession calculate accurate session stats', () => {
  const samples: EcgSample[] = [];
  const t0 = Date.parse('2026-12-01T10:00:00.000Z');
  for (let i = 0; i < 20; i++) {
    samples.push({
      seq: i + 1,
      ecgValue: 1850 + (i % 5) * 180,
      bpm: i < 10 ? 72 : 76,
      rrMs: i < 10 ? 833 : 789,
      leadOff: false,
      timestampMs: i * 100,
      receivedAt: new Date(t0 + i * 100).toISOString(),
      format: 'json_lines',
    });
  }

  const q = computeEcgSignalQuality({ samples, malformedPacketCount: 0 });
  assert.equal(q.label, 'Good');
  assert.ok(q.score >= 75);

  const summary = summarizeEcgSession({
    samples,
    leadOffLog: [],
    malformedPacketCount: 0,
    startTime: new Date(t0).toISOString(),
    endTime: new Date(t0 + 2000).toISOString(),
  });

  assert.equal(summary.durationSeconds, 2);
  assert.equal(summary.sampleCount, 20);
  assert.equal(summary.avgBpm, 74);
  assert.equal(summary.minBpm, 72);
  assert.equal(summary.maxBpm, 76);
  assert.equal(summary.avgRrMs, 811);
  assert.ok(summary.bpmReadings.length >= 2);
});
