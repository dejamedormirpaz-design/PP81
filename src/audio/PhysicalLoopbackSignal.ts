/**
 * Standalone signal generation, pre-flight noise analysis, normalized cross-correlation
 * impulse detection (with parabolic sub-sample refinement), and multi-trial statistics
 * for physical loopback Round-Trip Latency (RTL) diagnostics.
 *
 * Strictly independent from C.A.S.E.'s DSP, TapeCoreKernel, PDC, and recording compensation.
 */

export type PhysicalLoopbackTrialInvalidReason =
  | 'clipped'
  | 'no-signal'
  | 'excessive-noise'
  | 'low-correlation'
  | 'ambiguous-peak'
  | 'out-of-range'
  | 'insufficient-capture';

export interface NoiseFloorAnalysis {
  rms: number;
  peak: number;
  dcOffset: number;
  excessiveNoise: boolean;
  clipped: boolean;
}

export interface PhysicalLoopbackTrialInput {
  trialIndex: number;
  probe: Float32Array;
  captured: Float32Array;
  sampleRate: number;
  /** Baseline noise metrics measured silently prior to probe emission. */
  noiseFloor?: NoiseFloorAnalysis;
  /** Sample index inside `captured` where emission started (0 when emitted/captured in lockstep). */
  emitOffsetSamples?: number;
  /** Algorithmic delay introduced by generator/detector itself (0 for lockstep AudioWorklet). */
  generatorDetectorOffsetSamples?: number;
  /** Minimum plausible RTL in milliseconds (default 0). */
  minExpectedLatencyMs?: number;
  /** Maximum plausible RTL in milliseconds (default 350). */
  maxExpectedLatencyMs?: number;
  /** Peak absolute sample amplitude considered clipping/saturation (default 0.985). */
  clipThreshold?: number;
}

export interface PhysicalLoopbackTrialResult {
  trialIndex: number;
  valid: boolean;
  invalidReason: PhysicalLoopbackTrialInvalidReason | null;
  invalidDetail: string | null;
  roundTripSamples: number;
  roundTripMs: number;
  integerLagSamples: number;
  fractionalLagSamples: number;
  correlation: number;
  secondaryPeakCorrelation: number;
  peakToSecondaryMargin: number;
  capturePeak: number;
  captureRms: number;
  clipped: boolean;
  snrDb: number | null;
}

export type PhysicalLoopbackRunInvalidReason =
  | 'excessive-noise'
  | 'insufficient-valid-trials'
  | 'no-signal'
  | 'clipped'
  | 'excessive-variability';

export interface PhysicalLoopbackMeasurementSummary {
  valid: boolean;
  invalidReason: PhysicalLoopbackRunInvalidReason | null;
  invalidDetail: string | null;
  sampleRate: number;
  requestedTrials: number;
  completedTrials: number;
  validTrials: number;
  averageRoundTripMs: number | null;
  averageRoundTripSamples: number | null;
  minRoundTripMs: number | null;
  maxRoundTripMs: number | null;
  variabilitySpreadMs: number | null;
  variabilityStdDevMs: number | null;
  /** Explicit optional symmetric estimate (RTL / 2); NEVER presented as separately measured one-way latency. */
  symmetricOneWayEstimateMs: number | null;
  generatorDetectorOffsetSamples: number;
  generatorDetectorOffsetMs: number;
  noiseFloorRms: number;
  noiseFloorPeak: number;
  trials: PhysicalLoopbackTrialResult[];
}

/**
 * Generates a deterministic, zero-DC, bandwidth-limited transient + linear chirp impulse
 * optimized for analog TRS/TS loopback detection (e.g. PreSonus AudioBox GO Main Out 1/L -> 1 Mic/Line).
 */
