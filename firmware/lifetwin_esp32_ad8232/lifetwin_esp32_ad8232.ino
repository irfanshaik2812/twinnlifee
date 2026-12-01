// =============================================================================
// LifeTwin AI — ESP32 + AD8232 USB Serial ECG Firmware
// Board: ESP32 DevKit V1 (Arduino IDE)
// Sensor: AD8232 Single-Lead ECG + Electrodes
// Protocol: JSON Lines over USB Serial @ 115200 baud
// =============================================================================

const int AD8232_OUTPUT_PIN   = 34; // ADC1_CH6 (input-only analog pin)
const int AD8232_LO_PLUS_PIN  = 32; // Leads-off detection LO+
const int AD8232_LO_MINUS_PIN = 33; // Leads-off detection LO-

const unsigned long SAMPLE_INTERVAL_US = 4000; // 250 Hz hardware sampling
const int PRINT_DIVIDER = 2;                   // Emit 125 Hz smooth stream over USB Serial
const unsigned long REFRACTORY_MS = 280;       // Max ~214 BPM refractory window
const unsigned long BEAT_TIMEOUT_MS = 2500;    // Clear stale BPM after 2.5s without R-peak

unsigned long lastSampleMicros = 0;
unsigned long lastPeakMillis = 0;
int sampleDividerCount = 0;

// Adaptive envelope tracking for firmware R-peak detection
float baseline = 2048.0f;
float peakEnvelope = 250.0f;
bool aboveThreshold = false;
int currentBpm = 0;
int lastRrMs = 0;

void setup() {
  Serial.begin(115200);
  pinMode(AD8232_LO_PLUS_PIN, INPUT);
  pinMode(AD8232_LO_MINUS_PIN, INPUT);
  analogReadResolution(12); // 0..4095 genuine ESP32 12-bit ADC
  lastSampleMicros = micros();
}

void loop() {
  unsigned long nowUs = micros();
  if ((unsigned long)(nowUs - lastSampleMicros) < SAMPLE_INTERVAL_US) {
    return;
  }
  lastSampleMicros += SAMPLE_INTERVAL_US;

  unsigned long nowMs = millis();
  bool leadOff = (digitalRead(AD8232_LO_PLUS_PIN) == HIGH) ||
                 (digitalRead(AD8232_LO_MINUS_PIN) == HIGH);

  int rawAdc = leadOff ? 0 : analogRead(AD8232_OUTPUT_PIN);

  if (leadOff) {
    currentBpm = 0;
    lastRrMs = 0;
    aboveThreshold = false;
    peakEnvelope = 250.0f;
  } else {
    // High-pass / baseline drift estimation
    baseline = 0.992f * baseline + 0.008f * (float)rawAdc;
    float signal = (float)rawAdc - baseline;

    // Track positive QRS amplitude envelope safely
    if (signal > peakEnvelope) {
      peakEnvelope = 0.6f * peakEnvelope + 0.4f * signal;
    } else {
      peakEnvelope = 0.996f * peakEnvelope + 0.004f * 150.0f;
    }

    float triggerThreshold = max(120.0f, peakEnvelope * 0.55f);

    if (signal > triggerThreshold && !aboveThreshold) {
      aboveThreshold = true;
      unsigned long deltaMs = nowMs - lastPeakMillis;
      if (lastPeakMillis > 0 && deltaMs >= REFRACTORY_MS && deltaMs <= 2000) {
        int instantBpm = (int)(60000UL / deltaMs);
        if (instantBpm >= 30 && instantBpm <= 220) {
          lastRrMs = (int)deltaMs;
          currentBpm = (currentBpm == 0)
            ? instantBpm
            : (int)(0.7f * currentBpm + 0.3f * instantBpm);
        }
      }
      lastPeakMillis = nowMs;
    } else if (signal < triggerThreshold * 0.4f) {
      aboveThreshold = false;
    }

    if (lastPeakMillis > 0 && (nowMs - lastPeakMillis) > BEAT_TIMEOUT_MS) {
      currentBpm = 0;
      lastRrMs = 0;
    }
  }

  sampleDividerCount++;
  if (sampleDividerCount >= PRINT_DIVIDER) {
    sampleDividerCount = 0;
    // Emit strictly valid JSON Lines — no debug text mixed in
    Serial.print("{\"type\":\"ecg\",\"ecg_value\":");
    Serial.print(rawAdc);
    Serial.print(",\"bpm\":");
    Serial.print(currentBpm);
    Serial.print(",\"rr_ms\":");
    Serial.print(lastRrMs);
    Serial.print(",\"lead_off\":");
    Serial.print(leadOff ? "true" : "false");
    Serial.print(",\"timestamp_ms\":");
    Serial.print(nowMs);
    Serial.println("}");
  }
}
