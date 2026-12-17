import { describe, expect, it, vi } from 'vitest';
import {
  analyzeCaptureNoiseFloor,
  analyzePhysicalLoopbackTrial,
  buildPhysicalLoopbackProbe,
  summarizePhysicalLoopbackRun,
} from '../../audio/PhysicalLoopbackSignal';
import {
  LoopbackProbeProcessorCore,
  type LoopbackProbeInboundMessage,
  type LoopbackProbeOutboundMessage,
} from '../../audio/loopbackProbeCore';
import { PhysicalLoopbackLatencyTester } from '../../audio/PhysicalLoopbackLatencyTester';

function createDelayedLoopbackCapture(args: {
  probe: Float32Array;
  gain: number;
  captureLength: number;
  delaySamples: number;
  attenuation?: number;
  noiseAmp?: number;
  dcOffset?: number;
}): Float32Array {
  const { probe, gain, captureLength, delaySamples, attenuation = 0.72, noiseAmp = 0.0008, dcOffset = 0 } = args;
  const out = new Float32Array(captureLength);
  for (let i = 0; i < captureLength; i++) {
    // Deterministic lightweight pseudo-noise
    const pseudoNoise = Math.sin(i * 1.73205 + 0.4) * Math.cos(i * 0.61803) * noiseAmp;
    out[i] = dcOffset + pseudoNoise;
  }
  const intDelay = Math.floor(delaySamples);
  const frac = delaySamples - intDelay;
  for (let j = 0; j < probe.length; j++) {
    const s0 = probe[j] * gain * attenuation;
    const idx = intDelay + j;
    if (idx >= 0 && idx < captureLength) {
      out[idx] += s0 * (1 - frac);
    }
    if (idx + 1 >= 0 && idx + 1 < captureLength) {
      out[idx + 1] += s0 * frac;
    }
  }
  return out;
}

