/**
 * Dedicated lockstep generator/capture AudioWorklet core for physical loopback latency measurement.
 * Strictly isolated from C.A.S.E. DSP, TapeCoreKernel, routing, and normal audio playback/monitoring.
 *
 * Safety invariant: NEVER copies inputs to outputs. Output remains 0.0 outside explicit trial bursts,
 * and emits strictly on `outputChannelIndex` (default 0 = Main Out 1/L).
 */

export type LoopbackProbeInboundMessage =
  | {
      type: 'startNoiseCheck';
      sampleCount: number;
      inputChannelIndex: number;
    }
  | {
      type: 'runTrial';
      trialIndex: number;
      probe: Float32Array;
      captureTotalSamples: number;
      outputChannelIndex: number;
      inputChannelIndex: number;
      gain: number;
    }
  | {
      type: 'abort';
    }
  | {
      type: 'dispose';
    };

export type LoopbackProbeOutboundMessage =
  | {
      type: 'noiseCheckComplete';
      captured: Float32Array;
      sampleRate: number;
      inputChannelCount: number;
      hadInputSignalBus: boolean;
    }
  | {
      type: 'trialComplete';
      trialIndex: number;
      captured: Float32Array;
      sampleRate: number;
      inputChannelCount: number;
      hadInputSignalBus: boolean;
      emitAudioTimeSec: number;
      finishAudioTimeSec: number;
    };

export class LoopbackProbeProcessorCore {
  private readonly sampleRate: number;
  private readonly postOutbound: (msg: LoopbackProbeOutboundMessage, transfer?: Transferable[]) => void;
  private disposed = false;

  private noiseBuffer: Float32Array | null = null;
  private noiseWritten = 0;
  private noiseInputChannel = 0;
  private noiseObservedInputChannels = 0;
  private noiseHadBus = false;

  private activeTrial: {
    trialIndex: number;
    probe: Float32Array;
    captured: Float32Array;
    written: number;
    outputChannelIndex: number;
    inputChannelIndex: number;
    gain: number;
    observedInputChannels: number;
    hadBus: boolean;
    emitAudioTimeSec: number | null;
  } | null = null;

  constructor(
    sampleRate: number,
    postOutbound: (msg: LoopbackProbeOutboundMessage, transfer?: Transferable[]) => void
  ) {
    this.sampleRate = Math.max(8000, sampleRate);
    this.postOutbound = postOutbound;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public handleMessage(msg: LoopbackProbeInboundMessage): void {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'startNoiseCheck': {
        this.activeTrial = null;
        const count = Math.max(128, Math.round(msg.sampleCount));
        this.noiseBuffer = new Float32Array(count);
        this.noiseWritten = 0;
        this.noiseInputChannel = Math.max(0, Math.floor(msg.inputChannelIndex));
        this.noiseObservedInputChannels = 0;
        this.noiseHadBus = false;
        return;
      }
      case 'runTrial': {
        this.noiseBuffer = null;
        const total = Math.max(msg.probe.length + 128, Math.round(msg.captureTotalSamples));
        this.activeTrial = {
          trialIndex: msg.trialIndex,
          probe: msg.probe,
          captured: new Float32Array(total),
          written: 0,
          outputChannelIndex: Math.max(0, Math.floor(msg.outputChannelIndex)),
          inputChannelIndex: Math.max(0, Math.floor(msg.inputChannelIndex)),
          gain: Math.max(0.05, Math.min(0.85, msg.gain)),
          observedInputChannels: 0,
          hadBus: false,
          emitAudioTimeSec: null,
        };
        return;
      }
      case 'abort': {
        this.noiseBuffer = null;
        this.activeTrial = null;
        return;
      }
      case 'dispose': {
        this.noiseBuffer = null;
        this.activeTrial = null;
        this.disposed = true;
        return;
      }
    }
  }

  public process(
    inBus: readonly (Float32Array | undefined)[],
    outBus: readonly Float32Array[],
    blockSize: number,
    audioTimeSec = 0
  ): boolean {
    // Safety: always zero all output channels by default; never copy input to output.
    for (let ch = 0; ch < outBus.length; ch++) {
      outBus[ch].fill(0, 0, blockSize);
    }

    if (this.disposed || blockSize <= 0) {
      return !this.disposed;
    }

    if (this.noiseBuffer) {
      if (inBus.length > 0) {
        this.noiseHadBus = true;
        if (inBus.length > this.noiseObservedInputChannels) {
          this.noiseObservedInputChannels = inBus.length;
        }
      }
      const inCh = inBus[this.noiseInputChannel];
      const rem = this.noiseBuffer.length - this.noiseWritten;
      const take = Math.min(blockSize, rem);
      if (take > 0) {
        if (inCh && inCh.length >= take) {
          this.noiseBuffer.set(inCh.subarray(0, take), this.noiseWritten);
        }
        this.noiseWritten += take;
      }
      if (this.noiseWritten >= this.noiseBuffer.length) {
        const doneBuf = this.noiseBuffer;
        const chCount = this.noiseObservedInputChannels;
        const hadBus = this.noiseHadBus;
        this.noiseBuffer = null;
        this.postOutbound(
          {
            type: 'noiseCheckComplete',
            captured: doneBuf,
            sampleRate: this.sampleRate,
            inputChannelCount: chCount,
            hadInputSignalBus: hadBus,
          },
          [doneBuf.buffer]
        );
      }
      return true;
    }

    const tr = this.activeTrial;
    if (tr) {
      if (tr.emitAudioTimeSec === null) {
        tr.emitAudioTimeSec = audioTimeSec;
      }
      if (inBus.length > 0) {
        tr.hadBus = true;
        if (inBus.length > tr.observedInputChannels) {
          tr.observedInputChannels = inBus.length;
        }
      }

      const startIdx = tr.written;
      // 1) Emit probe strictly on configured output channel (e.g. Ch 0 = Main Out 1/L)
      const outTarget = outBus[tr.outputChannelIndex];
      if (outTarget && startIdx < tr.probe.length) {
        const emitCount = Math.min(blockSize, tr.probe.length - startIdx);
        const g = tr.gain;
        for (let i = 0; i < emitCount; i++) {
          outTarget[i] = tr.probe[startIdx + i] * g;
        }
      }

      // 2) Simultaneously capture return strictly on configured input channel (e.g. Ch 0 = 1 Mic/Line)
      const inCh = inBus[tr.inputChannelIndex];
      const take = Math.min(blockSize, tr.captured.length - startIdx);
      if (take > 0) {
        if (inCh && inCh.length >= take) {
          tr.captured.set(inCh.subarray(0, take), startIdx);
        }
        tr.written += take;
      }

      if (tr.written >= tr.captured.length) {
        const finishedBuf = tr.captured;
        const trialIndex = tr.trialIndex;
        const chCount = tr.observedInputChannels;
        const hadBus = tr.hadBus;
        const emitTime = tr.emitAudioTimeSec ?? audioTimeSec;
        this.activeTrial = null;
        this.postOutbound(
          {
            type: 'trialComplete',
            trialIndex,
            captured: finishedBuf,
            sampleRate: this.sampleRate,
            inputChannelCount: chCount,
            hadInputSignalBus: hadBus,
            emitAudioTimeSec: emitTime,
            finishAudioTimeSec: audioTimeSec + blockSize / this.sampleRate,
          },
          [finishedBuf.buffer]
        );
      }
    }

    return true;
  }
}
