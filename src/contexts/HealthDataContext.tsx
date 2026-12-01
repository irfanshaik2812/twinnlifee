import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './AuthContext';
import { api } from '../services/api';
import {
  clearUserLocalDataset,
  deduplicateHealthRecords,
  loadUserLocalDataset,
  saveUserLocalDataset,
} from '../services/localHealthStore';
import {
  buildMetricSummariesFromRecords,
  computeExperimentPeriodsFromRecords,
  deriveDevicesFromRecords,
  isZipImportedProvenance,
} from '../utils/healthMetrics';
import type {
  DeviceConnectionInfo,
  EcgSerialConnectionState,
  EcgSession,
  ExperimentRecord,
  ImportReport,
  MetricSummaryCard,
  NormalizedHealthRecord,
} from '../types/health';

export interface LiveEcgTelemetry {
  connectionState: EcgSerialConnectionState;
  bpm: number | null;
  rrMs: number | null;
  leadOff: boolean;
  lastReceivedAt: string | null;
  deviceName: string;
}

const DEFAULT_LIVE_ECG: LiveEcgTelemetry = {
  connectionState: 'disconnected',
  bpm: null,
  rrMs: null,
  leadOff: false,
  lastReceivedAt: null,
  deviceName: 'ESP32 + AD8232 ECG (USB Serial)',
};

interface HealthDataContextValue {
  loading: boolean;
  records: NormalizedHealthRecord[];
  zipRecords: NormalizedHealthRecord[];
  summaries: MetricSummaryCard[];
  zipSummaries: MetricSummaryCard[];
  devices: DeviceConnectionInfo[];
  importHistory: ImportReport[];
  experiments: ExperimentRecord[];
  ecgSessions: EcgSession[];
  liveEcg: LiveEcgTelemetry;
  setLiveEcg: (next: LiveEcgTelemetry) => void;
  dateRange: { start: string | null; end: string | null };
  addImportedBatch: (report: ImportReport, newRecords: NormalizedHealthRecord[]) => Promise<ImportReport>;
  addSensorRecords: (newRecords: NormalizedHealthRecord[]) => Promise<void>;
  saveEcgSessionData: (session: EcgSession) => Promise<{ savedRemote: boolean; migrationRequired?: boolean }>;
  deleteEcgSessionData: (sessionId: string) => Promise<void>;
  createExperimentLocal: (payload: {
    name: string;
    description: string;
    target: string;
    durationDays: number;
    startDate: string;
    endDate: string;
    metrics: string[];
  }) => Promise<ExperimentRecord>;
  updateExperimentLocal: (id: string, payload: { status?: ExperimentRecord['status'] }) => Promise<ExperimentRecord>;
  analyzeExperimentLocal: (id: string) => Promise<ExperimentRecord>;
  clearLocalData: () => Promise<void>;
  refreshData: () => Promise<void>;
}

const HealthDataContext = createContext<HealthDataContextValue | null>(null);

