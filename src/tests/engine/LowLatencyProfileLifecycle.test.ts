import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine, type MediaDevicesLike } from '../../engine/AudioEngine';

function createMockWorkletContextFactory(options?: {
  onHintLatencies?: (hint: AudioContextLatencyCategory | undefined) => {
    baseLatency: number;
    outputLatency: number;
  };
  withScriptFallback?: boolean;
}) {
  const createdHints: Array<AudioContextLatencyCategory | undefined> = [];
  const closedContexts: number[] = [];
  const setSinkIds: string[] = [];
  const seenFallbackBufferSizes: number[] = [];
  const postedWorkletMessages: Array<{ ctxIndex: number; data: unknown }> = [];
  const reboundStreamCountByCtx: number[] = [];
  let ctxSeq = 0;

  const createAudioContext = (ctxOpts?: AudioContextOptions): AudioContext => {
    const idx = ctxSeq++;
    const hint = typeof ctxOpts?.latencyHint === 'string' ? ctxOpts.latencyHint : undefined;
    createdHints.push(hint);
    const lats = options?.onHintLatencies?.(hint) ?? {
      baseLatency: hint === 'interactive' ? 0.003 : hint === 'playback' ? 0.02 : 0.01,
      outputLatency: hint === 'interactive' ? 0.006 : hint === 'playback' ? 0.06 : 0.04,
    };
    reboundStreamCountByCtx[idx] = 0;
    let state: AudioContextState = 'running';

    const ctx = {
      sampleRate: ctxOpts?.sampleRate ?? 48000,
      get state() {
        return state;
      },
      currentTime: 0.5,
      baseLatency: lats.baseLatency,
      outputLatency: lats.outputLatency,
      destination: { connect: vi.fn(), disconnect: vi.fn() },
      audioWorklet: options?.withScriptFallback
        ? {
            addModule: vi.fn(async () => {
              throw new Error('force fallback');
            }),
          }
        : {
            addModule: vi.fn(async () => undefined),
          },
      resume: vi.fn(async () => {
        state = 'running';
      }),
      close: vi.fn(async () => {
        state = 'closed';
        closedContexts.push(idx);
      }),
      setSinkId: vi.fn(async (id: string) => {
        setSinkIds.push(id);
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createChannelMerger: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createChannelSplitter: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createMediaStreamSource: vi.fn(() => {
        reboundStreamCountByCtx[idx] += 1;
        return { channelCount: 2, connect: vi.fn(), disconnect: vi.fn() };
      }),
      createGain: vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createAnalyser: vi.fn(() => ({
        fftSize: 256,
        smoothingTimeConstant: 0,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      })),
      createScriptProcessor: vi.fn((bufSize: number) => {
        seenFallbackBufferSizes.push(bufSize);
        return {
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }),
    } as unknown as AudioContext;
    return ctx;
  };

  const createWorkletNode = (_ctx: AudioContext): AudioWorkletNode => {
    const idx = ctxSeq - 1;
    const node = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onprocessorerror: null,
      port: {
        onmessage: null,
        postMessage: vi.fn((data: unknown) => {
          postedWorkletMessages.push({ ctxIndex: idx, data });
        }),
      },
    } as unknown as AudioWorkletNode;
    return node;
  };

  return {
    createdHints,
    closedContexts,
    setSinkIds,
    seenFallbackBufferSizes,
    postedWorkletMessages,
    reboundStreamCountByCtx,
    createAudioContext,
    createWorkletNode,
  };
}

describe('Intervención Latencia 01 — Aplicación efectiva de LOW LATENCY y ciclo de vida de AudioContext', () => {
  const enginesToDispose: AudioEngine[] = [];

  afterEach(() => {
    while (enginesToDispose.length > 0) {
      enginesToDispose.pop()?.dispose();
    }
  });

  it('reconstruye AudioContext AudioWorklet con latencyHint="interactive" manteniendo streams, output device, 128 smp y SRC off', async () => {
    const harness = createMockWorkletContextFactory();
    const trackStopSpy = vi.fn();
    const mockStream = {
      id: 'stream-audiobox-go',
      getAudioTracks: () => [
        {
          id: 'trk-1',
          label: 'AudioBox GO (2x2)',
          readyState: 'live',
          stop: trackStopSpy,
          getSettings: () => ({ deviceId: 'audiobox-go-in', channelCount: 2, latency: 0.002 }),
          getCapabilities: () => ({ channelCount: { min: 1, max: 2 } }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      ],
      getTracks: () => [{ readyState: 'live', stop: trackStopSpy }],
    } as unknown as MediaStream;

    const mediaDevices: MediaDevicesLike = {
      enumerateDevices: vi.fn(async () => [
        {
          deviceId: 'audiobox-go-in',
          kind: 'audioinput' as MediaDeviceKind,
          label: 'AudioBox GO USB Audio',
          groupId: 'grp-ab',
        } as MediaDeviceInfo,
        {
          deviceId: 'audiobox-go-out',
          kind: 'audiooutput' as MediaDeviceKind,
          label: 'AudioBox GO Main Out',
          groupId: 'grp-ab',
        } as MediaDeviceInfo,
      ]),
      getUserMedia: vi.fn(async () => mockStream),
    };

    const engine = new AudioEngine(undefined, {
      machineId: 'teac-144',
      sampleRate: 48000,
      mediaDevices,
      createAudioContext: harness.createAudioContext,
      createWorkletNode: harness.createWorkletNode,
    });
    enginesToDispose.push(engine);

    await engine.refreshAudioInputDevices();
    await engine.setAudioOutputDevice('audiobox-go-out');
    const ch0 = engine.getSnapshot().session.mixer.channels[0];
    engine.updateChannel(0, { ...ch0, inputSelect: 'mic-line', monitorEnabled: true });
    await engine.connectAudioInputDevice('audiobox-go-in');

    // Arranque por defecto en 'balanced'
    const beforeDiag = engine.getConnectionDiagnostics();
    expect(beforeDiag.audioEngine.backend).toBe('audioworklet');
    expect(beforeDiag.audioEngine.performanceProfile).toBe('balanced');
    expect(beforeDiag.audioEngine.latencyBreakdown.requestedLatencyHint).toBe('balanced');
    expect(beforeDiag.audioEngine.latencyBreakdown.appliedLatencyHint).toBe('balanced');
    expect(beforeDiag.audioEngine.latencyBreakdown.baseLatencyMs).toBeCloseTo(10, 3);
    expect(beforeDiag.audioEngine.latencyBreakdown.reportedOutputLatencyMs).toBeCloseTo(40, 3);
    expect(harness.createdHints).toEqual(['balanced']);

    // Cambiar a 'low-latency' reconstruye AudioContext con latencyHint: 'interactive'
    await engine.setPerformanceProfile('low-latency');
    const afterLowDiag = engine.getConnectionDiagnostics();
    expect(harness.createdHints).toEqual(['balanced', 'interactive']);
    expect(harness.closedContexts).toEqual([0]);
    expect(trackStopSpy).not.toHaveBeenCalled(); // MediaStream físico NO se corta
    expect(harness.reboundStreamCountByCtx[1]).toBe(1); // Re-conectado al nuevo AudioContext
    expect(harness.setSinkIds[harness.setSinkIds.length - 1]).toBe('audiobox-go-out');

    const lbLow = afterLowDiag.audioEngine.latencyBreakdown;
    expect(afterLowDiag.audioEngine.backend).toBe('audioworklet');
    expect(afterLowDiag.audioEngine.srcActive).toBe(false);
    expect(lbLow.internalBlockSize).toBe(128);
    expect(lbLow.extraBackendBlockMs).toBe(0);
    expect(lbLow.requestedLatencyHint).toBe('interactive');
    expect(lbLow.appliedLatencyHint).toBe('interactive');
    expect(lbLow.latencyHintRebuildPending).toBe(false);
    expect(lbLow.baseLatencyMs).toBeCloseTo(3, 3);
    expect(lbLow.reportedOutputLatencyMs).toBeCloseTo(6, 3);
    expect(lbLow.monitoringOneWayMs).toBeCloseTo(11, 3); // 2ms cap + 3ms base + 6ms out

    // Volver a 'high-quality' reconstruye con 'playback' y luego a 'balanced' con 'balanced'
    await engine.setPerformanceProfile('high-quality');
    expect(harness.createdHints).toEqual(['balanced', 'interactive', 'playback']);
    expect(engine.getConnectionDiagnostics().audioEngine.latencyBreakdown.appliedLatencyHint).toBe(
      'playback'
    );

    await engine.setPerformanceProfile('balanced');
    expect(harness.createdHints).toEqual(['balanced', 'interactive', 'playback', 'balanced']);
    expect(engine.getConnectionDiagnostics().audioEngine.latencyBreakdown.appliedLatencyHint).toBe(
      'balanced'
    );
  });

  it('no reconstruye AudioContext durante reproducción o grabación activa; difiere hasta stop() o pause()', async () => {
    const harness = createMockWorkletContextFactory();
    const engine = new AudioEngine(undefined, {
      machineId: 'teac-144',
      sampleRate: 48000,
      createAudioContext: harness.createAudioContext,
      createWorkletNode: harness.createWorkletNode,
    });
    enginesToDispose.push(engine);

    await engine.ensureAudioContext();
    expect(harness.createdHints).toEqual(['balanced']);

    // 1) Reproducción activa: PLAY -> cambio a low-latency se difiere sin cortar playback
    await engine.play();
    expect(engine.isTransportActiveOrRecording()).toBe(true);

    await engine.setPerformanceProfile('low-latency');
    expect(harness.createdHints).toEqual(['balanced']);
    expect(harness.closedContexts).toEqual([]);
    const duringPlayDiag = engine.getConnectionDiagnostics();
    expect(duringPlayDiag.audioEngine.latencyBreakdown.requestedLatencyHint).toBe('interactive');
    expect(duringPlayDiag.audioEngine.latencyBreakdown.appliedLatencyHint).toBe('balanced');
    expect(duringPlayDiag.audioEngine.latencyBreakdown.latencyHintRebuildPending).toBe(true);

    // Al pausar, ejecuta la reconstrucción diferida automáticamente
    engine.pause();
    await vi.waitFor(() => {
      expect(harness.createdHints).toEqual(['balanced', 'interactive']);
    });
    expect(engine.getConnectionDiagnostics().audioEngine.latencyBreakdown.appliedLatencyHint).toBe(
      'interactive'
    );
    expect(
      engine.getConnectionDiagnostics().audioEngine.latencyBreakdown.latencyHintRebuildPending
    ).toBe(false);

    // 2) Grabación activa: RECORD -> cambio a high-quality difiere tanto perfil DSP como rebuild hasta stop()
    engine.stop();
    await engine.setExternalSourceMode('test-synth');
    const ch0 = engine.getSnapshot().session.mixer.channels[0];
    engine.updateChannel(0, {
      ...ch0,
      inputSelect: 'mic-line',
      busLAssign: 1,
      recArmed: true,
    });
    const recRes = await engine.startOrPunchInRecord(true);
    expect(recRes.ok).toBe(true);
    await engine.setPerformanceProfile('high-quality');

    expect(harness.createdHints).toEqual(['balanced', 'interactive']);
    expect(engine.getAppliedAudioContextLatencyHint()).toBe('interactive');
    expect(engine.isAudioContextLatencyRebuildPending()).toBe(true);

    engine.stop();
    await vi.waitFor(() => {
      expect(harness.createdHints).toEqual(['balanced', 'interactive', 'playback']);
    });
    expect(engine.getPerformanceProfile()).toBe('high-quality');
    expect(engine.getAppliedAudioContextLatencyHint()).toBe('playback');
    expect(engine.isAudioContextLatencyRebuildPending()).toBe(false);
  });

  it('serializa cambios rápidos sin fugas y actualiza también fallback ScriptProcessor (256/1024/2048)', async () => {
    const harness = createMockWorkletContextFactory({ withScriptFallback: true });
    const engine = new AudioEngine(undefined, {
      machineId: 'teac-144',
      sampleRate: 48000,
      createAudioContext: harness.createAudioContext,
    });
    enginesToDispose.push(engine);

    await engine.ensureAudioContext();
    expect(engine.getConnectionDiagnostics().audioEngine.backend).toBe('scriptprocessor-fallback');
    expect(harness.createdHints).toEqual(['balanced']);
    expect(harness.seenFallbackBufferSizes[0]).toBe(1024);

    // Cambios rápidos concurrentes terminan en 'low-latency' con fallback 256 e hint 'interactive'
    const p1 = engine.setPerformanceProfile('high-quality');
    const p2 = engine.setPerformanceProfile('low-latency');
    await Promise.all([p1, p2]);

    expect(engine.getPerformanceProfile()).toBe('low-latency');
    expect(engine.getAppliedAudioContextLatencyHint()).toBe('interactive');
    expect(harness.createdHints[harness.createdHints.length - 1]).toBe('interactive');
    expect(harness.seenFallbackBufferSizes[harness.seenFallbackBufferSizes.length - 1]).toBe(256);
  });

  it('refleja con honestidad los valores reportados por el navegador/SO aunque superen 20 ms bajo interactive', async () => {
    const harness = createMockWorkletContextFactory({
      onHintLatencies: () => ({ baseLatency: 0.01, outputLatency: 0.04 }),
    });
    const engine = new AudioEngine(undefined, {
      machineId: 'teac-144',
      sampleRate: 48000,
      performanceProfile: 'low-latency',
      createAudioContext: harness.createAudioContext,
      createWorkletNode: harness.createWorkletNode,
    });
    enginesToDispose.push(engine);

    await engine.ensureAudioContext();
    const lb = engine.getConnectionDiagnostics().audioEngine.latencyBreakdown;
    expect(harness.createdHints).toEqual(['interactive']);
    expect(lb.requestedLatencyHint).toBe('interactive');
    expect(lb.appliedLatencyHint).toBe('interactive');
    expect(lb.baseLatencyMs).toBeCloseTo(10, 3);
    expect(lb.reportedOutputLatencyMs).toBeCloseTo(40, 3);
    expect(lb.monitoringOneWayMs).toBeCloseTo(50, 3);
  });
});
