import {
  LoopbackProbeProcessorCore,
  type LoopbackProbeInboundMessage,
} from './loopbackProbeCore';

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}
declare function registerProcessor(name: string, processorCtor: typeof AudioWorkletProcessor): void;
declare const sampleRate: number;
declare const currentTime: number;

class CaseLoopbackProbeWorkletProcessor extends AudioWorkletProcessor {
  private readonly core: LoopbackProbeProcessorCore;

  constructor() {
    super();
    this.core = new LoopbackProbeProcessorCore(sampleRate, (msg, transfer) => {
      if (transfer && transfer.length > 0) {
        this.port.postMessage(msg, transfer);
      } else {
        this.port.postMessage(msg);
      }
    });
    this.port.onmessage = (ev: MessageEvent<LoopbackProbeInboundMessage>) => {
      this.core.handleMessage(ev.data);
    };
  }

  public process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const outBus = outputs[0];
    if (!outBus || outBus.length === 0) {
      return !this.core.isDisposed();
    }
    const blockSize = outBus[0].length;
    const inBus = inputs[0] ?? [];
    const nowSec = typeof currentTime === 'number' && Number.isFinite(currentTime) ? currentTime : 0;
    return this.core.process(inBus, outBus, blockSize, nowSec);
  }
}

registerProcessor('case-loopback-probe-processor', CaseLoopbackProbeWorkletProcessor);