describe('Intervención 02 — Medición física de latencia por loopback (núcleo y ciclo de vida)', () => {
  it('genera señal de sonda sin DC apreciable y recupera RTL exacta y sub-muestra a 48 kHz', () => {
    const sr = 48000;
    const probe = buildPhysicalLoopbackProbe(sr, 45);
    expect(probe.length).toBe(Math.round(0.045 * sr));

    let sum = 0;
    let peak = 0;
    for (let i = 0; i < probe.length; i++) {
      sum += probe[i];
      peak = Math.max(peak, Math.abs(probe[i]));
    }
    expect(Math.abs(sum / probe.length)).toBeLessThan(1e-5);
    expect(peak).toBeCloseTo(0.95, 2);

    const targetMsList = [10.5, 18.75, 42.3];
    const noiseFloor = analyzeCaptureNoiseFloor(new Float32Array(2048));
    expect(noiseFloor.excessiveNoise).toBe(false);

    targetMsList.forEach((targetMs, idx) => {
      const targetSamples = (targetMs / 1000) * sr;
      const captured = createDelayedLoopbackCapture({
        probe,
        gain: 0.35,
        captureLength: Math.round(sr * 0.35),
        delaySamples: targetSamples,
        attenuation: 0.65,
        noiseAmp: 0.0015,
        dcOffset: 0.015,
      });

      const res = analyzePhysicalLoopbackTrial({
        trialIndex: idx + 1,
        probe,
        captured,
        sampleRate: sr,
        noiseFloor,
        generatorDetectorOffsetSamples: 0,
      });

      expect(res.valid).toBe(true);
      expect(res.invalidReason).toBeNull();
      expect(res.correlation).toBeGreaterThan(0.95);
      expect(Math.abs(res.roundTripMs - targetMs)).toBeLessThan(0.05);
    });
  });

  it('rechaza correctamente ausencia de señal, saturación/clipping, ruido excesivo, tono periódico (realimentación) y alta variabilidad', () => {
    const sr = 48000;
    const probe = buildPhysicalLoopbackProbe(sr, 45);
    const cleanFloor = analyzeCaptureNoiseFloor(new Float32Array(2048));

    // 1. Ausencia de señal (cable desconectado)
    const silentRes = analyzePhysicalLoopbackTrial({
      trialIndex: 1,
      probe,
      captured: new Float32Array(Math.round(sr * 0.3)).fill(0.0002),
      sampleRate: sr,
      noiseFloor: cleanFloor,
    });
    expect(silentRes.valid).toBe(false);
    expect(silentRes.invalidReason).toBe('no-signal');

    // 2. Saturación / clipping
    const clippedCapture = createDelayedLoopbackCapture({
      probe,
      gain: 1.0,
      captureLength: Math.round(sr * 0.3),
      delaySamples: 600,
      attenuation: 1.25,
    });
    const clippedRes = analyzePhysicalLoopbackTrial({
      trialIndex: 2,
      probe,
      captured: clippedCapture,
      sampleRate: sr,
      noiseFloor: cleanFloor,
    });
    expect(clippedRes.valid).toBe(false);
    expect(clippedRes.invalidReason).toBe('clipped');

    // 3. Piso de ruido / realimentación previa excesiva
    const loudNoiseBuf = new Float32Array(4096);
    for (let i = 0; i < loudNoiseBuf.length; i++) {
      loudNoiseBuf[i] = 0.25 * Math.sin(i * 0.23);
    }
    const badFloor = analyzeCaptureNoiseFloor(loudNoiseBuf);
    expect(badFloor.excessiveNoise).toBe(true);
    const noisySummary = summarizePhysicalLoopbackRun({
      sampleRate: sr,
      requestedTrials: 5,
      trials: [],
      noiseFloor: badFloor,
      generatorDetectorOffsetSamples: 0,
    });
    expect(noisySummary.valid).toBe(false);
    expect(noisySummary.invalidReason).toBe('excessive-noise');

    // 4. Tono periódico / picos ambiguos repetidos (realimentación o eco igualado)
    const doubleEco = new Float32Array(Math.round(sr * 0.32));
    for (let j = 0; j < probe.length; j++) {
      doubleEco[480 + j] += probe[j] * 0.4;
      doubleEco[480 + 1800 + j] += probe[j] * 0.39;
    }
    const ambiguousRes = analyzePhysicalLoopbackTrial({
      trialIndex: 3,
      probe,
      captured: doubleEco,
      sampleRate: sr,
      noiseFloor: cleanFloor,
    });
    expect(ambiguousRes.valid).toBe(false);
    expect(ambiguousRes.invalidReason).toBe('ambiguous-peak');

    // 5. Variabilidad excesiva entre tomas
    const delays = [5.0, 12.0, 28.0, 6.0, 29.0];
    const variableTrials = delays.map((ms, idx) =>
      analyzePhysicalLoopbackTrial({
        trialIndex: idx + 1,
        probe,
        captured: createDelayedLoopbackCapture({
          probe,
          gain: 0.4,
          captureLength: Math.round(sr * 0.35),
          delaySamples: (ms / 1000) * sr,
        }),
        sampleRate: sr,
        noiseFloor: cleanFloor,
      })
    );
    const variableSummary = summarizePhysicalLoopbackRun({
      sampleRate: sr,
      requestedTrials: 5,
      trials: variableTrials,
      noiseFloor: cleanFloor,
      generatorDetectorOffsetSamples: 0,
      maxAllowedSpreadMs: 10,
    });
    expect(variableSummary.valid).toBe(false);
    expect(variableSummary.invalidReason).toBe('excessive-variability');
    expect(variableSummary.variabilitySpreadMs).toBeGreaterThan(20);
  });

  it('LoopbackProbeProcessorCore garantiza cero realimentación (nunca copia inputs a outputs) y emite solo en Main Out 1/L (Ch0)', () => {
    const outbound: LoopbackProbeOutboundMessage[] = [];
    const core = new LoopbackProbeProcessorCore(48000, (msg) => outbound.push(msg));

    const inL = new Float32Array(128).fill(0.42);
    const inR = new Float32Array(128).fill(-0.37);
    const outL = new Float32Array(128).fill(0.99);
    const outR = new Float32Array(128).fill(0.99);

    // Durante reposo o noise-check, salidas siempre permanecen en 0 absoluto aunque la entrada tenga señal
    core.handleMessage({ type: 'startNoiseCheck', sampleCount: 256, inputChannelIndex: 0 });
    core.process([inL, inR], [outL, outR], 128, 0);
    expect(Array.from(outL).every((v) => v === 0)).toBe(true);
    expect(Array.from(outR).every((v) => v === 0)).toBe(true);

    core.process([inL, inR], [outL, outR], 128, 128 / 48000);
    expect(outbound.some((m) => m.type === 'noiseCheckComplete')).toBe(true);

    // Durante runTrial con outputChannelIndex=0 e inputChannelIndex=1:
    // outL recibe probe*gain, outR queda en 0, nunca copia inL/inR a outL/outR
    const probe = new Float32Array(64).fill(0.5);
    core.handleMessage({
      type: 'runTrial',
      trialIndex: 1,
      probe,
      captureTotalSamples: 256,
      outputChannelIndex: 0,
      inputChannelIndex: 1,
      gain: 0.4,
    });
    core.process([inL, inR], [outL, outR], 128, 0);
    expect(outL[0]).toBeCloseTo(0.2, 5);
    expect(outL[64]).toBe(0);
    expect(Array.from(outR).every((v) => v === 0)).toBe(true);

    core.handleMessage({ type: 'dispose' });
    expect(core.isDisposed()).toBe(true);
    expect(core.process([inL, inR], [outL, outR], 128, 0)).toBe(false);
  });

  it('PhysicalLoopbackLatencyTester ejecuta 5 tomas aisladas en AudioWorklet, separa API estimates y cierra streams/AudioContext al terminar', async () => {
    const sr = 48000;
    const targetLatencyMs = 14.25;
    const delaySamples = Math.round((targetLatencyMs / 1000) * sr);
    const delayQueue = new Float32Array(delaySamples + 4096);
    let ringIdx = 0;

    let closeCalled = false;
    let trackStopped = false;
    let nodeDisconnected = false;
    let pumpTimer: ReturnType<typeof setInterval> | null = null;

    const fakePort: {
      onmessage: ((ev: MessageEvent<LoopbackProbeOutboundMessage>) => void) | null;
      postMessage: (msg: LoopbackProbeInboundMessage) => void;
    } = {
      onmessage: null,
      postMessage: () => {},
    };

    const core = new LoopbackProbeProcessorCore(sr, (msg) => {
      fakePort.onmessage?.({ data: msg } as MessageEvent<LoopbackProbeOutboundMessage>);
    });

    fakePort.postMessage = (msg) => {
      core.handleMessage(msg);
      if (msg.type === 'dispose' && pumpTimer) {
        clearInterval(pumpTimer);
        pumpTimer = null;
      }
    };

    pumpTimer = setInterval(() => {
      if (core.isDisposed()) return;
      const block = 128;
      const outL = new Float32Array(block);
      const outR = new Float32Array(block);
      const inL = new Float32Array(block);
      const inR = new Float32Array(block);

      // Deliver previously delayed samples into input ch0 (1 Mic/Line)
      for (let i = 0; i < block; i++) {
        inL[i] = delayQueue[(ringIdx + i) % delayQueue.length];
        delayQueue[(ringIdx + i) % delayQueue.length] = 0;
      }

      core.process([inL, inR], [outL, outR], block, ringIdx / sr);

      // Queue outL (Main Out 1/L) with physical cable loopback delay into delayQueue
      for (let i = 0; i < block; i++) {
        const writePos = (ringIdx + i + delaySamples) % delayQueue.length;
        delayQueue[writePos] += outL[i] * 0.72;
      }
      ringIdx += block;
    }, 1);

    const mockTrack = {
      kind: 'audio',
      stop: vi.fn(() => {
        trackStopped = true;
      }),
      getSettings: () => ({ latency: 0.011, sampleRate: sr }),
    } as unknown as MediaStreamTrack;

    const mockStream = {
      getTracks: () => [mockTrack],
      getAudioTracks: () => [mockTrack],
    } as unknown as MediaStream;

    const setSinkIdMock = vi.fn(async () => {});
    const mockCtx = {
      sampleRate: sr,
      state: 'running' as AudioContextState,
      baseLatency: 0.01,
      outputLatency: 0.04,
      destination: {},
      setSinkId: setSinkIdMock,
      audioWorklet: {
        addModule: vi.fn(async () => {}),
      },
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn(async () => {
        closeCalled = true;
        if (pumpTimer) {
          clearInterval(pumpTimer);
          pumpTimer = null;
        }
      }),
    } as unknown as AudioContext;

    const mockWorkletNode = {
      port: fakePort,
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        nodeDisconnected = true;
      }),
    } as unknown as AudioWorkletNode;

    const progressPhases: string[] = [];
    const tester = new PhysicalLoopbackLatencyTester();

    const report = await tester.measure({
      inputDeviceId: 'audiobox-go-in',
      inputDeviceLabel: 'PreSonus AudioBox GO',
      inputChannelIndex: 0,
      outputDeviceId: 'audiobox-go-out',
      outputDeviceLabel: 'Main Out 1/2 (PreSonus AudioBox GO)',
      sampleRate: sr,
      latencyHint: 'interactive',
      trialCount: 5,
      interTrialPauseMs: 5,
      workletModuleUrl: '/mock/loopbackProbeWorklet.js',
      createAudioContext: () => mockCtx,
      createWorkletNode: () => mockWorkletNode,
      mediaDevices: {
        getUserMedia: vi.fn(async () => mockStream),
      },
      onProgress: (p) => progressPhases.push(p.phase),
    });

    if (pumpTimer) clearInterval(pumpTimer);

    expect(report.status).toBe('MEDICIÓN COMPLETADA');
    expect(report.executionMode).toBe('audioworklet');
    expect(report.outputSinkApplied).toBe(true);
    expect(setSinkIdMock).toHaveBeenCalledWith('audiobox-go-out');

    // Medición física real
    expect(report.measurement).not.toBeNull();
    expect(report.measurement!.valid).toBe(true);
    expect(report.measurement!.validTrials).toBe(5);
    expect(report.measurement!.generatorDetectorOffsetSamples).toBe(0);
    expect(Math.abs((report.measurement!.averageRoundTripMs ?? 0) - targetLatencyMs)).toBeLessThan(0.25);

    // Estimación API navegador estrictamente separada
    expect(report.apiEstimate.baseLatencyMs).toBeCloseTo(10, 1);
    expect(report.apiEstimate.outputLatencyMs).toBeCloseTo(40, 1);
    expect(report.apiEstimate.captureLatencyMs).toBeCloseTo(11, 1);

    // Limpieza total al finalizar
    expect(progressPhases).toContain('noise-check');
    expect(progressPhases).toContain('completed');
    expect(trackStopped).toBe(true);
    expect(closeCalled).toBe(true);
    expect(nodeDisconnected).toBe(true);
    expect(tester.isActive()).toBe(false);
  });

  it('aborta limpiamente ante ruido previo excesivo sin emitir ningún impulso de prueba y libera recursos', async () => {
    const sr = 48000;
    let pumpTimer: ReturnType<typeof setInterval> | null = null;
    const postedMessages: string[] = [];
    let closed = false;
    let stopped = false;

    const fakePort: {
      onmessage: ((ev: MessageEvent<LoopbackProbeOutboundMessage>) => void) | null;
      postMessage: (msg: LoopbackProbeInboundMessage) => void;
    } = {
      onmessage: null,
      postMessage: () => {},
    };

    const core = new LoopbackProbeProcessorCore(sr, (msg) => {
      fakePort.onmessage?.({ data: msg } as MessageEvent<LoopbackProbeOutboundMessage>);
    });
    fakePort.postMessage = (msg) => {
      postedMessages.push(msg.type);
      core.handleMessage(msg);
      if (msg.type === 'dispose' && pumpTimer) {
        clearInterval(pumpTimer);
        pumpTimer = null;
      }
    };

    pumpTimer = setInterval(() => {
      if (core.isDisposed()) return;
      const noisyIn = new Float32Array(128);
      for (let i = 0; i < 128; i++) noisyIn[i] = 0.65 * Math.sin(i * 0.41);
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      core.process([noisyIn, new Float32Array(128)], [outL, outR], 128, 0);
    }, 1);

    const mockTrack = {
      kind: 'audio',
      stop: () => {
        stopped = true;
      },
      getSettings: () => ({}),
    } as unknown as MediaStreamTrack;

    const tester = new PhysicalLoopbackLatencyTester();
    const report = await tester.measure({
      inputDeviceId: 'default',
      outputDeviceId: 'audiobox-go-out',
      sampleRate: sr,
      workletModuleUrl: '/mock/loopbackProbeWorklet.js',
      createAudioContext: () =>
        ({
          sampleRate: sr,
          state: 'running',
          destination: {},
          setSinkId: vi.fn(async () => {
            throw new Error('Permissions-Policy blocked speaker-selection');
          }),
          audioWorklet: { addModule: vi.fn(async () => {}) },
          createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
          close: async () => {
            closed = true;
            if (pumpTimer) {
              clearInterval(pumpTimer);
              pumpTimer = null;
            }
          },
        }) as unknown as AudioContext,
      createWorkletNode: () =>
        ({
          port: fakePort,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }) as unknown as AudioWorkletNode,
      mediaDevices: {
        getUserMedia: async () =>
          ({
            getTracks: () => [mockTrack],
            getAudioTracks: () => [mockTrack],
          }) as unknown as MediaStream,
      },
    });

    if (pumpTimer) clearInterval(pumpTimer);

    expect(report.status).toBe('MEDICIÓN INVÁLIDA');
    expect(report.outputSinkApplied).toBe(false);
    expect(report.outputSinkWarning).toContain('setSinkId');
    expect(report.measurement?.invalidReason).toBe('excessive-noise');
    // Crucial: abortó antes de emitir cualquier impulso runTrial
    expect(postedMessages).toContain('startNoiseCheck');
    expect(postedMessages).not.toContain('runTrial');
    expect(stopped).toBe(true);
    expect(closed).toBe(true);
  });

  it('soporta cancelación inmediata con dispose() durante una medición activa y limpia streams y AudioContext', async () => {
    const sr = 48000;
    let stopped = false;
    let closed = false;

    const fakePort = {
      onmessage: null as ((ev: MessageEvent<LoopbackProbeOutboundMessage>) => void) | null,
      postMessage: vi.fn(),
    };

    const tester = new PhysicalLoopbackLatencyTester();
    const measurePromise = tester.measure({
      sampleRate: sr,
      workletModuleUrl: '/mock/loopbackProbeWorklet.js',
      createAudioContext: () =>
        ({
          sampleRate: sr,
          state: 'running',
          destination: {},
          audioWorklet: { addModule: vi.fn(async () => {}) },
          createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
          close: async () => {
            closed = true;
          },
        }) as unknown as AudioContext,
      createWorkletNode: () =>
        ({
          port: fakePort,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }) as unknown as AudioWorkletNode,
      mediaDevices: {
        getUserMedia: async () =>
          ({
            getTracks: () => [{ stop: () => { stopped = true; }, getSettings: () => ({}) }],
            getAudioTracks: () => [{ stop: () => { stopped = true; }, getSettings: () => ({}) }],
          }) as unknown as MediaStream,
      },
    });

    // Esperar a que entre en fase noise-check y luego cerrar abruptamente (simula cierre del diálogo)
    await new Promise((r) => setTimeout(r, 15));
    expect(tester.isActive()).toBe(true);
    tester.dispose();

    const report = await measurePromise;
    expect(report.status).toBe('MEDICIÓN INVÁLIDA');
    expect(stopped).toBe(true);
    expect(closed).toBe(true);
    expect(tester.isActive()).toBe(false);
  });
});
