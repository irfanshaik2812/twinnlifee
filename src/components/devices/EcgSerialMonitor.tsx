import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Download,
  HeartPulse,
  Pause,
  Play,
  Plug,
  Radio,
  RotateCcw,
  Save,
  Square,
  Trash2,
  Unplug,
  Usb,
} from 'lucide-react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { useAuth } from '../../contexts/AuthContext';
import { useHealthData } from '../../contexts/HealthDataContext';
import { useTheme } from '../../contexts/ThemeContext';
import {
  checkWebSerialCompatibility,
  requestAndOpenEsp32Port,
  startSerialEcgStream,
  SUPPORTED_BAUD_RATES,
  type SerialPortHandle,
  type SerialReadSessionController,
} from '../../services/webSerialEcg';
import type {
  EcgLeadOffEvent,
  EcgSample,
  EcgSerialConnectionState,
  EcgSession,
} from '../../types/health';
import {
  computeEcgSignalQuality,
  summarizeEcgSession,
} from '../../utils/ecgSerialParser';
import { ESP32_AD8232_FIRMWARE_INO } from '../../utils/esp32FirmwareTemplate';

type TimeWindowSec = 2 | 5 | 10 | 15;
type YAxisMode = 'auto' | 'adc_12bit' | 'centered';

const MAX_RING_SAMPLES = 4500;
const MAX_RECORDED_SAMPLES_PER_SESSION = 30000;

function formatDurationClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getStatusDisplay(
  state: EcgSerialConnectionState,
  isStale: boolean,
): { label: string; className: string } {
  if (state === 'unsupported') {
    return {
      label: 'Browser Unsupported',
      className:
        'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300',
    };
  }
  if (state === 'error') {
    return {
      label: 'Connection Error',
      className:
        'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300',
    };
  }
  if (state === 'connecting') {
    return {
      label: 'Connecting Port...',
      className:
        'border-cyan-300 dark:border-cyan-800 bg-cyan-50 dark:bg-cyan-950/40 text-cyan-800 dark:text-cyan-300',
    };
  }
  if (state === 'lead_off') {
    return {
      label: 'Lead-Off Warning',
      className:
        'border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300',
    };
  }
  if (state === 'receiving_data') {
    if (isStale) {
      return {
        label: 'Connected (No Recent Packets)',
        className:
          'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300',
      };
    }
    return {
      label: 'Receiving Live ECG',
      className:
        'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300',
    };
  }
  if (state === 'connected') {
    return {
      label: 'Connected (Awaiting Data)',
      className:
        'border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300',
    };
  }
  return {
    label: 'Disconnected',
    className:
      'border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300',
  };
}

