// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionDiagnosticsSnapshot } from '../../engine/AudioEngine';
import { PhysicalLoopbackLatencyTester, type PhysicalLoopbackReport } from '../../audio/PhysicalLoopbackLatencyTester';
import { ConnectionDiagnosticDialog } from '../../ui/dialogs/ConnectionDiagnosticDialog';

function createMockDiagnostics(overrides?: {
  noInputs?: boolean;
  monitoringOn?: boolean;
  contextState?: AudioContextState | 'uninitialized';
}): ConnectionDiagnosticsSnapshot {
  const noInputs = overrides?.noInputs ?? false;
  const monitoringOn = overrides?.monitoringOn ?? false;
  const contextState = overrides?.contextState ?? 'running';

  return {
    machineId: 'tascam-246',
    machineName: 'Tascam 246',
    overallStatus: noInputs ? 'yellow' : 'green',
    category: noInputs ? 'no-device' : 'none',
    summaryText: 'Diagnóstico listo',
    actionHint: 'Sin acciones pendientes',
    environment: {
      secureContext: true,
      permissionsPolicyAllowed: true,
      mediaDevicesAvailable: true,
      permissionState: 'granted',
    },
    audioEngine: {
      backend: 'audioworklet',
      contextState,
      deviceSampleRate: 48000,
      projectSampleRate: 48000,
      srcActive: false,
      sampleRateMismatchWarning: null,
      pcmBitDepth: 24,
      error: null,
      status: 'green',
      performanceProfile: 'low-latency',
      performanceInstrumentationEnabled: false,
      performanceStats: null,
      latencyBreakdown: {
        inputLatencyMs: 10,
        outputLatencyMs: 50,
        internalBlockSize: 128,
        internalBlockMs: 2.6667,
        pdcLatencySamples: 0,
        pdcLatencyMs: 0,
        limiterLookaheadSamples: 0,
        limiterLookaheadMs: 0,
        srcLatencySamples: 0,
        srcLatencyMs: 0,
        totalEstimatedMs: 60,
        bufferProfileDecoupledFromSampleRate: true,
        isNativeSampleRate: true,
        audioContextAvailable: contextState !== 'uninitialized',
        deviceSampleRate: 48000,
        sessionSampleRate: 48000,
        backend: 'audioworklet',
        extraBackendBlockMs: 0,
        baseLatencyMs: 10,
        baseLatencyKnown: true,
        hardwareOutputLatencyMs: 40,
        reportedOutputLatencyMs: 40,
        outputLatencySource: 'outputLatency',
        timestampOutputLatencyMs: null,
        reportedCaptureLatencyMs: 10,
        reportedCaptureLatencyKnown: true,
        srcInputLatencyMs: 0,
        srcOutputLatencyMs: 0,
        calibrationOffsetMs: 0,
        residualIoOffsetMs: 0,
        manualTrimMs: 0,
        calibrationMethod: 'none',
        calibratedDeviceId: 'audiobox-go-in',
        hasPhysicalLoopbackMeasurement: false,
        physicalLoopbackMeasurementValid: false,
        latencyMeasurementStatus: 'estimated-api',
        hardwareIoLatencyFullyReported: true,
        measuredRoundTripMs: null,
        measuredAtSampleRate: null,
        measuredOutputDeviceId: null,
        measuredAtIso: null,
        sampleRateChangedSinceMeasurement: false,
        outputDeviceChangedSinceMeasurement: false,
        activeMonitorPlaybackDelaySamples: 0,
        activeMonitorPlaybackDelayMs: 0,
        appliedRecordCompensationMs: 50,
        appliedRecordCompensationSamples: 2400,
        monitoringOneWayMs: 60,
        perInputLatencyMs: [],
        perInputReportedKnown: [],
        perInputAlignmentDelaySamples: [],
        perInputSlotDiagnostics: [],
        requestedLatencyHint: 'interactive',
        appliedLatencyHint: 'interactive',
        latencyHintRebuildPending: false,
      },
    },
    detectedInputs: noInputs
      ? []
      : [
          {
            deviceId: 'audiobox-go-in',
            label: 'PreSonus AudioBox GO',
            groupId: 'grp-1',
            channelCount: 2,
            connected: true,
            isVirtual: false,
            profileName: 'PreSonus AudioBox GO (2×2)',
            confidence: 'high',
          },
        ],
    detectedOutputs: noInputs
      ? []
      : [
          {
            deviceId: 'audiobox-go-out',
            label: 'Speakers (PreSonus AudioBox GO)',
          },
        ],
    hasEnumeratedDevices: !noInputs,
    micConnected: !noInputs,
    availablePhysicalInputs: noInputs ? 0 : 2,
    lastError: null,
    channels: [
      {
        channelIndex: 0,
        channelNumber: 1,
        inputSelect: 'mic-line',
        assignedDeviceId: 'audiobox-go-in',
        assignedDeviceLabel: 'PreSonus AudioBox GO',
        assignedInputChannel: 1,
        assignedInputLabel: '1 Mic/Line',
        availableDeviceChannels: 2,
        streamConnected: !noInputs,
        signalVerified: false,
        liveSignalPeak: 0,
        recArmed: false,
        armedTracks: [],
        monitorEnabled: monitoringOn,
        monitorSource: 'input',
        monitorLevel: monitoringOn ? 0.8 : 0,
        status: noInputs ? 'yellow' : 'green',
        statusText: 'OK',
      },
    ],
    outputs: {
      masterFader: 0.75,
      phonesLevel: 0.5,
      auxReturnGain: 0,
      monitoringMode: 'remix',
      lineOutStatus: 'green',
      lineOutNote: 'OK',
      phonesStatus: 'green',
      phonesNote: 'OK',
      mixdownWavStatus: 'green',
      mixdownWavNote: 'OK',
    },
  };
}

