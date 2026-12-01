import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import AdmZip from 'adm-zip';
import crypto from 'crypto';
import multer from 'multer';
import { parseJsonApiResponse, ApiRequestError } from '../../src/utils/apiResponse.ts';
import { parseGoogleTakeoutZip } from '../parsers/takeoutZipParser.ts';
import { deduplicateHealthRecords } from '../../src/services/localHealthStore.ts';

test('parseJsonApiResponse rejects HTTP 200 HTML (<!doctype html>) with clear diagnostic error', async () => {
  const htmlRes = new Response('<!doctype html><html><head><title>LifeTwin AI</title></head><body></body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });

  await assert.rejects(
    () => parseJsonApiResponse(htmlRes, '/api/import/zip'),
    (err: unknown) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.status, 200);
      assert.equal(err.errorCategory, 'unexpected_html_response');
      assert.match(err.message, /HTML page instead of JSON/i);
      assert.match(err.message, /\/api\/import\/zip/);
      assert.doesNotMatch(err.message, /Unexpected token/i);
      return true;
    },
  );
});

test('parseJsonApiResponse captures status and title for non-JSON error responses (HTTP 502 HTML)', async () => {
  const errHtmlRes = new Response('<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });

  await assert.rejects(
    () => parseJsonApiResponse(errHtmlRes, '/api/import/zip'),
    (err: unknown) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.status, 502);
      assert.equal(err.errorCategory, 'html_error_response');
      assert.match(err.message, /HTTP 502/);
      assert.match(err.message, /502 Bad Gateway/);
      return true;
    },
  );
});

test('Real multipart ZIP upload parses smartwatch + Takeout records as JSON and prevents duplicates', async () => {
  const zip = new AdmZip();
  const csv = [
    'timestamp,heart_rate,spo2,steps,sleep_hours,distance_km,device',
    '2026-11-28T07:30:00Z,71,98,5400,7.2,3.8,Fastrack Volt S1',
    '2026-11-29T08:15:00Z,76,99,8200,7.8,5.6,Fastrack Volt S1',
    '2026-11-29T08:15:00Z,76,99,8200,7.8,5.6,Fastrack Volt S1', // duplicate row in archive
  ].join('\n');
  zip.addFile('Smartwatch_Export/metrics.csv', Buffer.from(csv));

  const zipBuffer = zip.toBuffer();

  // Spin up an isolated Express app mirroring server/routes/importRoutes multipart upload & JSON error handling
  const app = express();
  const upload = multer({ storage: multer.memoryStorage() });
  app.post(
    '/api/import/zip',
    (req, res, next) => {
      upload.single('archive')(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          res.status(400).json({ error: err.message, errorCategory: 'upload_error' });
          return;
        }
        next(err);
      });
    },
    (req, res) => {
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'No archive uploaded.' });
        return;
      }
      const parsed = parseGoogleTakeoutZip(req.file.buffer, req.file.originalname, 'test-user-1');
      const batchId = parsed.report.id || crypto.randomUUID();
      const records = parsed.points.map((pt) => ({
        id: pt.recordHash,
        userId: 'test-user-1',
        metric: pt.metric,
        metricLabel: pt.metricLabel,
        value: pt.value,
        unit: pt.unit,
        recordedAt: pt.recordedAt,
        endTime: pt.endTime,
        source: pt.source,
        deviceName: pt.deviceName,
        dataTypeName: pt.dataTypeName,
        provenance: pt.provenance,
        batchId,
        recordHash: pt.recordHash,
      }));
      res.status(200).json({ report: { ...parsed.report, id: batchId }, records });
    },
  );

  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    // 1. Real multipart upload with expected 'archive' field
    const form = new FormData();
    form.append(
      'archive',
      new Blob([new Uint8Array(zipBuffer)], { type: 'application/zip' }),
      'smartwatch-real-test.zip',
    );

    const response = await fetch(`http://127.0.0.1:${port}/api/import/zip`, {
      method: 'POST',
      body: form,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /application\/json/);

    const data = await parseJsonApiResponse<{
      report: { importedRecords: number; duplicateRecords: number; deviceModel?: string };
      records: Array<{ metric: string; value: number; recordHash?: string; provenance: string }>;
    }>(response, '/api/import/zip');

    assert.equal(data.records.length, 10); // 5 metrics x 2 unique timestamps
    assert.equal(data.report.duplicateRecords, 5); // 5 duplicate metrics skipped inside ZIP
    assert.equal(data.report.deviceModel, 'Fastrack Volt S1');

    // Re-importing same records into localHealthStore deduplicates to 0 additions
    const reimport = deduplicateHealthRecords(data.records as never, data.records as never);
    assert.equal(reimport.addedCount, 0);
    assert.equal(reimport.duplicateCount, 10);

    // 2. Wrong field name triggers MulterError -> still returns clean JSON (not HTML)
    const badForm = new FormData();
    badForm.append('wrong_field', new Blob([new Uint8Array(zipBuffer)]), 'bad.zip');
    const badRes = await fetch(`http://127.0.0.1:${port}/api/import/zip`, {
      method: 'POST',
      body: badForm,
    });
    assert.equal(badRes.status, 400);
    assert.match(badRes.headers.get('content-type') || '', /application\/json/);
    await assert.rejects(() => parseJsonApiResponse(badRes, '/api/import/zip'), (err: unknown) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.errorCategory, 'upload_error');
      return true;
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