export function buildPhysicalLoopbackProbe(
  sampleRate: number,
  durationMs = 45
): Float32Array {
  const safeRate = Math.max(8000, Math.round(sampleRate));
  const len = Math.max(256, Math.round((durationMs / 1000) * safeRate));
  const out = new Float32Array(len);

  const onsetMargin = Math.min(24, Math.floor(len * 0.04));
  const activeLen = Math.max(128, len - onsetMargin * 2);
  const f0 = 550;
  const f1 = Math.min(8400, safeRate * 0.36);

  for (let i = 0; i < activeLen; i++) {
    const t = i / safeRate;
    const dur = activeLen / safeRate;
    // Asymmetric fast-attack Hann taper preserves crisp onset while preventing DAC clicks
    const phasePos = i / Math.max(1, activeLen - 1);
    const attack = Math.min(1, i / Math.max(1, Math.round(safeRate * 0.0015)));
    const release = phasePos > 0.85 ? 0.5 * (1 + Math.cos(Math.PI * ((phasePos - 0.85) / 0.15))) : 1;
    const win = attack * release;
    const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) / (2 * dur)) * t * t);
    out[onsetMargin + i] = 0.65 * win * Math.sin(phase);
  }

  // Sharp band-limited onset marker (symmetric bipolar doublet -> zero DC)
  if (onsetMargin >= 2 && onsetMargin + 2 < len) {
    out[onsetMargin] += 0.3;
    out[onsetMargin + 1] -= 0.15;
  }

  // Remove exact residual DC mean and normalize peak to 0.95
  let mean = 0;
  for (let i = 0; i < len; i++) mean += out[i];
  mean /= len;
  let peak = 0;
  for (let i = 0; i < len; i++) {
    out[i] -= mean;
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-6) {
    const scale = 0.95 / peak;
    for (let i = 0; i < len; i++) {
      out[i] *= scale;
    }
  }
  return out;
}

export function analyzeCaptureNoiseFloor(
  silentSamples: Float32Array,
  options?: { maxAllowedRms?: number; maxAllowedPeak?: number; clipThreshold?: number }
): NoiseFloorAnalysis {
  const n = silentSamples.length;
  if (n === 0) {
    return { rms: 0, peak: 0, dcOffset: 0, excessiveNoise: false, clipped: false };
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += silentSamples[i];
  }
  const dcOffset = sum / n;
  let sq = 0;
  let peak = 0;
  const clipThresh = options?.clipThreshold ?? 0.985;
  let clipCount = 0;
  for (let i = 0; i < n; i++) {
    const rawAbs = Math.abs(silentSamples[i]);
    if (rawAbs >= clipThresh) clipCount += 1;
    const ac = silentSamples[i] - dcOffset;
    const acAbs = Math.abs(ac);
    if (acAbs > peak) peak = acAbs;
    sq += ac * ac;
  }
  const rms = Math.sqrt(sq / n);
  const maxRms = options?.maxAllowedRms ?? 0.08;
  const maxPeak = options?.maxAllowedPeak ?? 0.45;
  const clipped = clipCount >= 2;
  const excessiveNoise = clipped || rms > maxRms || peak > maxPeak;
  return { rms, peak, dcOffset, excessiveNoise, clipped };
}