describe('Intervención 02 — UI MEDICIÓN FÍSICA DE LATENCIA en ConnectionDiagnosticDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('muestra SIN CONEXIÓN sin dispositivos y LISTO PARA MEDIR sin emitir impulsos automáticamente', () => {
    const mockMeasure = vi.fn();
    const factory = () =>
      ({
        measure: mockMeasure,
        abort: vi.fn(),
        dispose: vi.fn(),
        isActive: () => false,
      }) as unknown as PhysicalLoopbackLatencyTester;

    const { rerender } = render(
      React.createElement(ConnectionDiagnosticDialog, {
        open: true,
        diagnostics: createMockDiagnostics({ noInputs: true }),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onConnectAudioDevice: vi.fn(),
        physicalLoopbackTesterFactory: factory,
      })
    );

    expect(screen.getByText('MEDICIÓN FÍSICA DE LATENCIA')).toBeTruthy();
    expect(screen.getByTestId('physical-loopback-status-badge').textContent).toBe('SIN CONEXIÓN');
    expect((screen.getByTestId('physical-loopback-start-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(mockMeasure).not.toHaveBeenCalled();

    rerender(
      React.createElement(ConnectionDiagnosticDialog, {
        open: true,
        diagnostics: createMockDiagnostics({ noInputs: false }),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onConnectAudioDevice: vi.fn(),
        physicalLoopbackTesterFactory: factory,
      })
    );

    expect(screen.getByTestId('physical-loopback-status-badge').textContent).toBe('LISTO PARA MEDIR');
    expect((screen.getByTestId('physical-loopback-start-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(mockMeasure).not.toHaveBeenCalled();
  });

  it('bloquea la medición y ofrece desactivar MON si el monitoreo por software de C.A.S.E. está activo', () => {
    const onDisableMon = vi.fn();
    render(
      React.createElement(ConnectionDiagnosticDialog, {
        open: true,
        diagnostics: createMockDiagnostics({ monitoringOn: true, contextState: 'running' }),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onConnectAudioDevice: vi.fn(),
        onDisableExternalSoftwareMonitoring: onDisableMon,
      })
    );

    expect(screen.getByTestId('physical-loopback-safety-alert')).toBeTruthy();
    expect((screen.getByTestId('physical-loopback-start-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('physical-loopback-mute-mon-btn'));
    expect(onDisableMon).toHaveBeenCalledTimes(1);
  });

  it('ejecuta medición física al pulsar el botón, distingue RTL física de APIs del navegador y llama dispose() al cerrar', async () => {
    const disposeMock = vi.fn();
    const abortMock = vi.fn();

    const fakeReport: PhysicalLoopbackReport = {
      status: 'MEDICIÓN COMPLETADA',
      measuredAtIso: '2026-12-17T06:40:00.000Z',
      inputDeviceId: 'audiobox-go-in',
      inputDeviceLabel: 'PreSonus AudioBox GO (2×2)',
      inputChannelIndex: 0,
      outputDeviceId: 'audiobox-go-out',
      outputDeviceLabel: 'Speakers (PreSonus AudioBox GO)',
      outputChannelIndex: 0,
      outputSinkApplied: true,
      outputSinkWarning: null,
      sampleRate: 48000,
      requestedSampleRate: 48000,
      latencyHint: 'interactive',
      executionMode: 'audioworklet',
      apiEstimate: {
        baseLatencyMs: 10,
        outputLatencyMs: 40,
        outputLatencySource: 'outputLatency',
        captureLatencyMs: 11,
        reportedInputSampleRate: 48000,
        reportedAudioContextSampleRate: 48000,
      },
      measurement: {
        valid: true,
        invalidReason: null,
        invalidDetail: null,
        sampleRate: 48000,
        requestedTrials: 5,
        completedTrials: 5,
        validTrials: 5,
        averageRoundTripMs: 18.4,
        averageRoundTripSamples: 883.2,
        minRoundTripMs: 18.1,
        maxRoundTripMs: 18.7,
        variabilitySpreadMs: 0.6,
        variabilityStdDevMs: 0.21,
        symmetricOneWayEstimateMs: 9.2,
        generatorDetectorOffsetSamples: 0,
        generatorDetectorOffsetMs: 0,
        noiseFloorRms: 0.0005,
        noiseFloorPeak: 0.0018,
        trials: Array.from({ length: 5 }, (_, idx) => ({
          trialIndex: idx + 1,
          valid: true,
          invalidReason: null,
          invalidDetail: null,
          roundTripSamples: 883.2,
          roundTripMs: 18.4,
          integerLagSamples: 883,
          fractionalLagSamples: 883.2,
          correlation: 0.992,
          secondaryPeakCorrelation: 0.14,
          peakToSecondaryMargin: 0.852,
          capturePeak: 0.24,
          captureRms: 0.07,
          clipped: false,
          snrDb: 42,
        })),
      },
      error: null,
    };

    const factory = () =>
      ({
        measure: vi.fn(async (opts) => {
          opts?.onProgress?.({
            phase: 'measuring',
            completedTrials: 2,
            totalTrials: 5,
            currentTrialIndex: 3,
          });
          return fakeReport;
        }),
        abort: abortMock,
        dispose: disposeMock,
        isActive: () => false,
      }) as unknown as PhysicalLoopbackLatencyTester;

    const { rerender } = render(
      React.createElement(ConnectionDiagnosticDialog, {
        open: true,
        diagnostics: createMockDiagnostics(),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onConnectAudioDevice: vi.fn(),
        physicalLoopbackTesterFactory: factory,
      })
    );

    fireEvent.click(screen.getByTestId('physical-loopback-start-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('physical-loopback-status-badge').textContent).toBe('MEDICIÓN COMPLETADA');
    });

    expect(screen.getByTestId('physical-loopback-avg-ms').textContent).toBe('18.40 ms');
    expect(screen.getByTestId('physical-loopback-minmax-ms').textContent).toBe('18.10 / 18.70 ms');
    expect(screen.getByTestId('physical-loopback-variability-ms').textContent).toBe('0.60 ms');
    expect(screen.getByTestId('physical-loopback-valid-count').textContent).toBe('5 / 5');
    expect(screen.getByTestId('physical-loopback-symmetric-estimate').textContent).toContain('9.20 ms');
    expect(screen.getByTestId('physical-loopback-api-estimates').textContent).toContain('10.00 ms');
    expect(screen.getByTestId('physical-loopback-api-estimates').textContent).toContain('40.00 ms');
    expect(screen.getByTestId('physical-loopback-start-btn').textContent).toBe('Repetir medición');

    // Cerrar diálogo debe destruir el tester y liberar recursos inmediatamente
    rerender(
      React.createElement(ConnectionDiagnosticDialog, {
        open: false,
        diagnostics: createMockDiagnostics(),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onConnectAudioDevice: vi.fn(),
        physicalLoopbackTesterFactory: factory,
      })
    );
    expect(disposeMock).toHaveBeenCalledTimes(1);
  });
});
