import {
  analyzeCaptureNoiseFloor,
  analyzePhysicalLoopbackTrial,
  buildPhysicalLoopbackProbe,
  type NoiseFloorAnalysis,
  type PhysicalLoopbackMeasurementSummary,
  type PhysicalLoopbackTrialResult,
  summarizePhysicalLoopbackRun,
} from './PhysicalLoopbackSignal';
import {
  type LoopbackProbeInboundMessage,
  type LoopbackProbeOutboundMessage,
  LoopbackProbeProcessorCore,
} from './loopbackProbeCore';
import defaultLoopbackWorkletUrl from './loopbackProbeWorklet.ts?worker&url';

export type PhysicalLoopbackStatus =
  | 'SIN CONEXIÓN'
  | 'LISTO PARA MEDIR'
  | 'MIDIENDO'
  | 'MEDICIÓN COMPLETADA'
  | 'MEDICIÓN INVÁLIDA';

export type PhysicalLoopbackExecutionMode =
  | 'audioworklet'
  | 'scriptprocessor-fallback';

export interface PhysicalLoopbackProgress {
  phase: 'initializing' | 'noise-check' | 'measuring' | 'completed' | 'invalid' | 'aborted';
  completedTrials: number;
  totalTrials: number;
  currentTrialIndex: number;
}

export interface BrowserApiLatencyEstimate {
  /** Reported AudioContext.baseLatency in ms (estimated by browser/OS, NOT measured RTL). */
  baseLatencyMs: number | null;
  /** Reported AudioContext.outputLatency in ms or getOutputTimestamp estimate (NOT measured RTL). */
  outputLatencyMs: number | null;
  outputLatencySource: 'outputLatency' | 'getOutputTimestamp-fallback' | 'unavailable';
  /** Reported MediaStreamTrack.getSettings().latency in ms (NOT measured RTL). */
  captureLatencyMs: number | null;
  reportedInputSampleRate: number | null;
  reportedAudioContextSampleRate: number | null;
}

export interface PhysicalLoopbackMeasureOptions {
  inputDeviceId?: string;
  inputDeviceLabel?: string;
  /** 0 = Physical Input 1 (e.g. AudioBox GO 1 Mic/Line), 1 = Physical Input 2. */
  inputChannelIndex?: number;
  outputDeviceId?: string;
  outputDeviceLabel?: string;
  /** 0 = Left (e.g. AudioBox GO Main Out 1/L), 1 = Right. */
  outputChannelIndex?: number;
  sampleRate?: number;
  latencyHint?: AudioContextLatencyCategory;
  trialCount?: number;
  /** Output burst amplitude (0.05..0.75, default 0.35 to protect preamps from clipping). */
  outputGain?: number;
  probeDurationMs?: number;
  captureWindowMs?: number;
  interTrialPauseMs?: number;
  /** Optional explicit worklet module URL (or override for testing). */
  workletModuleUrl?: string;
  /** Optional dependency injection for unit/integration testing without real audio hardware. */
  createAudioContext?: (opts: AudioContextOptions) => AudioContext;
  createWorkletNode?: (ctx: AudioContext, name: string, options?: AudioWorkletNodeOptions) => AudioWorkletNode;
  mediaDevices?: Pick<MediaDevices, 'getUserMedia'>;
  onProgress?: (progress: PhysicalLoopbackProgress) => void;
}

export interface PhysicalLoopbackReport {
  status: PhysicalLoopbackStatus;
  measuredAtIso: string;
  inputDeviceId: string;
  inputDeviceLabel: string;
  inputChannelIndex: number;
  outputDeviceId: string;
  outputDeviceLabel: string;
  outputChannelIndex: number;
  outputSinkApplied: boolean;
  outputSinkWarning: string | null;
  sampleRate: number;
  requestedSampleRate: number;
  latencyHint: AudioContextLatencyCategory;
  executionMode: PhysicalLoopbackExecutionMode;
  apiEstimate: BrowserApiLatencyEstimate;
  measurement: PhysicalLoopbackMeasurementSummary | null;
  error: string | null;
}

interface ProbeBridge {
  mode: PhysicalLoopbackExecutionMode;
  generatorDetectorOffsetSamples: number;
  post: (msg: LoopbackProbeInboundMessage) => void;
  setOnMessage: (handler: (msg: LoopbackProbeOutboundMessage) => void) => void;
  dispose: () => void;
}