export function analyzePhysicalLoopbackTrial(
  input: PhysicalLoopbackTrialInput
): PhysicalLoopbackTrialResult {
  const { probe, captured, trialIndex } = input;
  const sampleRate = Math.max(8000, input.sampleRate);
  const emitOffset = Math.max(0, Math.round(input.emitOffsetSamples ?? 0));
  const genDetOffset = Math.max(0, Math.round(input.generatorDetectorOffsetSamples ?? 0));
  const minMs = Math.max(0, input.minExpectedLatencyMs ?? 0);
  const maxMs = Math.max(minMs + 10, input.maxExpectedLatencyMs ?? 350);
  const clipThreshold = input.clipThreshold ?? 0.985;

  const fail = (
    reason: PhysicalLoopbackTrialInvalidReason,
    detail: string,
    partial?: Partial<PhysicalLoopbackTrialResult>
  ): PhysicalLoopbackTrialResult => ({
    trialIndex,
    valid: false,
    invalidReason: reason,
    invalidDetail: detail,
    roundTripSamples: 0,
    roundTripMs: 0,
    integerLagSamples: 0,
    fractionalLagSamples: 0,
    correlation: partial?.correlation ?? 0,
    secondaryPeakCorrelation: partial?.secondaryPeakCorrelation ?? 0,
    peakToSecondaryMargin: partial?.peakToSecondaryMargin ?? 0,
    capturePeak: partial?.capturePeak ?? 0,
    captureRms: partial?.captureRms ?? 0,
    clipped: partial?.clipped ?? false,
    snrDb: partial?.snrDb ?? null,
  });

  if (probe.length === 0 || captured.length < probe.length + emitOffset + 16) {
    return fail(
      'insufficient-capture',
      'No se capturaron suficientes muestras para completar la ventana de medición.'
    );
  }

  // Analyze captured waveform peak, RMS (around DC mean), and clipping
  let mean = 0;
  for (let i = 0; i < captured.length; i++) {
    const v = captured[i];
    if (!Number.isFinite(v)) {
      return fail('insufficient-capture', 'Muestras no finitas detectadas en la captura.');
    }
    mean += v;
  }
  mean /= captured.length;

  let capturePeak = 0;
  let sq = 0;
  let clippedSamples = 0;
  for (let i = 0; i < captured.length; i++) {
    const rawAbs = Math.abs(captured[i]);
    if (rawAbs >= clipThreshold) clippedSamples += 1;
    const acAbs = Math.abs(captured[i] - mean);
    if (acAbs > capturePeak) capturePeak = acAbs;
    sq += acAbs * acAbs;
  }
  const captureRms = Math.sqrt(sq / captured.length);
  const clipped = clippedSamples >= 3;

  if (clipped) {
    return fail(
      'clipped',
      `Saturación detectada (${clippedSamples} muestras >= ${clipThreshold.toFixed(2)}). Bajá la ganancia de entrada o el nivel Main Out.`,
      { capturePeak, captureRms, clipped: true }
    );
  }

  const noiseFloor = input.noiseFloor;
  const snrDb =
    noiseFloor && noiseFloor.rms > 1e-7 && captureRms > 1e-7
      ? 20 * Math.log10(captureRms / noiseFloor.rms)
      : null;

  if (capturePeak < 0.008) {
    return fail(
      'no-signal',
      'Ausencia de señal de retorno en la entrada (pico < 0.008). Verificá cable, entrada Mic/Line 1 y volumen Main Out.',
      { capturePeak, captureRms, snrDb }
    );
  }

  if (noiseFloor?.excessiveNoise) {
    return fail(
      'excessive-noise',
      `Ruido de fondo o realimentación excesiva antes de emitir (RMS ${noiseFloor.rms.toFixed(3)}). Revisá perilla Mix en Playback y MON OFF.`,
      { capturePeak, captureRms, snrDb }
    );
  }

  if (noiseFloor && noiseFloor.peak > 0.002 && capturePeak < noiseFloor.peak * 1.8) {
    return fail(
      'excessive-noise',
      'La señal de prueba no supera suficientemente el ruido ambiente/eléctrico detectado.',
      { capturePeak, captureRms, snrDb }
    );
  }

  // Zero-mean reference probe energy
  const refLen = probe.length;
  let refMean = 0;
  for (let i = 0; i < refLen; i++) refMean += probe[i];
  refMean /= refLen;
  let refEnergy = 0;
  const zeroMeanProbe = new Float32Array(refLen);
  for (let i = 0; i < refLen; i++) {
    const v = probe[i] - refMean;
    zeroMeanProbe[i] = v;
    refEnergy += v * v;
  }
  if (refEnergy <= 1e-12) {
    return fail('insufficient-capture', 'Señal de referencia sin energía útil.');
  }

  const minLag = emitOffset + genDetOffset + Math.floor((minMs / 1000) * sampleRate);
  const maxLag = Math.min(
    captured.length - refLen,
    emitOffset + genDetOffset + Math.ceil((maxMs / 1000) * sampleRate)
  );
  if (maxLag <= minLag) {
    return fail('insufficient-capture', 'Ventana de búsqueda insuficiente para el rango de latencia esperado.');
  }

  const corrLen = maxLag - minLag + 1;
  const correlations = new Float32Array(corrLen);

  // Sliding window sum and energy for exact DC-invariant normalized cross-correlation
  let winSum = 0;
  let winSq = 0;
  for (let j = 0; j < refLen; j++) {
    const c = captured[minLag + j];
    winSum += c;
    winSq += c * c;
  }

  let bestIdx = 0;
  let bestCorr = -1;

  for (let idx = 0; idx < corrLen; idx++) {
    const lag = minLag + idx;
    let dot = 0;
    for (let j = 0; j < refLen; j++) {
      dot += zeroMeanProbe[j] * captured[lag + j];
    }
    const winMean = winSum / refLen;
    const winCenteredEnergy = Math.max(1e-12, winSq - refLen * winMean * winMean);
    const normCorr = dot / Math.sqrt(refEnergy * winCenteredEnergy);
    correlations[idx] = normCorr;
    if (normCorr > bestCorr) {
      bestCorr = normCorr;
      bestIdx = idx;
    }

    if (idx + 1 < corrLen) {
      const leaving = captured[lag];
      const entering = captured[lag + refLen];
      winSum += entering - leaving;
      winSq += entering * entering - leaving * leaving;
    }
  }

  // Secondary peak outside main correlation lobe (+/- 24 samples ~0.5 ms)
  const exclusionRadius = Math.max(12, Math.round(sampleRate * 0.0005));
  let secondaryPeak = -1;
  for (let idx = 0; idx < corrLen; idx++) {
    if (Math.abs(idx - bestIdx) <= exclusionRadius) continue;
    if (correlations[idx] > secondaryPeak) {
      secondaryPeak = correlations[idx];
    }
  }
  const margin = bestCorr - Math.max(0, secondaryPeak);

  if (bestCorr < 0.55) {
    return fail(
      'low-correlation',
      `Correlación insuficiente con el impulso emitido (${bestCorr.toFixed(2)} < 0.55). Señal débil, distorsionada o cable desconectado.`,
      {
        capturePeak,
        captureRms,
        correlation: bestCorr,
        secondaryPeakCorrelation: Math.max(0, secondaryPeak),
        peakToSecondaryMargin: margin,
        snrDb,
      }
    );
  }

  if (secondaryPeak > 0.72 && margin < 0.12) {
    return fail(
      'ambiguous-peak',
      `Pico de correlación ambiguo (principal ${bestCorr.toFixed(2)} vs secundario ${secondaryPeak.toFixed(2)}): posible tono periódico o realimentación.`,
      {
        capturePeak,
        captureRms,
        correlation: bestCorr,
        secondaryPeakCorrelation: secondaryPeak,
        peakToSecondaryMargin: margin,
        snrDb,
      }
    );
  }

  // Sub-sample parabolic refinement around bestIdx
  let fracShift = 0;
  if (bestIdx > 0 && bestIdx + 1 < corrLen) {
    const yL = correlations[bestIdx - 1];
    const y0 = correlations[bestIdx];
    const yR = correlations[bestIdx + 1];
    const denom = 2 * (yL - 2 * y0 + yR);
    if (Math.abs(denom) > 1e-9) {
      const delta = (yL - yR) / denom;
      if (Number.isFinite(delta) && Math.abs(delta) <= 0.5) {
        fracShift = delta;
      }
    }
  }

  const integerLagSamples = minLag + bestIdx;
  const fractionalLagSamples = integerLagSamples + fracShift;
  const roundTripSamples = fractionalLagSamples - emitOffset - genDetOffset;
  const roundTripMs = (roundTripSamples / sampleRate) * 1000;

  if (!Number.isFinite(roundTripMs) || roundTripMs < 0 || roundTripMs > maxMs) {
    return fail(
      'out-of-range',
      `Latencia detectada (${roundTripMs.toFixed(2)} ms) fuera de rango válido [0..${maxMs}] ms.`,
      {
        capturePeak,
        captureRms,
        correlation: bestCorr,
        secondaryPeakCorrelation: Math.max(0, secondaryPeak),
        peakToSecondaryMargin: margin,
        snrDb,
      }
    );
  }

  return {
    trialIndex,
    valid: true,
    invalidReason: null,
    invalidDetail: null,
    roundTripSamples,
    roundTripMs,
    integerLagSamples,
    fractionalLagSamples,
    correlation: bestCorr,
    secondaryPeakCorrelation: Math.max(0, secondaryPeak),
    peakToSecondaryMargin: margin,
    capturePeak,
    captureRms,
    clipped: false,
    snrDb,
  };
}

