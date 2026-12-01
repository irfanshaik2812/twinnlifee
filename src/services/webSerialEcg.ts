import { SerialLineAssembler, parseEcgSerialLine } from '../utils/ecgSerialParser';
import type { EcgSample } from '../types/health';

export interface WebSerialPortInfoSummary {
  label: string;
  usbVendorId?: number;
  usbProductId?: number;
}

export interface SerialPortHandle {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open: (options: { baudRate: number }) => Promise<void>;
  close: () => Promise<void>;
  getInfo?: () => { usbVendorId?: number; usbProductId?: number };
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

interface NavigatorSerialApi {
  requestPort: (options?: { filters?: Array<{ usbVendorId?: number; usbProductId?: number }> }) => Promise<SerialPortHandle>;
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface WebSerialCompatibility {
  supported: boolean;
  secureContext: boolean;
  reason?: string;
}

export const SUPPORTED_BAUD_RATES = [9600, 57600, 115200, 230400, 460800, 921600] as const;

const KNOWN_USB_UART_VENDORS: Record<number, string> = {
  0x10c4: 'Silicon Labs CP210x (ESP32 USB-UART)',
  0x1a86: 'WCH CH340/CH341 (ESP32 USB-Serial)',
  0x0403: 'FTDI USB-UART Bridge',
  0x303a: 'Espressif Native USB JTAG/Serial',
};

export function checkWebSerialCompatibility(): WebSerialCompatibility {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      supported: false,
      secureContext: false,
      reason: 'Web Serial requires a desktop browser environment.',
    };
  }

  const secureContext = Boolean(window.isSecureContext);
  if (!secureContext) {
    return {
      supported: false,
      secureContext: false,
      reason: 'Web Serial API requires HTTPS (or localhost). Open LifeTwin AI over HTTPS to connect an ESP32 via USB.',
    };
  }

  const serial = (navigator as Navigator & { serial?: NavigatorSerialApi }).serial;
  if (!serial || typeof serial.requestPort !== 'function') {
    return {
      supported: false,
      secureContext: true,
      reason:
        'Your current browser does not support Web Serial USB communication. Use Google Chrome or Microsoft Edge on Windows 11/desktop (mobile browsers do not generally support USB Web Serial).',
    };
  }

  return { supported: true, secureContext: true };
}

export function formatSerialPortLabel(port: SerialPortHandle): WebSerialPortInfoSummary {
  const info = typeof port.getInfo === 'function' ? port.getInfo() : {};
  const vid = info?.usbVendorId;
  const pid = info?.usbProductId;

  if (vid !== undefined) {
    const vendorName = KNOWN_USB_UART_VENDORS[vid] || `USB Vendor 0x${vid.toString(16).toUpperCase().padStart(4, '0')}`;
    const pidHex = pid !== undefined ? ` · PID 0x${pid.toString(16).toUpperCase().padStart(4, '0')}` : '';
    return {
      label: `${vendorName}${pidHex}`,
      usbVendorId: vid,
      usbProductId: pid,
    };
  }

  return {
    label: 'USB Serial COM Port (ESP32)',
  };
}

export async function requestAndOpenEsp32Port(baudRate: number): Promise<{
  port: SerialPortHandle;
  portInfo: WebSerialPortInfoSummary;
}> {
  const compat = checkWebSerialCompatibility();
  if (!compat.supported) {
    throw new Error(compat.reason || 'Web Serial API is unavailable in this browser.');
  }

  const serial = (navigator as Navigator & { serial: NavigatorSerialApi }).serial;

  let port: SerialPortHandle;
  try {
    port = await serial.requestPort();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') {
      throw new Error('No COM port selected. Plug in your ESP32 USB cable and select its COM port from the browser prompt.');
    }
    if (err instanceof DOMException && (err.name === 'SecurityError' || err.name === 'NotAllowedError')) {
      throw new Error('Serial port permission was denied by the browser. Click Connect ESP32 and grant COM port access.');
    }
    throw new Error(err instanceof Error ? err.message : 'Unable to access serial ports.');
  }

  try {
    await port.open({ baudRate });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (/already open|in use|failed to open/i.test(raw)) {
      throw new Error(
        `Could not open COM port at ${baudRate} baud (${raw}). Close Arduino IDE Serial Monitor or any other app using this COM port and try again.`,
      );
    }
    throw new Error(`Failed to open serial port at ${baudRate} baud: ${raw}`);
  }

  return {
    port,
    portInfo: formatSerialPortLabel(port),
  };
}

export interface SerialReadSessionController {
  stop: () => Promise<void>;
}

export function startSerialEcgStream(params: {
  port: SerialPortHandle;
  strictJsonOnly: boolean;
  onSample: (sample: EcgSample) => void;
  onMalformedLine: (rawLine: string, error: string) => void;
  onDisconnected: (reason?: string) => void;
  onError: (message: string) => void;
}): SerialReadSessionController {
  const { port, strictJsonOnly, onSample, onMalformedLine, onDisconnected, onError } = params;

  let active = true;
  let seq = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const assembler = new SerialLineAssembler();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  const handlePhysicalDisconnect = (ev: Event) => {
    const targetPort = (ev as { target?: unknown })?.target;
    if (targetPort && targetPort !== port) return;
    if (!active) return;
    active = false;
    void cleanupPort().finally(() => {
      onDisconnected('ESP32 USB cable was disconnected.');
    });
  };

  const navSerial = (navigator as Navigator & { serial?: NavigatorSerialApi }).serial;
  navSerial?.addEventListener?.('disconnect', handlePhysicalDisconnect);

  async function cleanupPort(): Promise<void> {
    navSerial?.removeEventListener?.('disconnect', handlePhysicalDisconnect);
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error if already closed
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore lock release error
      }
      reader = null;
    }
    try {
      await port.close();
    } catch {
      // ignore if port already closed
    }
  }

  (async () => {
    if (!port.readable) {
      onError('Serial port has no readable stream.');
      await cleanupPort();
      return;
    }

    try {
      reader = port.readable.getReader();
      while (active) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.length === 0) continue;

        const textChunk = decoder.decode(value, { stream: true });
        const lines = assembler.pushChunk(textChunk);

        for (const line of lines) {
          seq += 1;
          const parsed = parseEcgSerialLine(line, seq, { strictJsonOnly });
          if (parsed.ok) {
            onSample(parsed.sample);
          } else {
            onMalformedLine(parsed.rawLine, parsed.error);
          }
        }
      }

      if (active) {
        active = false;
        await cleanupPort();
        onDisconnected('Serial stream closed.');
      }
    } catch (err) {
      if (!active) return;
      active = false;
      const msg = err instanceof Error ? err.message : 'Serial read error occurred.';
      await cleanupPort();
      if (/device has been lost|network|framing|parity|overrun/i.test(msg)) {
        onDisconnected(`USB connection interrupted: ${msg}`);
      } else {
        onError(`Serial read error: ${msg}`);
      }
    }
  })();

  return {
    stop: async () => {
      if (!active) {
        await cleanupPort();
        return;
      }
      active = false;
      await cleanupPort();
    },
  };
}