const LOOPBACK_WORKLET_PROCESSOR_NAME = 'case-loopback-probe-processor';


function getDefaultAudioContextCtor(): (new (opts?: AudioContextOptions) => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: new (opts?: AudioContextOptions) => AudioContext;
    webkitAudioContext?: new (opts?: AudioContextOptions) => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

async function openDedicatedInputStream(
  mediaDevices: Pick<MediaDevices, 'getUserMedia'>,
  deviceId: string | undefined
): Promise<MediaStream> {
  const cleanId = deviceId && deviceId !== 'default' ? deviceId : undefined;
  const baseAudio: MediaTrackConstraints = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  const candidates: MediaStreamConstraints[] = cleanId
    ? [
        {
          audio: { ...baseAudio, deviceId: { exact: cleanId }, channelCount: { ideal: 2 } },
          video: false,
        },
        {
          audio: { ...baseAudio, deviceId: { exact: cleanId } },
          video: false,
        },
        {
          audio: { ...baseAudio, deviceId: cleanId, channelCount: { ideal: 2 } },
          video: false,
        },
      ]
    : [
        {
          audio: { ...baseAudio, channelCount: { ideal: 2 } },
          video: false,
        },
        {
          audio: { ...baseAudio },
          video: false,
        },
      ];

  let lastError: unknown = null;
  for (const constraints of candidates) {
    try {
      return await mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const errName = (err as { name?: string })?.name;
      if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        throw err;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('No se pudo abrir la entrada de audio seleccionada.');
}

function readBrowserApiEstimates(
  ctx: AudioContext,
  track: MediaStreamTrack | undefined,
  sampleRate: number
): BrowserApiLatencyEstimate {
  const rawBase = (ctx as { baseLatency?: number }).baseLatency;
  const baseLatencyMs =
    typeof rawBase === 'number' && Number.isFinite(rawBase) && rawBase >= 0
      ? rawBase * 1000
      : null;

  const rawOut = (ctx as { outputLatency?: number }).outputLatency;
  let outputLatencyMs: number | null = null;
  let outputLatencySource: BrowserApiLatencyEstimate['outputLatencySource'] = 'unavailable';

  if (typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0) {
    outputLatencyMs = rawOut * 1000;
    outputLatencySource = 'outputLatency';
  } else if (typeof ctx.getOutputTimestamp === 'function') {
    try {
      const ts = ctx.getOutputTimestamp();
      if (
        ts &&
        typeof ts.contextTime === 'number' &&
        typeof ts.performanceTime === 'number' &&
        Number.isFinite(ts.contextTime) &&
        Number.isFinite(ts.performanceTime) &&
        typeof performance !== 'undefined'
      ) {
        const currentAudioTime = ctx.currentTime;
        const deltaSec = currentAudioTime - ts.contextTime;
        if (deltaSec >= 0 && deltaSec < 1) {
          outputLatencyMs = deltaSec * 1000;
          outputLatencySource = 'getOutputTimestamp-fallback';
        }
      }
    } catch {
      // ignore unsupported getOutputTimestamp errors
    }
  }

  let captureLatencyMs: number | null = null;
  let reportedInputSampleRate: number | null = null;
  if (track && typeof track.getSettings === 'function') {
    try {
      const settings = track.getSettings() as MediaTrackSettings & { latency?: number };
      if (
        typeof settings.latency === 'number' &&
        Number.isFinite(settings.latency) &&
        settings.latency >= 0
      ) {
        captureLatencyMs = settings.latency * 1000;
      }
      if (typeof settings.sampleRate === 'number' && Number.isFinite(settings.sampleRate)) {
        reportedInputSampleRate = settings.sampleRate;
      }
    } catch {
      // ignore
    }
  }

  return {
    baseLatencyMs,
    outputLatencyMs,
    outputLatencySource,
    captureLatencyMs,
    reportedInputSampleRate,
    reportedAudioContextSampleRate: sampleRate,
  };
}

/**
 * Standalone, zero-feedback controller for physical loopback Round-Trip Latency (RTL) diagnostics.
 * Holds an isolated temporary AudioContext + MediaStream strictly while measuring,
 * and destroys all resources deterministically upon completion, abort, or dialog unmount.
 */
export class PhysicalLoopbackLatencyTester {
  private active = false;
  private aborted = false;
  private disposed = false;
  private currentCleanup: (() => Promise<void>) | null = null;
  private rejectPendingWaiters: ((reason: Error) => void) | null = null;

  public isActive(): boolean {
    return this.active;
  }

  public abort(): void {
    if (!this.active) return;
    this.aborted = true;
    this.rejectPendingWaiters?.(new Error('Medición cancelada por el usuario.'));
    this.rejectPendingWaiters = null;
    if (this.currentCleanup) {
      void this.currentCleanup();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.abort();
  }

  public async measure(options: PhysicalLoopbackMeasureOptions = {}): Promise<PhysicalLoopbackReport> {
    if (this.disposed) {
      throw new Error('PhysicalLoopbackLatencyTester ya fue liberado.');
    }
    if (this.active) {
      throw new Error('Ya hay una medición física de latencia en curso.');
    }

    this.active = true;
    this.aborted = false;

    const requestedSampleRate = options.sampleRate ?? 48000;
    const latencyHint = options.latencyHint ?? 'interactive';
    const inputDeviceId = options.inputDeviceId ?? 'default';
    const inputDeviceLabel = options.inputDeviceLabel ?? 'Entrada seleccionada';
    const inputChannelIndex = Math.max(0, Math.floor(options.inputChannelIndex ?? 0));
    const outputDeviceId = options.outputDeviceId ?? 'default';
    const outputDeviceLabel = options.outputDeviceLabel ?? 'Salida predeterminada del navegador';
    const outputChannelIndex = Math.max(0, Math.floor(options.outputChannelIndex ?? 0));
    const trialCount = Math.max(3, Math.min(8, Math.round(options.trialCount ?? 5)));
    const outputGain = Math.max(0.05, Math.min(0.75, options.outputGain ?? 0.35));
    const probeDurationMs = Math.max(20, Math.min(80, options.probeDurationMs ?? 45));
    const captureWindowMs = Math.max(220, Math.min(550, options.captureWindowMs ?? 360));
    const interTrialPauseMs = Math.max(25, Math.min(200, options.interTrialPauseMs ?? 55));

    const emitProgress = (progress: PhysicalLoopbackProgress) => {
      options.onProgress?.(progress);
    };

    emitProgress({
      phase: 'initializing',
      completedTrials: 0,
      totalTrials: trialCount,
      currentTrialIndex: 0,
    });

    let ctx: AudioContext | null = null;
    let stream: MediaStream | null = null;
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let bridge: ProbeBridge | null = null;
    let cleanupDone = false;

    const cleanupResources = async () => {
      if (cleanupDone) return;
      cleanupDone = true;
      try {
        bridge?.post({ type: 'abort' });
        bridge?.post({ type: 'dispose' });
      } catch {
        // ignore
      }
      try {
        bridge?.dispose();
      } catch {
        // ignore
      }
      try {
        sourceNode?.disconnect();
      } catch {
        // ignore
      }
      if (stream) {
        try {
          for (const track of stream.getTracks()) {
            track.stop();
          }
        } catch {
          // ignore
        }
      }
      if (ctx && (ctx.state as string) !== 'closed') {
        try {
          await ctx.close();
        } catch {
          // ignore
        }
      }
      bridge = null;
      sourceNode = null;
      stream = null;
      ctx = null;
    };

    this.currentCleanup = cleanupResources;

    let actualSampleRate = requestedSampleRate;
    let outputSinkApplied = false;
    let outputSinkWarning: string | null = null;
    let executionMode: PhysicalLoopbackExecutionMode = 'audioworklet';
    let apiEstimate: BrowserApiLatencyEstimate = {
      baseLatencyMs: null,
      outputLatencyMs: null,
      outputLatencySource: 'unavailable',
      captureLatencyMs: null,
      reportedInputSampleRate: null,
      reportedAudioContextSampleRate: null,
    };

    try {
      const mediaDevices =
        options.mediaDevices ??
        (typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined);
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
        throw new Error('getUserMedia no está disponible en este navegador o contexto.');
      }

      const Ctor = options.createAudioContext
        ? null
        : getDefaultAudioContextCtor();
      if (!options.createAudioContext && !Ctor) {
        throw new Error('AudioContext / Web Audio API no está disponible en este navegador.');
      }

      const ctxOpts: AudioContextOptions = {
        sampleRate: requestedSampleRate,
        latencyHint,
      };
      ctx = options.createAudioContext
        ? options.createAudioContext(ctxOpts)
        : new Ctor!(ctxOpts);
      actualSampleRate = ctx.sampleRate || requestedSampleRate;

      // Apply requested output device (best-effort due to Edge/Chromium Permissions-Policy in iframes)
      const sinkCtx = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (outputDeviceId !== 'default') {
        if (typeof sinkCtx.setSinkId === 'function') {
          try {
            await sinkCtx.setSinkId(outputDeviceId);
            outputSinkApplied = true;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err ?? 'Error desconocido');
            outputSinkWarning =
              `El navegador bloqueó AudioContext.setSinkId() (${detail}). Se usará la salida predeterminada de Windows/Edge; verificá que "${outputDeviceLabel}" sea el dispositivo predeterminado en Windows.`;
          }
        } else {
          outputSinkWarning =
            `AudioContext.setSinkId() no está disponible en este entorno. Se emitirá por la salida predeterminada de Windows; configurá "${outputDeviceLabel}" como salida predeterminada en Windows.`;
        }
      } else {
        outputSinkApplied = true;
      }

      if (this.aborted || this.disposed) {
        throw new Error('Medición cancelada antes de abrir la captura.');
      }

      stream = await openDedicatedInputStream(mediaDevices, inputDeviceId);
      if (this.aborted || this.disposed) {
        throw new Error('Medición cancelada por el usuario.');
      }

      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        await ctx.resume();
      }

      const primaryTrack = stream.getAudioTracks()[0];
      apiEstimate = readBrowserApiEstimates(ctx, primaryTrack, actualSampleRate);

      sourceNode = ctx.createMediaStreamSource(stream);

      // Try loading dedicated AudioWorklet module; fall back transparently to ScriptProcessor(256) if blocked
      let workletReady = false;
      if (
        (typeof options.createWorkletNode === 'function' ||
          typeof AudioWorkletNode !== 'undefined') &&
        ctx.audioWorklet &&
        typeof ctx.audioWorklet.addModule === 'function'
      ) {
        try {
          const moduleUrl = options.workletModuleUrl ?? defaultLoopbackWorkletUrl;
          await ctx.audioWorklet.addModule(moduleUrl);
          const nodeOptions: AudioWorkletNodeOptions = {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'discrete',
          };
          const workletNode = options.createWorkletNode
            ? options.createWorkletNode(ctx, LOOPBACK_WORKLET_PROCESSOR_NAME, nodeOptions)
            : new AudioWorkletNode(ctx, LOOPBACK_WORKLET_PROCESSOR_NAME, nodeOptions);

          sourceNode.connect(workletNode);
          workletNode.connect(ctx.destination);

          bridge = {
            mode: 'audioworklet',
            generatorDetectorOffsetSamples: 0,
            post: (msg) => {
              workletNode.port.postMessage(msg);
            },
            setOnMessage: (handler) => {
              workletNode.port.onmessage = (ev: MessageEvent<LoopbackProbeOutboundMessage>) => {
                if (ev?.data) handler(ev.data);
              };
            },
            dispose: () => {
              try {
                workletNode.port.onmessage = null;
                workletNode.disconnect();
              } catch {
                // ignore
              }
            },
          };
          workletReady = true;
          executionMode = 'audioworklet';
        } catch {
          workletReady = false;
        }
      }

      if (!workletReady) {
        if (typeof ctx.createScriptProcessor !== 'function') {
          throw new Error(
            'No se pudo inicializar el procesador AudioWorklet ni ScriptProcessorNode para la sonda de loopback.'
          );
        }
        const blockSize = 256;
        const scriptNode = ctx.createScriptProcessor(blockSize, 2, 2);
        let onOutbound: ((msg: LoopbackProbeOutboundMessage) => void) | null = null;
        const fallbackCore = new LoopbackProbeProcessorCore(actualSampleRate, (msg) => {
          onOutbound?.(msg);
        });
        const capturedCtx = ctx;
        scriptNode.onaudioprocess = (ev) => {
          const inBuf = ev.inputBuffer;
          const outBuf = ev.outputBuffer;
          const inBus: Float32Array[] = [];
          for (let c = 0; c < inBuf.numberOfChannels; c++) {
            inBus.push(inBuf.getChannelData(c));
          }
          const outBus: Float32Array[] = [];
          for (let c = 0; c < outBuf.numberOfChannels; c++) {
            outBus.push(outBuf.getChannelData(c));
          }
          fallbackCore.process(inBus, outBus, outBuf.length, capturedCtx.currentTime || 0);
        };
        sourceNode.connect(scriptNode);
        scriptNode.connect(ctx.destination);
        executionMode = 'scriptprocessor-fallback';
        bridge = {
          mode: 'scriptprocessor-fallback',
          generatorDetectorOffsetSamples: blockSize,
          post: (msg) => fallbackCore.handleMessage(msg),
          setOnMessage: (handler) => {
            onOutbound = handler;
          },
          dispose: () => {
            try {
              fallbackCore.handleMessage({ type: 'dispose' });
              scriptNode.onaudioprocess = null;
              scriptNode.disconnect();
            } catch {
              // ignore
            }
          },
        };
      }

      const activeBridge = bridge!;

      const awaitMessage = <T extends LoopbackProbeOutboundMessage['type']>(
        expectedType: T,
        timeoutMs: number,
        trigger: () => void
      ): Promise<Extract<LoopbackProbeOutboundMessage, { type: T }>> =>
        new Promise((resolve, reject) => {
          if (this.aborted || this.disposed) {
            reject(new Error('Medición cancelada por el usuario.'));
            return;
          }
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            this.rejectPendingWaiters = null;
            reject(
              new Error(
                'Tiempo de espera agotado capturando audio. Verificá que el navegador no haya suspendido el AudioContext ni silenciado la entrada.'
              )
            );
          }, timeoutMs);

          this.rejectPendingWaiters = (reason: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.rejectPendingWaiters = null;
            reject(reason);
          };

          activeBridge.setOnMessage((msg) => {
            if (settled) return;
            if (msg.type === expectedType) {
              settled = true;
              clearTimeout(timer);
              this.rejectPendingWaiters = null;
              resolve(msg as Extract<LoopbackProbeOutboundMessage, { type: T }>);
            }
          });

          trigger();
        });

      // Step 1: Pre-flight silent noise floor & active stream verification (before emitting ANY audio)
      emitProgress({
        phase: 'noise-check',
        completedTrials: 0,
        totalTrials: trialCount,
        currentTrialIndex: 0,
      });

      const noiseSamples = Math.max(1024, Math.round(actualSampleRate * 0.14));
      const noiseMsg = await awaitMessage('noiseCheckComplete', 1600, () => {
        activeBridge.post({
          type: 'startNoiseCheck',
          sampleCount: noiseSamples,
          inputChannelIndex,
        });
      });

      if (!noiseMsg.hadInputSignalBus || noiseMsg.inputChannelCount === 0) {
        throw new Error(
          'El stream de entrada no entregó canales de audio al grafo Web Audio. Verificá permisos y que la AudioBox GO no esté ocupada por otro programa en modo exclusivo.'
        );
      }

      if (inputChannelIndex >= noiseMsg.inputChannelCount) {
        throw new Error(
          `El canal físico seleccionado (canal ${inputChannelIndex + 1}) excede los canales entregados por el stream (${noiseMsg.inputChannelCount} ch).`
        );
      }

      const noiseFloor: NoiseFloorAnalysis = analyzeCaptureNoiseFloor(noiseMsg.captured);
      if (noiseFloor.excessiveNoise) {
        const earlySummary = summarizePhysicalLoopbackRun({
          sampleRate: actualSampleRate,
          requestedTrials: trialCount,
          trials: [],
          noiseFloor,
          generatorDetectorOffsetSamples: activeBridge.generatorDetectorOffsetSamples,
        });
        emitProgress({
          phase: 'invalid',
          completedTrials: 0,
          totalTrials: trialCount,
          currentTrialIndex: 0,
        });
        return {
          status: 'MEDICIÓN INVÁLIDA',
          measuredAtIso: new Date().toISOString(),
          inputDeviceId,
          inputDeviceLabel,
          inputChannelIndex,
          outputDeviceId,
          outputDeviceLabel,
          outputChannelIndex,
          outputSinkApplied,
          outputSinkWarning,
          sampleRate: actualSampleRate,
          requestedSampleRate,
          latencyHint,
          executionMode,
          apiEstimate,
          measurement: earlySummary,
          error: earlySummary.invalidDetail,
        };
      }

      // Step 2: Emit & analyze consecutive isolated probes
      const probe = buildPhysicalLoopbackProbe(actualSampleRate, probeDurationMs);
      const captureTotalSamples = Math.max(
        probe.length + Math.round(actualSampleRate * 0.25),
        Math.round((captureWindowMs / 1000) * actualSampleRate)
      );

      const trials: PhysicalLoopbackTrialResult[] = [];
      for (let i = 0; i < trialCount; i++) {
        if (this.aborted || this.disposed) {
          throw new Error('Medición cancelada por el usuario.');
        }
        emitProgress({
          phase: 'measuring',
          completedTrials: i,
          totalTrials: trialCount,
          currentTrialIndex: i + 1,
        });

        const trialMsg = await awaitMessage(
          'trialComplete',
          captureWindowMs + 1500,
          () => {
            activeBridge.post({
              type: 'runTrial',
              trialIndex: i + 1,
              probe: probe.slice(),
              captureTotalSamples,
              outputChannelIndex,
              inputChannelIndex,
              gain: outputGain,
            });
          }
        );

        const result = analyzePhysicalLoopbackTrial({
          trialIndex: i + 1,
          probe,
          captured: trialMsg.captured,
          sampleRate: actualSampleRate,
          noiseFloor,
          emitOffsetSamples: 0,
          generatorDetectorOffsetSamples: activeBridge.generatorDetectorOffsetSamples,
          maxExpectedLatencyMs: Math.max(150, captureWindowMs - probeDurationMs - 10),
        });
        trials.push(result);

        emitProgress({
          phase: 'measuring',
          completedTrials: i + 1,
          totalTrials: trialCount,
          currentTrialIndex: i + 1,
        });

        if (i + 1 < trialCount) {
          await new Promise<void>((resolve, reject) => {
            if (this.aborted || this.disposed) {
              reject(new Error('Medición cancelada por el usuario.'));
              return;
            }
            const t = setTimeout(() => {
              this.rejectPendingWaiters = null;
              resolve();
            }, interTrialPauseMs);
            this.rejectPendingWaiters = (reason: Error) => {
              clearTimeout(t);
              this.rejectPendingWaiters = null;
              reject(reason);
            };
          });
        }
      }

      const summary = summarizePhysicalLoopbackRun({
        sampleRate: actualSampleRate,
        requestedTrials: trialCount,
        trials,
        noiseFloor,
        generatorDetectorOffsetSamples: activeBridge.generatorDetectorOffsetSamples,
      });

      const status: PhysicalLoopbackStatus = summary.valid
        ? 'MEDICIÓN COMPLETADA'
        : 'MEDICIÓN INVÁLIDA';

      emitProgress({
        phase: summary.valid ? 'completed' : 'invalid',
        completedTrials: trialCount,
        totalTrials: trialCount,
        currentTrialIndex: trialCount,
      });

      return {
        status,
        measuredAtIso: new Date().toISOString(),
        inputDeviceId,
        inputDeviceLabel,
        inputChannelIndex,
        outputDeviceId,
        outputDeviceLabel,
        outputChannelIndex,
        outputSinkApplied,
        outputSinkWarning,
        sampleRate: actualSampleRate,
        requestedSampleRate,
        latencyHint,
        executionMode,
        apiEstimate,
        measurement: summary,
        error: summary.invalidDetail,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? 'Error desconocido durante la medición física.');
      const aborted = this.aborted || this.disposed;
      emitProgress({
        phase: aborted ? 'aborted' : 'invalid',
        completedTrials: 0,
        totalTrials: trialCount,
        currentTrialIndex: 0,
      });
      return {
        status: 'MEDICIÓN INVÁLIDA',
        measuredAtIso: new Date().toISOString(),
        inputDeviceId,
        inputDeviceLabel,
        inputChannelIndex,
        outputDeviceId,
        outputDeviceLabel,
        outputChannelIndex,
        outputSinkApplied,
        outputSinkWarning,
        sampleRate: actualSampleRate,
        requestedSampleRate,
        latencyHint,
        executionMode,
        apiEstimate,
        measurement: null,
        error: msg,
      };
    } finally {
      this.rejectPendingWaiters = null;
      this.currentCleanup = null;
      await cleanupResources();
      this.active = false;
    }
  }
}