export function EcgSerialMonitor() {
  const { user } = useAuth();
  const { theme } = useTheme();
  const {
    ecgSessions,
    saveEcgSessionData,
    deleteEcgSessionData,
    setLiveEcg,
  } = useHealthData();

  const compatibility = useMemo(() => checkWebSerialCompatibility(), []);

  // Serial settings & status
  const [baudRate, setBaudRate] = useState<number>(115200);
  const [strictJsonOnly, setStrictJsonOnly] = useState<boolean>(false);
  const [connectionState, setConnectionState] = useState<EcgSerialConnectionState>(
    compatibility.supported ? 'disconnected' : 'unsupported',
  );
  const [portLabel, setPortLabel] = useState<string | null>(null);
  const [connectedAtMs, setConnectedAtMs] = useState<number | null>(null);
  const [connectionDurationSec, setConnectionDurationSec] = useState<number>(0);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Acquisition & visualization controls
  const [isMonitoring, setIsMonitoring] = useState<boolean>(false);
  const [isVisualPaused, setIsVisualPaused] = useState<boolean>(false);
  const [timeWindowSec, setTimeWindowSec] = useState<TimeWindowSec>(5);
  const [yAxisMode, setYAxisMode] = useState<YAxisMode>('auto');

  // Throttled numeric telemetry readouts
  const [latestAdc, setLatestAdc] = useState<number | null>(null);
  const [latestBpm, setLatestBpm] = useState<number | null>(null);
  const [latestRrMs, setLatestRrMs] = useState<number | null>(null);
  const [leadOffActive, setLeadOffActive] = useState<boolean>(false);
  const [lastPacketAt, setLastPacketAt] = useState<string | null>(null);
  const [isSignalStale, setIsSignalStale] = useState<boolean>(false);
  const [sampleRateHz, setSampleRateHz] = useState<number>(0);
  const [recordedCount, setRecordedCount] = useState<number>(0);
  const [malformedCount, setMalformedCount] = useState<number>(0);
  const [lastMalformedMsg, setLastMalformedMsg] = useState<string | null>(null);
  const [signalQuality, setSignalQuality] = useState<{
    score: number;
    label: 'Good' | 'Fair' | 'Poor' | 'No Signal';
  }>({ score: 0, label: 'No Signal' });

  // Saving & sessions UI
  const [savingSession, setSavingSession] = useState<boolean>(false);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [showFirmware, setShowFirmware] = useState<boolean>(false);
  const [copiedFirmware, setCopiedFirmware] = useState<boolean>(false);

  // Refs for high-FPS streaming without saturating React
  const portRef = useRef<SerialPortHandle | null>(null);
  const streamCtrlRef = useRef<SerialReadSessionController | null>(null);
  const ringBufferRef = useRef<Array<EcgSample & { clientTs: number }>>([]);
  const pausedSnapshotRef = useRef<Array<EcgSample & { clientTs: number }>>([]);
  const sessionSamplesRef = useRef<EcgSample[]>([]);
  const sessionStartIsoRef = useRef<string | null>(null);
  const sessionEndIsoRef = useRef<string | null>(null);
  const leadOffLogRef = useRef<EcgLeadOffEvent[]>([]);
  const openLeadOffStartRef = useRef<string | null>(null);
  const packetTimestampsRef = useRef<number[]>([]);
  const malformedCountRef = useRef<number>(0);
  const lastPacketMsRef = useRef<number>(0);
  const isMonitoringRef = useRef<boolean>(false);
  const isVisualPausedRef = useRef<boolean>(false);
  const connectionStateRef = useRef<EcgSerialConnectionState>(connectionState);
  const portLabelRef = useRef<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const timeWindowRef = useRef<TimeWindowSec>(timeWindowSec);
  const yAxisModeRef = useRef<YAxisMode>(yAxisMode);
  const themeRef = useRef(theme);

  useEffect(() => {
    isMonitoringRef.current = isMonitoring;
  }, [isMonitoring]);

  useEffect(() => {
    isVisualPausedRef.current = isVisualPaused;
    if (isVisualPaused) {
      pausedSnapshotRef.current = [...ringBufferRef.current];
    }
  }, [isVisualPaused]);

  useEffect(() => {
    connectionStateRef.current = connectionState;
  }, [connectionState]);

  useEffect(() => {
    portLabelRef.current = portLabel;
  }, [portLabel]);

  useEffect(() => {
    timeWindowRef.current = timeWindowSec;
  }, [timeWindowSec]);

  useEffect(() => {
    yAxisModeRef.current = yAxisMode;
  }, [yAxisMode]);

  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  // Connection duration + stale packet watchdog + UI metric refresh (every 200ms while connected)
  useEffect(() => {
    const connected =
      connectionState === 'connected' ||
      connectionState === 'receiving_data' ||
      connectionState === 'lead_off';

    if (!connected) {
      setConnectionDurationSec(0);
      setIsSignalStale(false);
      return;
    }

    const timer = window.setInterval(() => {
      const now = Date.now();
      if (connectedAtMs) {
        setConnectionDurationSec(Math.floor((now - connectedAtMs) / 1000));
      }

      // Compute rolling packet rate over last 2 seconds
      const cutoff = now - 2000;
      packetTimestampsRef.current = packetTimestampsRef.current.filter((t) => t >= cutoff);
      const hz = Number((packetTimestampsRef.current.length / 2).toFixed(1));
      setSampleRateHz(hz);

      const stale = lastPacketMsRef.current > 0 && now - lastPacketMsRef.current > 3000;
      setIsSignalStale(stale);

      const tail = ringBufferRef.current.slice(-250);
      if (tail.length > 0) {
        const latest = tail[tail.length - 1];
        setLatestAdc(latest.ecgValue);
        setLatestBpm(latest.leadOff ? null : latest.bpm);
        setLatestRrMs(latest.leadOff ? null : latest.rrMs);
        setLeadOffActive(latest.leadOff);
        setLastPacketAt(latest.receivedAt);

        const q = computeEcgSignalQuality({
          samples: tail,
          malformedPacketCount: malformedCountRef.current,
          actualHz: hz,
        });
        setSignalQuality(q);

        setLiveEcg({
          connectionState: connectionStateRef.current,
          bpm: stale || latest.leadOff ? null : latest.bpm,
          rrMs: stale || latest.leadOff ? null : latest.rrMs,
          leadOff: latest.leadOff,
          lastReceivedAt: latest.receivedAt,
          deviceName: portLabelRef.current
            ? `ESP32 + AD8232 (${portLabelRef.current})`
            : 'ESP32 + AD8232 ECG (USB Serial)',
        });
      }

      setRecordedCount(sessionSamplesRef.current.length);
      setMalformedCount(malformedCountRef.current);
    }, 200);

    return () => window.clearInterval(timer);
  }, [connectionState, connectedAtMs, setLiveEcg]);

  // High-FPS <canvas> ECG oscilloscope render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let rafId = 0;

    const render = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(300, Math.floor(rect.width * dpr));
      const targetH = Math.max(220, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (ctx) {
        const w = canvas.width;
        const h = canvas.height;
        const isDark = themeRef.current === 'dark';

        // Background
        ctx.fillStyle = isDark ? '#060a12' : '#f8fafc';
        ctx.fillRect(0, 0, w, h);

        // Clinical ECG Grid (minor + major squares)
        const minorStep = 20 * dpr;
        const majorStep = minorStep * 5;

        ctx.strokeStyle = isDark ? 'rgba(30, 41, 59, 0.55)' : 'rgba(203, 213, 225, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = 0; x <= w; x += minorStep) {
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
        }
        for (let y = 0; y <= h; y += minorStep) {
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
        }
        ctx.stroke();

        ctx.strokeStyle = isDark ? 'rgba(51, 65, 85, 0.8)' : 'rgba(148, 163, 184, 0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = 0; x <= w; x += majorStep) {
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
        }
        for (let y = 0; y <= h; y += majorStep) {
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
        }
        ctx.stroke();

        const windowMs = timeWindowRef.current * 1000;
        const sourcePoints = isVisualPausedRef.current
          ? pausedSnapshotRef.current
          : ringBufferRef.current;

        const nowTs =
          isVisualPausedRef.current && sourcePoints.length > 0
            ? sourcePoints[sourcePoints.length - 1].clientTs
            : Date.now();
        const startTs = nowTs - windowMs;
        const visible = sourcePoints.filter((p) => p.clientTs >= startTs);

        if (visible.length >= 2) {
          let yMin = 0;
          let yMax = 4095;
          const mode = yAxisModeRef.current;

          if (mode === 'auto') {
            let minVal = Infinity;
            let maxVal = -Infinity;
            for (const pt of visible) {
              if (!pt.leadOff) {
                if (pt.ecgValue < minVal) minVal = pt.ecgValue;
                if (pt.ecgValue > maxVal) maxVal = pt.ecgValue;
              }
            }
            if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
              yMin = 0;
              yMax = 4095;
            } else {
              const span = Math.max(80, maxVal - minVal);
              const pad = span * 0.18;
              yMin = minVal - pad;
              yMax = maxVal + pad;
            }
          } else if (mode === 'centered') {
            let sum = 0;
            let cnt = 0;
            for (const pt of visible) {
              if (!pt.leadOff) {
                sum += pt.ecgValue;
                cnt += 1;
              }
            }
            const mid = cnt > 0 ? sum / cnt : 2048;
            yMin = mid - 500;
            yMax = mid + 500;
          }

          const yRange = Math.max(1, yMax - yMin);
          const padY = 16 * dpr;
          const plotH = h - padY * 2;

          // Y-axis baseline & bounds labels
          ctx.fillStyle = isDark ? '#64748b' : '#475569';
          ctx.font = `${10 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          ctx.fillText(Math.round(yMax).toString(), 8 * dpr, 14 * dpr);
          ctx.fillText(Math.round(yMin).toString(), 8 * dpr, h - 6 * dpr);

          // Waveform trace segments (breaks color on lead-off)
          ctx.lineWidth = 2 * dpr;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';

          let prevLeadOff = visible[0].leadOff;
          ctx.beginPath();
          ctx.strokeStyle = prevLeadOff ? '#f59e0b' : isDark ? '#22d3ee' : '#0284c7';

          for (let i = 0; i < visible.length; i++) {
            const pt = visible[i];
            const x = ((pt.clientTs - startTs) / windowMs) * w;
            const normY = (pt.ecgValue - yMin) / yRange;
            const y = padY + (1 - Math.max(0, Math.min(1, normY))) * plotH;

            if (i === 0) {
              ctx.moveTo(x, y);
            } else if (pt.leadOff !== prevLeadOff) {
              ctx.stroke();
              ctx.beginPath();
              ctx.strokeStyle = pt.leadOff ? '#f59e0b' : isDark ? '#22d3ee' : '#0284c7';
              ctx.moveTo(x, y);
              prevLeadOff = pt.leadOff;
            } else {
              ctx.lineTo(x, y);
            }
          }
          ctx.stroke();

          // Leading sweep dot
          const last = visible[visible.length - 1];
          const lx = ((last.clientTs - startTs) / windowMs) * w;
          const ly =
            padY +
            (1 - Math.max(0, Math.min(1, (last.ecgValue - yMin) / yRange))) * plotH;
          ctx.fillStyle = last.leadOff ? '#f59e0b' : '#10b981';
          ctx.beginPath();
          ctx.arc(lx, ly, 3.5 * dpr, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = isDark ? '#64748b' : '#64748b';
          ctx.font = `${12 * dpr}px ui-sans-serif, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(
            'Awaiting live ESP32 + AD8232 serial ECG waveform...',
            w / 2,
            h / 2,
          );
          ctx.textAlign = 'left';
        }
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const stopSerialCleanup = useCallback(async () => {
    const ctrl = streamCtrlRef.current;
    streamCtrlRef.current = null;
    if (ctrl) {
      await ctrl.stop().catch(() => undefined);
    }
    const port = portRef.current;
    portRef.current = null;
    if (port) {
      await port.close().catch(() => undefined);
    }
  }, []);

  // Ensure serial port lock and handle are released on unmount
  useEffect(() => {
    return () => {
      void stopSerialCleanup();
      setLiveEcg({
        connectionState: 'disconnected',
        bpm: null,
        rrMs: null,
        leadOff: false,
        lastReceivedAt: null,
        deviceName: 'ESP32 + AD8232 ECG (USB Serial)',
      });
    };
  }, [stopSerialCleanup, setLiveEcg]);

  const handleClearWaveform = () => {
    ringBufferRef.current = [];
    pausedSnapshotRef.current = [];
    setStatusNotice('Waveform view cleared. Active acquisition continues if connected.');
  };

  const handleStartMonitoring = () => {
    sessionSamplesRef.current = [];
    leadOffLogRef.current = [];
    openLeadOffStartRef.current = null;
    sessionStartIsoRef.current = new Date().toISOString();
    sessionEndIsoRef.current = null;
    setRecordedCount(0);
    setIsMonitoring(true);
    setStatusNotice('Session capture started. Incoming ECG samples are being recorded.');
  };

  const handleStopMonitoring = () => {
    setIsMonitoring(false);
    sessionEndIsoRef.current = new Date().toISOString();
    if (openLeadOffStartRef.current) {
      const startMs = new Date(openLeadOffStartRef.current).getTime();
      const endIso = sessionEndIsoRef.current;
      leadOffLogRef.current.push({
        startedAt: openLeadOffStartRef.current,
        endedAt: endIso,
        durationMs: Math.max(0, new Date(endIso).getTime() - startMs),
      });
      openLeadOffStartRef.current = null;
    }
    setStatusNotice(
      `Monitoring stopped (${sessionSamplesRef.current.length.toLocaleString()} samples captured). Click Save Session to store.`,
    );
  };

  const handleDisconnect = async () => {
    setStatusError(null);
    if (isMonitoringRef.current) {
      handleStopMonitoring();
    }
    await stopSerialCleanup();
    setConnectionState(compatibility.supported ? 'disconnected' : 'unsupported');
    setConnectedAtMs(null);
    setSampleRateHz(0);
    setIsSignalStale(false);
    setLatestBpm(null);
    setLatestRrMs(null);
    setLiveEcg({
      connectionState: 'disconnected',
      bpm: null,
      rrMs: null,
      leadOff: false,
      lastReceivedAt: null,
      deviceName: 'ESP32 + AD8232 ECG (USB Serial)',
    });
    setStatusNotice('ESP32 USB Serial port disconnected cleanly.');
  };

  const handleConnect = async () => {
    if (!compatibility.supported) return;
    setStatusError(null);
    setStatusNotice(null);
    await stopSerialCleanup();
    setConnectionState('connecting');

    try {
      const { port, portInfo } = await requestAndOpenEsp32Port(baudRate);
      portRef.current = port;
      setPortLabel(portInfo.label);
      setConnectedAtMs(Date.now());
      setConnectionState('connected');

      // Reset diagnostic counters & begin fresh capture buffer automatically on connect
      malformedCountRef.current = 0;
      setMalformedCount(0);
      setLastMalformedMsg(null);
      lastPacketMsRef.current = 0;
      packetTimestampsRef.current = [];
      ringBufferRef.current = [];
      sessionSamplesRef.current = [];
      leadOffLogRef.current = [];
      openLeadOffStartRef.current = null;
      sessionStartIsoRef.current = new Date().toISOString();
      sessionEndIsoRef.current = null;
      setRecordedCount(0);
      setIsMonitoring(true);

      streamCtrlRef.current = startSerialEcgStream({
        port,
        strictJsonOnly,
        onSample: (sample) => {
          const now = Date.now();
          lastPacketMsRef.current = now;
          packetTimestampsRef.current.push(now);

          ringBufferRef.current.push({ ...sample, clientTs: now });
          if (ringBufferRef.current.length > MAX_RING_SAMPLES) {
            ringBufferRef.current.splice(0, ringBufferRef.current.length - MAX_RING_SAMPLES);
          }

          if (
            isMonitoringRef.current &&
            sessionSamplesRef.current.length < MAX_RECORDED_SAMPLES_PER_SESSION
          ) {
            sessionSamplesRef.current.push(sample);
            sessionEndIsoRef.current = sample.receivedAt;

            if (sample.leadOff && !openLeadOffStartRef.current) {
              openLeadOffStartRef.current = sample.receivedAt;
            } else if (!sample.leadOff && openLeadOffStartRef.current) {
              leadOffLogRef.current.push({
                startedAt: openLeadOffStartRef.current,
                endedAt: sample.receivedAt,
                durationMs: Math.max(
                  0,
                  new Date(sample.receivedAt).getTime() -
                    new Date(openLeadOffStartRef.current).getTime(),
                ),
              });
              openLeadOffStartRef.current = null;
            }
          }

          const nextState: EcgSerialConnectionState = sample.leadOff
            ? 'lead_off'
            : 'receiving_data';
          if (connectionStateRef.current !== nextState) {
            setConnectionState(nextState);
          }
        },
        onMalformedLine: (_rawLine, error) => {
          malformedCountRef.current += 1;
          setMalformedCount(malformedCountRef.current);
          setLastMalformedMsg(error);
        },
        onDisconnected: (reason) => {
          portRef.current = null;
          streamCtrlRef.current = null;
          if (isMonitoringRef.current) {
            setIsMonitoring(false);
            sessionEndIsoRef.current = new Date().toISOString();
          }
          setConnectionState('disconnected');
          setConnectedAtMs(null);
          setSampleRateHz(0);
          setLatestBpm(null);
          setLatestRrMs(null);
          setLiveEcg({
            connectionState: 'disconnected',
            bpm: null,
            rrMs: null,
            leadOff: false,
            lastReceivedAt: null,
            deviceName: 'ESP32 + AD8232 ECG (USB Serial)',
          });
          setStatusError(reason || 'USB Serial device disconnected.');
        },
        onError: (msg) => {
          portRef.current = null;
          streamCtrlRef.current = null;
          setIsMonitoring(false);
          setConnectionState('error');
          setStatusError(msg);
        },
      });
    } catch (err) {
      setConnectionState('error');
      setStatusError(err instanceof Error ? err.message : 'Unable to connect ESP32.');
    }
  };

  const handleSaveSession = async () => {
    const samples = sessionSamplesRef.current;
    if (samples.length === 0) {
      setStatusError('No ECG samples captured in the current session to save.');
      return;
    }

    setSavingSession(true);
    setStatusError(null);
    setStatusNotice(null);

    try {
      const startTime = sessionStartIsoRef.current || samples[0].receivedAt;
      const endTime = sessionEndIsoRef.current || samples[samples.length - 1].receivedAt;
      const leadOffLog = [...leadOffLogRef.current];
      const summary = summarizeEcgSession({
        samples,
        leadOffLog,
        malformedPacketCount: malformedCountRef.current,
        startTime,
        endTime,
      });

      const session: EcgSession = {
        id: `ecg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        userId: user?.id || '',
        deviceId: 'esp32-ad8232-usb-serial',
        deviceName: portLabel ? `ESP32 + AD8232 (${portLabel})` : 'ESP32 + AD8232 (USB Serial)',
        portLabel,
        baudRate,
        startTime,
        endTime,
        durationSeconds: summary.durationSeconds,
        samplingHz: summary.samplingHz,
        sampleCount: summary.sampleCount,
        validBpmCount: summary.validBpmCount,
        avgBpm: summary.avgBpm,
        minBpm: summary.minBpm,
        maxBpm: summary.maxBpm,
        avgRrMs: summary.avgRrMs,
        leadOffEvents: leadOffLog.length,
        leadOffLog,
        signalQualityScore: summary.signalQualityScore,
        signalQualityLabel: summary.signalQualityLabel,
        malformedPacketCount: malformedCountRef.current,
        samples: [...samples],
        bpmReadings: summary.bpmReadings,
        createdAt: new Date().toISOString(),
      };

      const res = await saveEcgSessionData(session);
      setStatusNotice(
        res.savedRemote
          ? `Saved ECG session (${summary.sampleCount.toLocaleString()} samples) to local storage and Supabase.`
          : res.migrationRequired
            ? `Saved ECG session locally in browser IndexedDB (${summary.sampleCount.toLocaleString()} samples). Run supabase/migrations/20261201_ecg_sessions.sql in Supabase SQL Editor to enable cloud waveform sync.`
            : `Saved ECG session offline in browser IndexedDB (${summary.sampleCount.toLocaleString()} samples).`,
      );
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to save ECG session.');
    } finally {
      setSavingSession(false);
    }
  };

  const handleCopyFirmware = async () => {
    try {
      await navigator.clipboard.writeText(ESP32_AD8232_FIRMWARE_INO);
      setCopiedFirmware(true);
      window.setTimeout(() => setCopiedFirmware(false), 2000);
    } catch {
      setStatusError('Clipboard permission unavailable. Use Download .ino instead.');
    }
  };

  const handleDownloadFirmware = () => {
    const blob = new Blob([ESP32_AD8232_FIRMWARE_INO], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lifetwin_esp32_ad8232.ino';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportSessionJson = (sess: EcgSession) => {
    const blob = new Blob([JSON.stringify(sess, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lifetwin-ecg-${sess.startTime.slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isConnected =
    connectionState === 'connected' ||
    connectionState === 'receiving_data' ||
    connectionState === 'lead_off';
  const statusDisplay = getStatusDisplay(connectionState, isSignalStale);

  const expandedSession = useMemo(
    () => ecgSessions.find((s) => s.id === expandedSessionId) || null,
    [ecgSessions, expandedSessionId],
  );

  const replayWaveformData = useMemo(() => {
    if (!expandedSession || expandedSession.samples.length === 0) return [];
    const total = expandedSession.samples.length;
    const step = Math.max(1, Math.ceil(total / 1000));
    const t0 = new Date(expandedSession.startTime).getTime();
    const out: Array<{ tSec: number; adc: number }> = [];
    for (let i = 0; i < total; i += step) {
      const s = expandedSession.samples[i];
      const tMs = new Date(s.receivedAt).getTime() - t0;
      out.push({
        tSec: Number((Math.max(0, tMs) / 1000).toFixed(2)),
        adc: s.ecgValue,
      });
    }
    return out;
  }, [expandedSession]);

  return (
    <div className="space-y-6">
      {/* Experimental Non-Diagnostic & Browser Compatibility Notices */}
      {!compatibility.supported && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 text-xs text-amber-900 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="space-y-1">
            <p className="font-semibold">Desktop Chrome / Edge Required for USB Web Serial</p>
            <p className="leading-relaxed">{compatibility.reason}</p>
          </div>
        </div>
      )}

      {/* A. Connection Header & Controls */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <Usb className="h-5 w-5 text-cyan-600 dark:text-cyan-400" />
              <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                ECG Monitoring — ESP32 + AD8232 (USB Serial)
              </h3>
              <span
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-semibold ${statusDisplay.className}`}
              >
                <Radio className="h-3 w-3" />
                <span>{statusDisplay.label}</span>
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Plug your ESP32 into USB on Windows 11/desktop Chrome or Edge, close Arduino IDE Serial Monitor so the COM port is free, and click Connect ESP32.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5">
              <span className="text-[11px] font-medium text-slate-500">Baud:</span>
              <select
                value={baudRate}
                disabled={isConnected || connectionState === 'connecting'}
                onChange={(e) => setBaudRate(Number(e.target.value))}
                className="bg-transparent text-xs font-mono font-semibold text-slate-900 dark:text-white focus:outline-none disabled:opacity-50"
              >
                {SUPPORTED_BAUD_RATES.map((rate) => (
                  <option key={rate} value={rate} className="bg-white dark:bg-slate-900">
                    {rate}
                  </option>
                ))}
              </select>
            </div>

            <label className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={strictJsonOnly}
                disabled={isConnected || connectionState === 'connecting'}
                onChange={(e) => setStrictJsonOnly(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-0"
              />
              <span>Strict JSON Lines</span>
            </label>

            {!isConnected ? (
              <button
                type="button"
                disabled={!compatibility.supported || connectionState === 'connecting'}
                onClick={() => void handleConnect()}
                className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                <Plug className="h-4 w-4" />
                <span>{connectionState === 'connecting' ? 'Connecting...' : 'Connect ESP32'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 whitespace-nowrap"
              >
                <Unplug className="h-4 w-4" />
                <span>Disconnect Device</span>
              </button>
            )}
          </div>
        </div>

        {/* Port Metadata Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 border-t border-slate-200 dark:border-slate-800 pt-3 text-xs">
          <div>
            <p className="text-[11px] text-slate-500">COM Port</p>
            <p className="font-mono font-semibold text-slate-900 dark:text-white truncate">
              {portLabel || 'Not selected'}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Baud Rate</p>
            <p className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
              {baudRate.toLocaleString()} bps
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Connection Duration</p>
            <p className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
              {isConnected ? formatDurationClock(connectionDurationSec) : '00:00'}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Sample Rate</p>
            <p className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
              {isConnected ? `${sampleRateHz} Hz` : '0 Hz'}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Last Packet</p>
            <p className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
              {lastPacketAt ? new Date(lastPacketAt).toLocaleTimeString() : '--'}
            </p>
          </div>
        </div>

        {statusError && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{statusError}</span>
          </div>
        )}

        {statusNotice && (
          <div className="flex items-start gap-2 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
            <Check className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{statusNotice}</span>
          </div>
        )}

        {malformedCount > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2 text-[11px] text-amber-800 dark:text-amber-300">
            <span>
              Malformed serial packets skipped:{' '}
              <strong className="font-mono tabular-nums">{malformedCount}</strong>
              {lastMalformedMsg ? ` — Latest: ${lastMalformedMsg}` : ''}
            </span>
          </div>
        )}
      </div>

      {/* B. Live ECG Telemetry Readout Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-medium text-slate-500">Firmware Heart Rate</p>
            <HeartPulse className="h-4 w-4 text-rose-500" />
          </div>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {latestBpm !== null && !isSignalStale && !leadOffActive ? latestBpm : '--'}{' '}
            <span className="text-xs font-normal text-slate-500">BPM</span>
          </p>
          <p className="mt-1 text-[10px] text-slate-500">
            Provided by ESP32 firmware only
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-medium text-slate-500">Raw ADC Reading</p>
            <Activity className="h-4 w-4 text-cyan-500" />
          </div>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {latestAdc !== null ? latestAdc : '--'}{' '}
            <span className="text-xs font-normal text-slate-500">ADC</span>
          </p>
          <p className="mt-1 text-[10px] text-slate-500">12-bit AD8232 output (0–4095)</p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-[11px] font-medium text-slate-500">Firmware R-R Interval</p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {latestRrMs !== null && !isSignalStale && !leadOffActive ? latestRrMs : '--'}{' '}
            <span className="text-xs font-normal text-slate-500">ms</span>
          </p>
          <p className="mt-1 text-[10px] text-slate-500">Measured beat-to-beat interval</p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-[11px] font-medium text-slate-500">Electrode Contact</p>
          <p
            className={`mt-1 font-display text-lg font-bold ${
              !isConnected
                ? 'text-slate-500'
                : leadOffActive
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {!isConnected ? 'Idle' : leadOffActive ? 'Lead-Off!' : 'Attached'}
          </p>
          <p className="mt-1 text-[10px] text-slate-500">
            {leadOffActive
              ? 'Check RA / LA / RL pads & cables'
              : 'LO+ / LO- pins normal'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-[11px] font-medium text-slate-500">Signal Quality</p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {signalQuality.label}{' '}
            <span className="text-xs font-normal text-slate-500">
              ({signalQuality.score}%)
            </span>
          </p>
          <p className="mt-1 text-[10px] text-slate-500 font-mono tabular-nums">
            Captured: {recordedCount.toLocaleString()} pts
          </p>
        </div>
      </div>

      {/* C. Live Scrolling ECG Waveform Display & Session Controls */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 mr-1">
              Window:
            </span>
            {([2, 5, 10, 15] as TimeWindowSec[]).map((sec) => (
              <button
                key={sec}
                type="button"
                onClick={() => setTimeWindowSec(sec)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-mono font-semibold ${
                  timeWindowSec === sec
                    ? 'border-blue-600 bg-blue-600 text-white'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {sec}s
              </button>
            ))}

            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 ml-2 mr-1">
              Y-Axis:
            </span>
            <select
              value={yAxisMode}
              onChange={(e) => setYAxisMode(e.target.value as YAxisMode)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium"
            >
              <option value="auto">Auto Fit</option>
              <option value="adc_12bit">0 – 4095 (12-bit ADC)</option>
              <option value="centered">Centered (±500)</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setIsVisualPaused((p) => !p)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {isVisualPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              <span>{isVisualPaused ? 'Resume Visual' : 'Pause Visual'}</span>
            </button>

            <button
              type="button"
              onClick={handleClearWaveform}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Clear Waveform</span>
            </button>
          </div>
        </div>

        {/* Live Canvas Strip */}
        <div className="relative overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
          <canvas ref={canvasRef} className="block h-72 w-full" />

          {isConnected && leadOffActive && (
            <div className="pointer-events-none absolute top-3 right-3 rounded border border-amber-400 bg-amber-950/85 px-3 py-1.5 text-xs font-semibold text-amber-200">
              LEAD-OFF DETECTED — Electrodes Detached
            </div>
          )}

          {isConnected && isSignalStale && (
            <div className="pointer-events-none absolute bottom-3 right-3 rounded border border-amber-400 bg-slate-950/85 px-3 py-1.5 text-xs font-medium text-amber-300">
              No incoming packets for &gt;3 seconds
            </div>
          )}

          {isVisualPaused && (
            <div className="pointer-events-none absolute top-3 left-3 rounded border border-cyan-500 bg-slate-950/85 px-2.5 py-1 text-[11px] font-semibold text-cyan-300">
              Display Frozen (Recording in background)
            </div>
          )}
        </div>

        {/* Session Recording Controls */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-t border-slate-200 dark:border-slate-800 pt-4">
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            For personal hardware experimentation and wellness visualization only — not for medical diagnosis.
          </p>

          <div className="flex flex-wrap items-center gap-2">
            {!isMonitoring ? (
              <button
                type="button"
                disabled={!isConnected}
                onClick={handleStartMonitoring}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <Play className="h-3.5 w-3.5" />
                <span>Start Monitoring</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStopMonitoring}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
              >
                <Square className="h-3.5 w-3.5" />
                <span>Stop Monitoring</span>
              </button>
            )}

            <button
              type="button"
              disabled={savingSession || recordedCount === 0}
              onClick={() => void handleSaveSession()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-40"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{savingSession ? 'Saving...' : 'Save Session'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* D. Saved ECG Sessions Replay & History */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Previous ECG Sessions ({ecgSessions.length})
            </h4>
            <p className="text-xs text-slate-500">
              Stored offline-first in IndexedDB and synced in batched waveform chunks when cloud tables are enabled.
            </p>
          </div>
        </div>

        {ecgSessions.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            No saved ECG sessions yet. Connect your ESP32 + AD8232, capture a strip, and click Save Session.
          </p>
        ) : (
          <div className="space-y-3">
            {ecgSessions.map((sess) => {
              const isExpanded = expandedSessionId === sess.id;
              return (
                <div
                  key={sess.id}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-3"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900 dark:text-white">
                          {new Date(sess.startTime).toLocaleString()}
                        </span>
                        <span className="rounded border border-slate-300 dark:border-slate-700 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                          {sess.signalQualityLabel} ({sess.signalQualityScore}%)
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                            sess.syncedToSupabase
                              ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                              : 'border-slate-300 dark:border-slate-700 text-slate-500'
                          }`}
                        >
                          {sess.syncedToSupabase ? 'Synced to Supabase' : 'Local IndexedDB'}
                        </span>
                      </div>
                      <p className="font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                        Duration {sess.durationSeconds}s · {sess.sampleCount.toLocaleString()} samples @ {sess.samplingHz} Hz ·{' '}
                        {sess.avgBpm !== null ? `Avg ${sess.avgBpm} BPM (${sess.minBpm}–${sess.maxBpm})` : 'Raw ADC only'}
                        {sess.avgRrMs !== null ? ` · Avg RR ${sess.avgRrMs} ms` : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedSessionId(isExpanded ? null : sess.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        <span>{isExpanded ? 'Hide Replay' : 'Inspect Waveform'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportSessionJson(sess)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Download JSON"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteEcgSessionData(sess.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                        title="Delete Session"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-4">
                      <div>
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                          Recorded ECG Waveform Replay (ADC)
                        </p>
                        <div className="h-52 w-full">
                          <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={replayWaveformData}>
                              <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                              <XAxis dataKey="tSec" unit="s" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                              <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" domain={['auto', 'auto']} />
                              <Tooltip
                                contentStyle={{
                                  backgroundColor: '#0f172a',
                                  border: '1px solid #1e293b',
                                  borderRadius: '8px',
                                  color: '#f8fafc',
                                  fontSize: '12px',
                                }}
                              />
                              <Line
                                type="monotone"
                                dataKey="adc"
                                stroke="#0891b2"
                                strokeWidth={1.75}
                                dot={false}
                                isAnimationActive={false}
                              />
                            </LineChart>
                          </ResponsiveContainer>
                        </div>
                      </div>

                      {sess.bpmReadings.length > 1 && (
                        <div>
                          <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                            Firmware Heart Rate Trend (BPM)
                          </p>
                          <div className="h-40 w-full">
                            <ResponsiveContainer width="100%" height="100%">
                              <LineChart
                                data={sess.bpmReadings.map((b) => ({
                                  time: new Date(b.recordedAt).toLocaleTimeString(),
                                  bpm: b.bpm,
                                }))}
                              >
                                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                                <XAxis dataKey="time" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                                <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" domain={['auto', 'auto']} />
                                <Tooltip
                                  contentStyle={{
                                    backgroundColor: '#0f172a',
                                    border: '1px solid #1e293b',
                                    borderRadius: '8px',
                                    color: '#f8fafc',
                                    fontSize: '12px',
                                  }}
                                />
                                <Line
                                  type="monotone"
                                  dataKey="bpm"
                                  stroke="#10b981"
                                  strokeWidth={2}
                                  dot={false}
                                />
                              </LineChart>
                            </ResponsiveContainer>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* E. Collapsible ESP32 Arduino IDE Firmware & Wiring Reference */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
        <button
          type="button"
          onClick={() => setShowFirmware((v) => !v)}
          className="flex w-full items-center justify-between text-left"
        >
          <div className="flex items-center gap-2.5">
            <Code2 className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
            <div>
              <p className="font-display text-sm font-bold text-slate-900 dark:text-white">
                Arduino IDE ESP32 + AD8232 Firmware &amp; Pin Wiring
              </p>
              <p className="text-xs text-slate-500">
                115200 baud JSON Lines sketch (compatible with plain numeric ADC &amp; CSV lines too)
              </p>
            </div>
          </div>
          {showFirmware ? <ChevronUp className="h-4 w-4 text-slate-500" /> : <ChevronDown className="h-4 w-4 text-slate-500" />}
        </button>

        {showFirmware && (
          <div className="mt-4 space-y-4 border-t border-slate-200 dark:border-slate-800 pt-4">
            <div className="grid gap-3 sm:grid-cols-5 text-xs">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <p className="text-[11px] text-slate-500">AD8232 OUTPUT</p>
                <p className="font-mono font-bold text-slate-900 dark:text-white">GPIO 34 (ADC1)</p>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <p className="text-[11px] text-slate-500">AD8232 LO+</p>
                <p className="font-mono font-bold text-slate-900 dark:text-white">GPIO 32</p>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <p className="text-[11px] text-slate-500">AD8232 LO-</p>
                <p className="font-mono font-bold text-slate-900 dark:text-white">GPIO 33</p>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <p className="text-[11px] text-slate-500">AD8232 3.3V</p>
                <p className="font-mono font-bold text-slate-900 dark:text-white">ESP32 3V3</p>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <p className="text-[11px] text-slate-500">AD8232 GND</p>
                <p className="font-mono font-bold text-slate-900 dark:text-white">ESP32 GND</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyFirmware()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100"
              >
                {copiedFirmware ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedFirmware ? 'Copied Sketch' : 'Copy Sketch'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadFirmware}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-950"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download lifetwin_esp32_ad8232.ino</span>
              </button>
            </div>

            <pre className="max-h-72 overflow-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-950 p-4 font-mono text-[11px] leading-relaxed text-cyan-200">
              <code>{ESP32_AD8232_FIRMWARE_INO}</code>
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