export function summarizePhysicalLoopbackRun(args: {
  sampleRate: number;
  requestedTrials: number;
  trials: PhysicalLoopbackTrialResult[];
  noiseFloor: NoiseFloorAnalysis;
  generatorDetectorOffsetSamples: number;
  minValidTrials?: number;
  maxAllowedSpreadMs?: number;
}): PhysicalLoopbackMeasurementSummary {
  const sampleRate = Math.max(8000, args.sampleRate);
  const minValidTrials = Math.max(1, args.minValidTrials ?? Math.min(3, args.requestedTrials));
  const maxAllowedSpreadMs = args.maxAllowedSpreadMs ?? 15;
  const genDetMs = (args.generatorDetectorOffsetSamples / sampleRate) * 1000;

  const validList = args.trials.filter((t) => t.valid);

  if (args.noiseFloor.excessiveNoise) {
    return {
      valid: false,
      invalidReason: 'excessive-noise',
      invalidDetail: args.noiseFloor.clipped
        ? 'Saturación detectada en el piso de ruido previo a emitir impulsos.'
        : `Ruido previo excesivo en la entrada (RMS ${args.noiseFloor.rms.toFixed(3)}). Revisá ganancia, cable y perilla Mix en Playback.`,
      sampleRate,
      requestedTrials: args.requestedTrials,
      completedTrials: args.trials.length,
      validTrials: validList.length,
      averageRoundTripMs: null,
      averageRoundTripSamples: null,
      minRoundTripMs: null,
      maxRoundTripMs: null,
      variabilitySpreadMs: null,
      variabilityStdDevMs: null,
      symmetricOneWayEstimateMs: null,
      generatorDetectorOffsetSamples: args.generatorDetectorOffsetSamples,
      generatorDetectorOffsetMs: genDetMs,
      noiseFloorRms: args.noiseFloor.rms,
      noiseFloorPeak: args.noiseFloor.peak,
      trials: args.trials,
    };
  }

  if (validList.length < minValidTrials) {
    const anyClipped = args.trials.some((t) => t.invalidReason === 'clipped');
    const anyNoSignal = args.trials.every(
      (t) => t.invalidReason === 'no-signal' || t.invalidReason === 'low-correlation'
    );
    const reason: PhysicalLoopbackRunInvalidReason = anyClipped
      ? 'clipped'
      : anyNoSignal
        ? 'no-signal'
        : 'insufficient-valid-trials';
    const detail =
      args.trials.find((t) => !t.valid && t.invalidDetail)?.invalidDetail ??
      `Solo ${validList.length} de ${args.requestedTrials} mediciones fueron válidas (mínimo requerido: ${minValidTrials}).`;
    return {
      valid: false,
      invalidReason: reason,
      invalidDetail: detail,
      sampleRate,
      requestedTrials: args.requestedTrials,
      completedTrials: args.trials.length,
      validTrials: validList.length,
      averageRoundTripMs: null,
      averageRoundTripSamples: null,
      minRoundTripMs: null,
      maxRoundTripMs: null,
      variabilitySpreadMs: null,
      variabilityStdDevMs: null,
      symmetricOneWayEstimateMs: null,
      generatorDetectorOffsetSamples: args.generatorDetectorOffsetSamples,
      generatorDetectorOffsetMs: genDetMs,
      noiseFloorRms: args.noiseFloor.rms,
      noiseFloorPeak: args.noiseFloor.peak,
      trials: args.trials,
    };
  }

  let sumMs = 0;
  let sumSamples = 0;
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const t of validList) {
    sumMs += t.roundTripMs;
    sumSamples += t.roundTripSamples;
    if (t.roundTripMs < minMs) minMs = t.roundTripMs;
    if (t.roundTripMs > maxMs) maxMs = t.roundTripMs;
  }
  const avgMs = sumMs / validList.length;
  const avgSamples = sumSamples / validList.length;
  const spreadMs = Math.max(0, maxMs - minMs);

  let varSq = 0;
  for (const t of validList) {
    const d = t.roundTripMs - avgMs;
    varSq += d * d;
  }
  const stdDevMs = Math.sqrt(varSq / validList.length);

  const tooVariable = spreadMs > maxAllowedSpreadMs;

  return {
    valid: !tooVariable,
    invalidReason: tooVariable ? 'excessive-variability' : null,
    invalidDetail: tooVariable
      ? `Variabilidad excesiva entre mediciones (${spreadMs.toFixed(2)} ms > ${maxAllowedSpreadMs} ms). Cerrá apps pesadas o verificá estabilidad de conexión.`
      : null,
    sampleRate,
    requestedTrials: args.requestedTrials,
    completedTrials: args.trials.length,
    validTrials: validList.length,
    averageRoundTripMs: avgMs,
    averageRoundTripSamples: avgSamples,
    minRoundTripMs: minMs,
    maxRoundTripMs: maxMs,
    variabilitySpreadMs: spreadMs,
    variabilityStdDevMs: stdDevMs,
    symmetricOneWayEstimateMs: avgMs * 0.5,
    generatorDetectorOffsetSamples: args.generatorDetectorOffsetSamples,
    generatorDetectorOffsetMs: genDetMs,
    noiseFloorRms: args.noiseFloor.rms,
    noiseFloorPeak: args.noiseFloor.peak,
    trials: args.trials,
  };
}
