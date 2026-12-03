const frameSamples = 512;

/** Shared with wake endpointing; this detects speech, not a speaker's identity. */
// Presence checking permits brief acknowledgements; wake endpointing keeps its
// existing 300 ms rule. Neither policy depends on locale or recognized text.
export function speechActivityConfig(model: string, purpose: 'endpoint' | 'presence' = 'endpoint') {
  return {
    sileroVad: { model, threshold: 0.5, minSilenceDuration: 1.2,
      minSpeechDuration: purpose === 'presence' ? 0.064 : 0.3, maxSpeechDuration: 30, windowSize: frameSamples },
    sampleRate: 16000, numThreads: 1, provider: 'cpu', debug: 0, bufferSizeInSeconds: 32,
  };
}

export interface ClipSpeechDetector {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  reset(): void;
  flush(): void;
}

const frameBytes = frameSamples * 2;
const onsetFrames = 10; // 320 ms at 16 kHz.

function detectFrames(pcm: DataView, scale: number, detector: ClipSpeechDetector): boolean {
  const frame = new Float32Array(frameSamples);
  for (let offset = 0; offset < pcm.byteLength; offset += frameBytes) {
    frame.fill(0);
    for (let i = 0; i < frameSamples && offset + i * 2 < pcm.byteLength; i++) {
      frame[i] = pcm.getInt16(offset + i * 2, true) * scale;
    }
    detector.acceptWaveform(frame);
    if (detector.isDetected() || !detector.isEmpty()) return true;
  }
  detector.flush();
  return !detector.isEmpty();
}

interface VoicedFrame {
  period: number;
  halfPeriodCorrelation: number;
}

// Estimate a voiced fundamental from the first strong autocorrelation peak.
// At 16 kHz, periods of 32–200 samples cover fundamentals from 500 to 80 Hz.
function voicedFrame(frame: Float32Array): VoicedFrame | undefined {
  let mean = 0;
  for (const sample of frame) mean += sample;
  mean /= frame.length;
  for (let i = 0; i < frame.length; i++) frame[i] -= mean;
  const minPeriod = 32, maxPeriod = 200;
  const correlation = new Float64Array(maxPeriod + 2);
  let strongest = 0;
  for (let lag = minPeriod / 2; lag <= maxPeriod + 1; lag++) {
    let product = 0, leftEnergy = 0, rightEnergy = 0;
    for (let i = lag; i < frame.length; i++) {
      const left = frame[i], right = frame[i - lag];
      product += left * right;
      leftEnergy += left * left;
      rightEnergy += right * right;
    }
    if (leftEnergy && rightEnergy) correlation[lag] = product / Math.sqrt(leftEnergy * rightEnergy);
    if (lag >= minPeriod && lag <= maxPeriod) strongest = Math.max(strongest, correlation[lag]);
  }
  const threshold = Math.max(0.65, 0.9 * strongest);
  for (let lag = minPeriod; lag <= maxPeriod; lag++) {
    if (correlation[lag] >= threshold && correlation[lag] > correlation[lag - 1] &&
        correlation[lag] >= correlation[lag + 1]) {
      return { period: lag, halfPeriodCorrelation: correlation[Math.round(lag / 2)] };
    }
  }
}

function pitchRatio(a: number, b: number): number {
  return Math.max(a, b) / Math.min(a, b);
}

function hasVoicedOnset(pcm: DataView): boolean {
  const frame = new Float32Array(frameSamples);
  const maxFramePitchRatio = 2 ** (2 / 12); // A whole tone.
  const minContourPitchRatio = 2 ** (0.5 / 12); // Half a semitone.
  let older: VoicedFrame | undefined, previous: VoicedFrame | undefined;
  for (let offset = 0; offset + frameBytes <= pcm.byteLength; offset += frameBytes) {
    for (let i = 0; i < frame.length; i++) frame[i] = pcm.getInt16(offset + i * 2, true);
    const current = voicedFrame(frame);
    if (offset === frameBytes && !previous && !current) return false;
    // Look for pitch and timbre moving together through three voiced frames.
    // A swept tone changes pitch but keeps its half-period waveform symmetry.
    if (older && previous && current &&
        pitchRatio(older.period, previous.period) <= maxFramePitchRatio &&
        pitchRatio(previous.period, current.period) <= maxFramePitchRatio &&
        Math.abs(older.period - current.period) > 1 &&
        pitchRatio(older.period, current.period) >= minContourPitchRatio &&
        Math.abs(older.halfPeriodCorrelation - current.halfPeriodCorrelation) >= 0.1) return true;
    older = previous;
    previous = current;
  }
  return false;
}

/** Scan the complete recording without trimming quiet speech or pauses. */
export function recordingHasSpeech(wav: Uint8Array, detector: ClipSpeechDetector): boolean {
  const pcm = new DataView(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
  let peak = 0;
  for (let offset = 0; offset < pcm.byteLength; offset += 2) peak = Math.max(peak, Math.abs(pcm.getInt16(offset, true)));
  // Bound amplification so near-zero quantization noise is not raised to full scale.
  const scale = peak > 0 ? Math.min(0.9 / peak, 128 / 32768) : 1 / 32768;
  detector.reset();
  try {
    if (detectFrames(pcm, scale, detector)) return true;
    if (!peak || pcm.byteLength < 3 * frameBytes) return false;
    // A voiced reply can start before the recurrent model has heard any room
    // tone. Recheck only the boundary, and require independent voiced evidence
    // before accepting the result of adding quiet context.
    const onset = new DataView(pcm.buffer, pcm.byteOffset, Math.min(pcm.byteLength, onsetFrames * frameBytes));
    detector.reset();
    detector.acceptWaveform(new Float32Array(2 * frameSamples));
    return detectFrames(onset, scale, detector) && hasVoicedOnset(onset);
  } finally { detector.reset(); }
}
