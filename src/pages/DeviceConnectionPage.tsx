import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Watch,
  Cpu,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  FileArchive,
  Trash2,
  Activity,
  Wifi,
} from 'lucide-react';
import { api } from '../services/api';
import { useHealthData } from '../contexts/HealthDataContext';
import { TakeoutZipUploader } from '../components/devices/TakeoutZipUploader';
import { EcgSerialMonitor } from '../components/devices/EcgSerialMonitor';

export function DeviceConnectionPage({ isOnboarding = false }: { isOnboarding?: boolean }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const {
    devices,
    importHistory,
    ecgSessions,
    liveEcg,
    loading,
    addSensorRecords,
    clearLocalData,
    records,
  } = useHealthData();

  const initialOption =
    searchParams.get('tab') === 'hardware' ||
    searchParams.get('option') === 'esp32' ||
    searchParams.get('mode') === 'ecg'
      ? 'esp32'
      : 'smartwatch';
  const [activeOption, setActiveOption] = useState<'smartwatch' | 'esp32'>(initialOption);
  const [hardwareSubTab, setHardwareSubTab] = useState<'ecg' | 'wifi'>(
    searchParams.get('sub') === 'wifi' ? 'wifi' : 'ecg',
  );

  useEffect(() => {
    const tabParam = searchParams.get('tab');
    const optParam = searchParams.get('option');
    const modeParam = searchParams.get('mode');
    if (tabParam === 'hardware' || optParam === 'esp32' || modeParam === 'ecg') {
      setActiveOption('esp32');
    } else if (tabParam === 'smartwatch') {
      setActiveOption('smartwatch');
    }
  }, [searchParams]);

  // ESP32 Wi-Fi telemetry form
  const [espHr, setEspHr] = useState('');
  const [espSpo2, setEspSpo2] = useState('');
  const [espSaving, setEspSaving] = useState(false);
  const [espMessage, setEspMessage] = useState<string | null>(null);
  const [espError, setEspError] = useState<string | null>(null);

  const handleEspSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setEspSaving(true);
    setEspMessage(null);
    setEspError(null);
    try {
      const payload: { heart_rate?: number; spo2?: number; device_name?: string } = {
        device_name: 'ESP32 DevKit V1 (MAX30102)',
      };
      if (espHr.trim()) payload.heart_rate = Number(espHr);
      if (espSpo2.trim()) payload.spo2 = Number(espSpo2);
      const res = await api.sendEsp32Reading(payload);
      if (res.records && res.records.length > 0) {
        await addSensorRecords(res.records);
      }
      setEspMessage(`Recorded ${res.recorded} sensor sample(s) from ${res.deviceName}.`);
      setEspHr('');
      setEspSpo2('');
    } catch (err) {
      setEspError(err instanceof Error ? err.message : 'Failed to store sensor reading.');
    } finally {
      setEspSaving(false);
    }
  };

  return (
    <div className={isOnboarding ? 'min-h-screen bg-slate-50 dark:bg-[#070B14] py-10 px-4' : ''}>
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
              Device &amp; Data Connections
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Import a smartwatch ZIP archive, stream live ESP32 + AD8232 ECG over USB Serial, or continue without hardware.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {(records.length > 0 || ecgSessions.length > 0) && (
              <button
                type="button"
                onClick={() => void clearLocalData()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Clear Local Imports</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/dashboard')}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <span>{isOnboarding ? 'Continue Without Device' : 'Back to Dashboard'}</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Option Switcher */}
        <div className="grid gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => setActiveOption('smartwatch')}
            className={`flex items-start gap-4 rounded-2xl border p-5 text-left transition-colors ${
              activeOption === 'smartwatch'
                ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300'
            }`}
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white">
              <Watch className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                A. Smartwatch &amp; Health Archive ZIP
              </h3>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Direct ZIP extraction for Smartwatch exports (including Fastrack CSV/JSON &amp; Google Takeout) stored locally in your browser.
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveOption('esp32')}
            className={`flex items-start gap-4 rounded-2xl border p-5 text-left transition-colors ${
              activeOption === 'esp32'
                ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300'
            }`}
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cyan-600 text-white">
              <Cpu className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  B. Hardware Connect (ESP32)
                </h3>
                {liveEcg.connectionState === 'receiving_data' && (
                  <span className="rounded border border-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                    LIVE ECG
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Direct USB Web Serial ECG Monitoring (ESP32 + AD8232) &amp; Wi-Fi MAX30102 telemetry endpoint.
              </p>
            </div>
          </button>
        </div>

        {/* Option A: Smartwatch & ZIP */}
        {activeOption === 'smartwatch' && (
          <div className="space-y-6">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
              <TakeoutZipUploader />
            </div>

            {/* Integration Mode Distinction */}
            <div className="grid gap-4 md:grid-cols-3">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  Historical ZIP Import
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Archives are parsed directly without database tables and persisted in your browser IndexedDB for Dashboard &amp; AI Insights.
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  Periodic Synchronization
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Android Health Connect requires a companion Android app to push periodic summaries.
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  Direct USB Web Serial
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Connect your ESP32 + AD8232 via USB under Hardware Connect for real-time oscilloscope waveforms and session capture.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Option B: Hardware Connect */}
        {activeOption === 'esp32' && (
          <div className="space-y-5">
            {/* Hardware Sub-Navigation */}
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2">
              <button
                type="button"
                onClick={() => setHardwareSubTab('ecg')}
                className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                  hardwareSubTab === 'ecg'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Activity className="h-4 w-4" />
                <span>ECG Monitoring (USB Serial)</span>
              </button>
              <button
                type="button"
                onClick={() => setHardwareSubTab('wifi')}
                className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                  hardwareSubTab === 'wifi'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Wifi className="h-4 w-4" />
                <span>Wi-Fi Sensor Telemetry (MAX30102)</span>
              </button>
            </div>

            {hardwareSubTab === 'ecg' ? (
              <EcgSerialMonitor />
            ) : (
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
                <div className="flex items-start gap-3 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 p-4 text-xs text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div>
                    <p className="font-semibold">Experimental Hardware Sensor Notice</p>
                    <p className="mt-0.5 leading-relaxed">
                      ESP32 DevKit V1 + MAX30102 readings are experimental measurements affected by finger pressure, ambient light, and motion. They are excluded from ZIP-only AI Insights and are never used for medical diagnosis.
                    </p>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4">
                  <p className="text-xs font-semibold text-slate-900 dark:text-white">
                    Wi-Fi Backend Endpoint
                  </p>
                  <p className="mt-1 font-mono text-xs text-slate-600 dark:text-slate-400">
                    POST {window.location.origin}/api/health/sensors/esp32
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Headers: <code className="font-mono">Authorization: Bearer &lt;SUPABASE_JWT&gt;</code> · Body:{' '}
                    <code className="font-mono">{`{"heart_rate": 72, "spo2": 98}`}</code>
                  </p>
                </div>

                <form onSubmit={handleEspSubmit} className="grid gap-4 sm:grid-cols-3 items-end">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Sensor Heart Rate (bpm)
                    </label>
                    <input
                      type="number"
                      step="1"
                      value={espHr}
                      onChange={(e) => setEspHr(e.target.value)}
                      placeholder="e.g. 74"
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3.5 py-2 text-sm font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Sensor SpO2 (%)
                    </label>
                    <input
                      type="number"
                      step="0.1"
                      value={espSpo2}
                      onChange={(e) => setEspSpo2(e.target.value)}
                      placeholder="e.g. 98"
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3.5 py-2 text-sm font-mono"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={espSaving || (!espHr && !espSpo2)}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {espSaving && <Loader2 className="h-4 w-4 animate-spin" />}
                    <span>Record Sensor Telemetry</span>
                  </button>
                </form>

                {espMessage && (
                  <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>{espMessage}</span>
                  </div>
                )}
                {espError && <p className="text-xs text-rose-600">{espError}</p>}
              </div>
            )}
          </div>
        )}

        {/* Detected Devices & Import History */}
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
            <h3 className="font-display text-base font-bold text-slate-900 dark:text-white mb-4">
              Detected Devices &amp; Sources
            </h3>
            {loading ? (
              <div className="space-y-3">
                <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800 animate-pulse" />
                <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800 animate-pulse" />
              </div>
            ) : devices.length === 0 && ecgSessions.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No devices or imported sources detected yet. Upload a smartwatch ZIP archive or connect your ESP32 + AD8232 via USB Serial.
              </p>
            ) : (
              <div className="space-y-3">
                {ecgSessions.length > 0 && (
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-white">
                        ESP32 + AD8232 ECG (USB Serial)
                      </span>
                      <span className="rounded border border-cyan-300 dark:border-cyan-800 bg-cyan-50 dark:bg-cyan-950/50 px-2 py-0.5 text-[11px] font-semibold text-cyan-700 dark:text-cyan-300">
                        {liveEcg.connectionState === 'receiving_data' ? 'Live Streaming' : 'Saved Sessions'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Sessions: <span className="font-mono tabular-nums">{ecgSessions.length}</span> · Total Samples:{' '}
                      <span className="font-mono tabular-nums">
                        {ecgSessions.reduce((acc, s) => acc + s.sampleCount, 0).toLocaleString()}
                      </span>
                    </p>
                    <p className="font-mono text-[11px] text-slate-400">
                      Latest session: {new Date(ecgSessions[0].startTime).toLocaleString()}
                    </p>
                  </div>
                )}

                {devices.map((dev) => (
                  <div
                    key={dev.id}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-white">
                        {dev.deviceName}
                      </span>
                      <span className="rounded border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                        {dev.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Source: <span className="font-medium">{dev.dataSource}</span>
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Connection Type:{' '}
                      {dev.connectionMode === 'historical_import'
                        ? 'Historical ZIP Import'
                        : dev.connectionMode === 'live'
                          ? 'Live Hardware Stream'
                          : 'Periodic Sync'}{' '}
                      · <span className="font-mono tabular-nums">{dev.recordCount.toLocaleString()}</span> records
                    </p>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Metrics: {dev.availableMetrics.join(', ') || 'Pending'}
                    </p>
                    {dev.lastSyncAt && (
                      <p className="font-mono text-[11px] text-slate-400">
                        Latest reading: {new Date(dev.lastSyncAt).toLocaleString()}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
            <h3 className="font-display text-base font-bold text-slate-900 dark:text-white mb-4">
              Import History
            </h3>
            {loading ? (
              <div className="space-y-3">
                <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800 animate-pulse" />
              </div>
            ) : importHistory.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No smartwatch ZIP batches imported yet.
              </p>
            ) : (
              <div className="space-y-3">
                {importHistory.map((batch) => (
                  <div
                    key={batch.id || batch.importedAt}
                    className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-4"
                  >
                    <div className="flex items-start gap-3">
                      <FileArchive className="mt-0.5 h-4 w-4 text-blue-600 dark:text-cyan-400 shrink-0" />
                      <div>
                        <p className="text-xs font-semibold text-slate-900 dark:text-white">
                          {batch.archiveName}
                        </p>
                        <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                          {new Date(batch.importedAt).toLocaleString()}
                        </p>
                      </div>
                    </div>
                    <div className="text-right font-mono text-xs tabular-nums">
                      <p className="font-semibold text-emerald-600 dark:text-emerald-400">
                        +{batch.importedRecords.toLocaleString()}
                      </p>
                      <p className="text-[11px] text-slate-500">{batch.duplicateRecords} dupes</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