export function HealthDataProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [loading, setLoading] = useState(true);
  const [records, setRecords] = useState<NormalizedHealthRecord[]>([]);
  const [importHistory, setImportHistory] = useState<ImportReport[]>([]);
  const [experiments, setExperiments] = useState<ExperimentRecord[]>([]);
  const [ecgSessions, setEcgSessions] = useState<EcgSession[]>([]);
  const [liveEcg, setLiveEcg] = useState<LiveEcgTelemetry>(DEFAULT_LIVE_ECG);

  const loadAllForUser = useCallback(async (userId: string) => {
    setLoading(true);
    try {
      const [localData, remoteHistoryRes, remoteExpRes, remoteImportHistRes, remoteEcgRes] = await Promise.all([
        loadUserLocalDataset(userId),
        api.getHealthHistory({ limit: 2000 }).catch(() => ({ records: [] })),
        api.listExperiments().catch(() => ({ experiments: [] })),
        api.getImportHistory().catch(() => ({ history: [] })),
        api.listEcgSessions().catch(() => ({ sessions: [] })),
      ]);

      const { merged } = deduplicateHealthRecords(
        localData.records,
        remoteHistoryRes.records || [],
      );

      const mergedImports = [...localData.importHistory];
      for (const rep of remoteImportHistRes.history || []) {
        if (!mergedImports.some((m) => m.id && m.id === rep.id)) {
          mergedImports.push(rep);
        }
      }
      mergedImports.sort((a, b) => b.importedAt.localeCompare(a.importedAt));

      const mergedExperiments = [...localData.experiments];
      for (const exp of remoteExpRes.experiments || []) {
        if (!mergedExperiments.some((m) => m.id === exp.id)) {
          mergedExperiments.push(exp);
        }
      }
      mergedExperiments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const mergedEcgSessions: EcgSession[] = [...(localData.ecgSessions || [])];
      for (const sess of remoteEcgRes.sessions || []) {
        const idx = mergedEcgSessions.findIndex((s) => s.id === sess.id);
        if (idx === -1) {
          mergedEcgSessions.push(sess);
        } else if (sess.syncedToSupabase) {
          mergedEcgSessions[idx] = { ...mergedEcgSessions[idx], syncedToSupabase: true };
        }
      }
      mergedEcgSessions.sort((a, b) => b.startTime.localeCompare(a.startTime));

      setRecords(merged);
      setImportHistory(mergedImports);
      setExperiments(mergedExperiments);
      setEcgSessions(mergedEcgSessions);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!user?.id) {
      setRecords([]);
      setImportHistory([]);
      setExperiments([]);
      setEcgSessions([]);
      setLiveEcg(DEFAULT_LIVE_ECG);
      setLoading(false);
      return;
    }
    void loadAllForUser(user.id);
  }, [user?.id, loadAllForUser]);

  const addImportedBatch = useCallback(
    async (report: ImportReport, newRecords: NormalizedHealthRecord[]): Promise<ImportReport> => {
      if (!user?.id) throw new Error('You must be signed in to import health archives.');
      const current = await loadUserLocalDataset(user.id);
      const { merged, addedCount, duplicateCount } = deduplicateHealthRecords(
        current.records,
        newRecords,
      );

      const finalReport: ImportReport = {
        ...report,
        id: report.id || `zip-${Date.now()}`,
        importedRecords: addedCount,
        duplicateRecords: (report.duplicateRecords || 0) + duplicateCount,
      };

      const nextHistory = [finalReport, ...current.importHistory];
      await saveUserLocalDataset({
        userId: user.id,
        records: merged,
        importHistory: nextHistory,
        experiments: current.experiments,
        ecgSessions: current.ecgSessions,
        updatedAt: new Date().toISOString(),
      });

      setRecords(merged);
      setImportHistory(nextHistory);
      return finalReport;
    },
    [user?.id],
  );

  const addSensorRecords = useCallback(
    async (newRecords: NormalizedHealthRecord[]) => {
      if (!user?.id || newRecords.length === 0) return;
      const current = await loadUserLocalDataset(user.id);
      const { merged } = deduplicateHealthRecords(current.records, newRecords);
      await saveUserLocalDataset({
        userId: user.id,
        records: merged,
        importHistory: current.importHistory,
        experiments: current.experiments,
        ecgSessions: current.ecgSessions,
        updatedAt: new Date().toISOString(),
      });
      setRecords(merged);
    },
    [user?.id],
  );

  const saveEcgSessionData = useCallback(
    async (
      session: EcgSession,
    ): Promise<{ savedRemote: boolean; migrationRequired?: boolean }> => {
      if (!user?.id) throw new Error('You must be signed in to save ECG sessions.');

      let savedRemote = false;
      let migrationRequired = false;
      try {
        const res = await api.saveEcgSession(session);
        savedRemote = res.storageMode === 'supabase';
        migrationRequired = Boolean(res.migrationRequired);
      } catch {
        // Keep local IndexedDB save resilient even if internet / Supabase is temporarily unreachable
        savedRemote = false;
      }

      const storedSession: EcgSession = {
        ...session,
        userId: user.id,
        syncedToSupabase: savedRemote,
      };

      // Derive genuine BPM NormalizedHealthRecords (strictly from firmware-calculated BPM, never raw ADC)
      const bpmHealthRecords: NormalizedHealthRecord[] = session.bpmReadings
        .filter((pt) => Number.isFinite(pt.bpm) && pt.bpm >= 25 && pt.bpm <= 240)
        .map((pt, idx) => ({
          id: `ecg-bpm-${session.id}-${idx}`,
          userId: user.id,
          metric: 'heart_rate',
          metricLabel: 'Heart Rate',
          value: pt.bpm,
          unit: 'bpm',
          recordedAt: pt.recordedAt,
          endTime: null,
          source: 'esp32:ad8232:usb_serial',
          deviceName: session.deviceName,
          dataTypeName: 'esp32_ad8232_ecg_bpm',
          provenance: 'esp32_ad8232_serial',
          batchId: session.id,
          recordHash: `${user.id}|esp32_ad8232_serial|heart_rate|${pt.recordedAt}|${pt.bpm}`,
        }));

      const current = await loadUserLocalDataset(user.id);
      const { merged } = deduplicateHealthRecords(current.records, bpmHealthRecords);
      const nextSessions = [
        storedSession,
        ...(current.ecgSessions || []).filter((s) => s.id !== storedSession.id),
      ].sort((a, b) => b.startTime.localeCompare(a.startTime));

      await saveUserLocalDataset({
        userId: user.id,
        records: merged,
        importHistory: current.importHistory,
        experiments: current.experiments,
        ecgSessions: nextSessions,
        updatedAt: new Date().toISOString(),
      });

      setRecords(merged);
      setEcgSessions(nextSessions);
      return { savedRemote, migrationRequired };
    },
    [user?.id],
  );

  const deleteEcgSessionData = useCallback(
    async (sessionId: string) => {
      if (!user?.id) return;
      await api.deleteEcgSession(sessionId).catch(() => null);
      const current = await loadUserLocalDataset(user.id);
      const nextSessions = (current.ecgSessions || []).filter((s) => s.id !== sessionId);
      const remainingRecords = current.records.filter(
        (r) => !(r.provenance === 'esp32_ad8232_serial' && r.batchId === sessionId),
      );
      await saveUserLocalDataset({
        userId: user.id,
        records: remainingRecords,
        importHistory: current.importHistory,
        experiments: current.experiments,
        ecgSessions: nextSessions,
        updatedAt: new Date().toISOString(),
      });
      setRecords(remainingRecords);
      setEcgSessions(nextSessions);
    },
    [user?.id],
  );

  const createExperimentLocal = useCallback(
    async (payload: {
      name: string;
      description: string;
      target: string;
      durationDays: number;
      startDate: string;
      endDate: string;
      metrics: string[];
    }): Promise<ExperimentRecord> => {
      if (!user?.id) throw new Error('Authentication required.');
      const { baselineSummary, followupSummary } = computeExperimentPeriodsFromRecords(
        records,
        payload.startDate,
        payload.endDate,
        payload.durationDays,
        payload.metrics,
      );

      const newExp: ExperimentRecord = {
        id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        userId: user.id,
        name: payload.name,
        description: payload.description,
        target: payload.target,
        durationDays: payload.durationDays,
        startDate: payload.startDate,
        endDate: payload.endDate,
        metrics: payload.metrics,
        status: 'active',
        baselineSummary,
        followupSummary,
        aiExplanation: null,
        createdAt: new Date().toISOString(),
      };

      const current = await loadUserLocalDataset(user.id);
      const nextExperiments = [newExp, ...current.experiments];
      await saveUserLocalDataset({
        userId: user.id,
        records: current.records,
        importHistory: current.importHistory,
        experiments: nextExperiments,
        ecgSessions: current.ecgSessions,
        updatedAt: new Date().toISOString(),
      });
      setExperiments(nextExperiments);
      return newExp;
    },
    [user?.id, records],
  );

  const updateExperimentLocal = useCallback(
    async (
      id: string,
      payload: { status?: ExperimentRecord['status'] },
    ): Promise<ExperimentRecord> => {
      if (!user?.id) throw new Error('Authentication required.');
      const target = experiments.find((e) => e.id === id);
      if (!target) throw new Error('Experiment not found.');

      const { baselineSummary, followupSummary } = computeExperimentPeriodsFromRecords(
        records,
        target.startDate,
        target.endDate,
        target.durationDays,
        target.metrics,
      );

      const updated: ExperimentRecord = {
        ...target,
        status: payload.status || target.status,
        baselineSummary,
        followupSummary,
      };

      const current = await loadUserLocalDataset(user.id);
      const nextExperiments = current.experiments.map((e) => (e.id === id ? updated : e));
      await saveUserLocalDataset({
        userId: user.id,
        records: current.records,
        importHistory: current.importHistory,
        experiments: nextExperiments,
        ecgSessions: current.ecgSessions,
        updatedAt: new Date().toISOString(),
      });
      setExperiments(nextExperiments);
      return updated;
    },
    [user?.id, experiments, records],
  );

  const analyzeExperimentLocal = useCallback(
    async (id: string): Promise<ExperimentRecord> => {
      if (!user?.id) throw new Error('Authentication required.');
      const target = experiments.find((e) => e.id === id);
      if (!target) throw new Error('Experiment not found.');

      const { baselineSummary, followupSummary } = computeExperimentPeriodsFromRecords(
        records,
        target.startDate,
        target.endDate,
        target.durationDays,
        target.metrics,
      );

      const enriched: ExperimentRecord = {
        ...target,
        baselineSummary,
        followupSummary,
      };

      const res = await api.analyzeExperimentPayload(enriched);
      const analyzed = res.experiment;

      const current = await loadUserLocalDataset(user.id);
      const nextExperiments = current.experiments.map((e) => (e.id === id ? analyzed : e));
      await saveUserLocalDataset({
        userId: user.id,
        records: current.records,
        importHistory: current.importHistory,
        experiments: nextExperiments,
        ecgSessions: current.ecgSessions,
        updatedAt: new Date().toISOString(),
      });
      setExperiments(nextExperiments);
      return analyzed;
    },
    [user?.id, experiments, records],
  );

  const clearLocalData = useCallback(async () => {
    if (!user?.id) return;
    await clearUserLocalDataset(user.id);
    setRecords([]);
    setImportHistory([]);
    setExperiments([]);
    setEcgSessions([]);
  }, [user?.id]);

  const refreshData = useCallback(async () => {
    if (!user?.id) return;
    await loadAllForUser(user.id);
  }, [user?.id, loadAllForUser]);

  const zipRecords = useMemo(
    () => records.filter((r) => isZipImportedProvenance(r.provenance)),
    [records],
  );
  const summaries = useMemo(() => buildMetricSummariesFromRecords(records), [records]);
  const zipSummaries = useMemo(() => buildMetricSummariesFromRecords(zipRecords), [zipRecords]);
  const devices = useMemo(
    () => deriveDevicesFromRecords(records, importHistory),
    [records, importHistory],
  );
  const dateRange = useMemo(() => {
    if (records.length === 0) return { start: null, end: null };
    const sorted = records.map((r) => r.recordedAt).sort();
    return { start: sorted[0] || null, end: sorted[sorted.length - 1] || null };
  }, [records]);

  return (
    <HealthDataContext.Provider
      value={{
        loading,
        records,
        zipRecords,
        summaries,
        zipSummaries,
        devices,
        importHistory,
        experiments,
        ecgSessions,
        liveEcg,
        setLiveEcg,
        dateRange,
        addImportedBatch,
        addSensorRecords,
        saveEcgSessionData,
        deleteEcgSessionData,
        createExperimentLocal,
        updateExperimentLocal,
        analyzeExperimentLocal,
        clearLocalData,
        refreshData,
      }}
    >
      {children}
    </HealthDataContext.Provider>
  );
}

export function useHealthData() {
  const ctx = useContext(HealthDataContext);
  if (!ctx) throw new Error('useHealthData must be used inside HealthDataProvider');
  return ctx;
}
