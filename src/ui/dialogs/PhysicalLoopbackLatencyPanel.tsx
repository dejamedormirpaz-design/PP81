import React from 'react';
import {
  type PhysicalLoopbackReport,
  type PhysicalLoopbackProgress,
  type PhysicalLoopbackStatus,
  PhysicalLoopbackLatencyTester,
} from '../../audio/PhysicalLoopbackLatencyTester';
import type { ConnectionDiagnosticsSnapshot } from '../../engine/AudioEngine';

export interface PhysicalLoopbackLatencyPanelProps {
  diagnostics: ConnectionDiagnosticsSnapshot;
  isTransportBusy?: boolean;
  onDisableExternalSoftwareMonitoring?: () => void;
  testerFactory?: () => PhysicalLoopbackLatencyTester;
}

function pickPreferredAudioBoxOrFirst<T extends { deviceId: string; label: string }>(
  devices: readonly T[],
  fallbackId = 'default'
): T | undefined {
  const audioBox = devices.find(
    (d) =>
      d.deviceId !== 'default' &&
      /audiobox|presonus/i.test(d.label)
  );
  if (audioBox) return audioBox;
  const nonDefault = devices.find((d) => d.deviceId !== 'default' && d.deviceId !== '');
  if (nonDefault) return nonDefault;
  return devices.find((d) => d.deviceId === fallbackId) ?? devices[0];
}

function getStatusPillStyle(status: PhysicalLoopbackStatus): {
  bg: string;
  ink: string;
  border: string;
} {
  switch (status) {
    case 'MEDICIÓN COMPLETADA':
      return {
        bg: 'var(--case-ok)',
        ink: 'var(--case-ok-ink)',
        border: 'var(--case-ok)',
      };
    case 'MEDICIÓN INVÁLIDA':
      return {
        bg: 'var(--case-danger)',
        ink: 'var(--case-danger-ink)',
        border: 'var(--case-danger)',
      };
    case 'MIDIENDO':
    case 'LISTO PARA MEDIR':
      return {
        bg: 'var(--case-accent-2)',
        ink: 'var(--case-accent-2-ink)',
        border: 'var(--case-accent-2)',
      };
    case 'SIN CONEXIÓN':
    default:
      return {
        bg: 'var(--case-panel)',
        ink: 'var(--case-ink-muted)',
        border: 'var(--case-border-muted)',
      };
  }
}

export const PhysicalLoopbackLatencyPanel: React.FC<PhysicalLoopbackLatencyPanelProps> = ({
  diagnostics,
  isTransportBusy = false,
  onDisableExternalSoftwareMonitoring,
  testerFactory,
}) => {
  const physicalInputs = React.useMemo(
    () => diagnostics.detectedInputs.filter((d) => !d.isVirtual),
    [diagnostics.detectedInputs]
  );
  const outputs = diagnostics.detectedOutputs;

  const preferredInput = React.useMemo(
    () => pickPreferredAudioBoxOrFirst(physicalInputs),
    [physicalInputs]
  );
  const preferredOutput = React.useMemo(
    () => pickPreferredAudioBoxOrFirst(outputs),
    [outputs]
  );

  const [selectedInputId, setSelectedInputId] = React.useState<string>(
    () => preferredInput?.deviceId ?? 'default'
  );
  const [selectedInputChannel, setSelectedInputChannel] = React.useState<number>(0);
  const [selectedOutputId, setSelectedOutputId] = React.useState<string>(
    () => preferredOutput?.deviceId ?? 'default'
  );
  const [selectedSampleRate, setSelectedSampleRate] = React.useState<number>(() =>
    diagnostics.audioEngine.deviceSampleRate === 44100 ? 44100 : 48000
  );
  const [outputGain, setOutputGain] = React.useState<number>(0.35);
  const [progress, setProgress] = React.useState<PhysicalLoopbackProgress | null>(null);
  const [isMeasuring, setIsMeasuring] = React.useState(false);
  const [report, setReport] = React.useState<PhysicalLoopbackReport | null>(null);

  const testerRef = React.useRef<PhysicalLoopbackLatencyTester | null>(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testerRef.current?.dispose();
      testerRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    if (
      physicalInputs.length > 0 &&
      !physicalInputs.some((d) => d.deviceId === selectedInputId)
    ) {
      setSelectedInputId(preferredInput?.deviceId ?? physicalInputs[0].deviceId);
    }
  }, [physicalInputs, preferredInput, selectedInputId]);

  React.useEffect(() => {
    if (
      outputs.length > 0 &&
      selectedOutputId === 'default' &&
      preferredOutput &&
      preferredOutput.deviceId !== 'default'
    ) {
      setSelectedOutputId(preferredOutput.deviceId);
    }
  }, [outputs, preferredOutput, selectedOutputId]);

  const canAttemptConnection =
    diagnostics.environment.mediaDevicesAvailable &&
    diagnostics.environment.permissionState !== 'denied' &&
    physicalInputs.length > 0;

  const activeSoftwareMonitorChannels = React.useMemo(
    () =>
      diagnostics.channels.filter(
        (ch) =>
          ch.monitorEnabled &&
          ch.monitorLevel > 0.005 &&
          ch.inputSelect !== 'off' &&
          ch.inputSelect !== 'tape'
      ),
    [diagnostics.channels]
  );

  const hasRiskyLiveSoftwareMonitoring =
    diagnostics.audioEngine.contextState === 'running' &&
    activeSoftwareMonitorChannels.length > 0;

  const status: PhysicalLoopbackStatus = React.useMemo(() => {
    if (isMeasuring) return 'MIDIENDO';
    if (!canAttemptConnection) return 'SIN CONEXIÓN';
    if (report) return report.status;
    return 'LISTO PARA MEDIR';
  }, [canAttemptConnection, isMeasuring, report]);

  const selectedInputObj =
    physicalInputs.find((d) => d.deviceId === selectedInputId) ?? preferredInput;
  const selectedOutputObj =
    outputs.find((d) => d.deviceId === selectedOutputId) ?? preferredOutput;

  const resolvedInputLabel =
    selectedInputObj?.profileName ??
    selectedInputObj?.label ??
    'Entrada predeterminada del navegador';
  const resolvedOutputLabel =
    selectedOutputObj?.label ?? 'Salida predeterminada del navegador';

  const handleStartMeasurement = async () => {
    if (isMeasuring || !canAttemptConnection || isTransportBusy || hasRiskyLiveSoftwareMonitoring) {
      return;
    }

    testerRef.current?.dispose();
    const tester = testerFactory ? testerFactory() : new PhysicalLoopbackLatencyTester();
    testerRef.current = tester;

    setIsMeasuring(true);
    setReport(null);
    setProgress({
      phase: 'initializing',
      completedTrials: 0,
      totalTrials: 5,
      currentTrialIndex: 0,
    });

    try {
      const result = await tester.measure({
        inputDeviceId: selectedInputObj?.deviceId ?? selectedInputId,
        inputDeviceLabel: resolvedInputLabel,
        inputChannelIndex: selectedInputChannel,
        outputDeviceId: selectedOutputObj?.deviceId ?? selectedOutputId,
        outputDeviceLabel: resolvedOutputLabel,
        outputChannelIndex: 0,
        sampleRate: selectedSampleRate,
        latencyHint: 'interactive',
        trialCount: 5,
        outputGain,
        onProgress: (p) => {
          if (mountedRef.current) {
            setProgress(p);
          }
        },
      });
      if (mountedRef.current) {
        setReport(result);
      }
    } finally {
      if (mountedRef.current) {
        setIsMeasuring(false);
      }
    }
  };

  const handleCancelMeasurement = () => {
    testerRef.current?.abort();
  };

  const pillStyle = getStatusPillStyle(status);

  return (
    <section
      data-testid="physical-loopback-section"
      className="mt-3 case-panel p-3 flex flex-col gap-2.5 text-xs"
      aria-labelledby="physical-loopback-title"
    >
      {/* Header & Exact State Badge */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id="physical-loopback-title" className="text-xs font-display font-bold tracking-wide">
            MEDICIÓN FÍSICA DE LATENCIA
          </h3>
          <p style={{ color: 'var(--case-ink-muted)' }} className="text-[10.5px] font-mono">
            Instrumento aislado de loopback físico por cable (Main Out 1/L → Entrada 1 Mic/Line · 5 tomas consecutivas · 0 efecto sobre DSP o monitoreo de C.A.S.E.).
          </p>
        </div>
        <span
          data-testid="physical-loopback-status-badge"
          style={{
            backgroundColor: pillStyle.bg,
            color: pillStyle.ink,
            borderColor: pillStyle.border,
          }}
          className="px-2 py-0.5 text-[10px] font-mono font-bold rounded-[2px] border shrink-0"
        >
          {status}
        </span>
      </div>

      {/* Physical Connection & Safety Checklist */}
      <div
        style={{ borderColor: 'var(--case-border-muted)' }}
        className="case-panel-soft p-2.5 border flex flex-col gap-1 text-[10.5px]"
      >
        <div className="font-mono font-bold text-[10px] uppercase">
          Guía rápida de cableado y seguridad anti-realimentación (PreSonus AudioBox GO)
        </div>
        <ol
          style={{ color: 'var(--case-ink-muted)' }}
          className="list-decimal pl-4 flex flex-col gap-0.5 font-mono text-[10px]"
        >
          <li>
            Conectá un cable mono TS de 6,35 mm desde <strong>Main Out 1/L</strong> hacia{' '}
            <strong>Entrada 1 (Mic/Line)</strong> de la AudioBox GO.
          </li>
          <li>
            Colocá la perilla física <strong>MIX</strong> de la AudioBox GO al{' '}
            <strong>100% en Playback</strong> (evita realimentación directa analógica).
          </li>
          <li>
            Ajustá <strong>GAIN (Ch 1)</strong> y <strong>MAIN</strong> en nivel moderado (~30–40%) y bajá auriculares/monitores.
          </li>
          <li>
            Dejá C.A.S.E. detenido y canales con <strong>MON OFF</strong>; la sonda nunca rutea la entrada hacia la salida y libera micrófono y AudioContext al finalizar o cerrar.
          </li>
        </ol>
      </div>

      {/* Safety Warnings for active transport / active software monitoring */}
      {(isTransportBusy || hasRiskyLiveSoftwareMonitoring) && (
        <div
          role="alert"
          data-testid="physical-loopback-safety-alert"
          style={{
            borderColor: 'var(--case-danger)',
            backgroundColor: 'var(--case-panel-2)',
          }}
          className="p-2 border rounded-[3px] flex flex-wrap items-center justify-between gap-2 text-[10.5px] font-mono"
        >
          <span style={{ color: 'var(--case-danger)' }} className="font-bold">
            {isTransportBusy
              ? 'Transporte de C.A.S.E. activo: detené la reproducción o grabación antes de medir loopback físico.'
              : `Monitoreo por software activo en C.A.S.E. (CH ${activeSoftwareMonitorChannels.map((c) => c.channelNumber).join(', ')}): apagá MON para evitar realimentación al conectar el cable.`}
          </span>
          {hasRiskyLiveSoftwareMonitoring && onDisableExternalSoftwareMonitoring && (
            <button
              type="button"
              data-testid="physical-loopback-mute-mon-btn"
              onClick={onDisableExternalSoftwareMonitoring}
              className="case-drawn-btn px-2 py-0.5 text-[10px] font-mono font-bold cursor-pointer"
            >
              Desactivar MON en C.A.S.E.
            </button>
          )}
        </div>
      )}

      {/* Device & Measurement Configuration Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 font-mono text-[10px]">
        <label className="flex flex-col gap-1">
          <span style={{ color: 'var(--case-ink-muted)' }}>DISPOSITIVO DE ENTRADA</span>
          <select
            aria-label="Dispositivo de entrada loopback"
            data-testid="physical-loopback-input-select"
            disabled={isMeasuring || physicalInputs.length === 0}
            value={selectedInputId}
            onChange={(e) => setSelectedInputId(e.target.value)}
            className="px-1.5 py-1 rounded-[2px] border border-[var(--case-border-muted)] bg-[var(--case-panel)] text-[10.5px]"
          >
            {physicalInputs.length > 0 ? (
              physicalInputs.map((dev) => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.profileName ? `${dev.profileName} (${dev.label})` : dev.label}
                </option>
              ))
            ) : (
              <option value="default">Sin entrada detectada</option>
            )}
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span style={{ color: 'var(--case-ink-muted)' }}>CANAL FÍSICO ENTRADA</span>
          <select
            aria-label="Canal físico de entrada loopback"
            data-testid="physical-loopback-input-ch-select"
            disabled={isMeasuring}
            value={selectedInputChannel}
            onChange={(e) => setSelectedInputChannel(Number(e.target.value))}
            className="px-1.5 py-1 rounded-[2px] border border-[var(--case-border-muted)] bg-[var(--case-panel)] text-[10.5px]"
          >
            <option value={0}>Canal 1 (1 Mic/Line · Ch0)</option>
            <option value={1}>Canal 2 (2 Line/Inst · Ch1)</option>
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span style={{ color: 'var(--case-ink-muted)' }}>DISPOSITIVO DE SALIDA</span>
          <select
            aria-label="Dispositivo de salida loopback"
            data-testid="physical-loopback-output-select"
            disabled={isMeasuring}
            value={selectedOutputId}
            onChange={(e) => setSelectedOutputId(e.target.value)}
            className="px-1.5 py-1 rounded-[2px] border border-[var(--case-border-muted)] bg-[var(--case-panel)] text-[10.5px]"
          >
            {outputs.length > 0 ? (
              outputs.map((dev) => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.label}
                </option>
              ))
            ) : (
              <option value="default">Salida predeterminada de Windows / Edge</option>
            )}
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span style={{ color: 'var(--case-ink-muted)' }}>FRECUENCIA / PERFIL</span>
          <select
            aria-label="Frecuencia de muestreo loopback"
            data-testid="physical-loopback-rate-select"
            disabled={isMeasuring}
            value={selectedSampleRate}
            onChange={(e) => setSelectedSampleRate(Number(e.target.value))}
            className="px-1.5 py-1 rounded-[2px] border border-[var(--case-border-muted)] bg-[var(--case-panel)] text-[10.5px]"
          >
            <option value={48000}>48000 Hz · LOW LATENCY</option>
            <option value={44100}>44100 Hz · LOW LATENCY</option>
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span style={{ color: 'var(--case-ink-muted)' }}>NIVEL DE IMPULSO</span>
          <select
            aria-label="Nivel de emisión de prueba"
            data-testid="physical-loopback-gain-select"
            disabled={isMeasuring}
            value={outputGain}
            onChange={(e) => setOutputGain(Number(e.target.value))}
            className="px-1.5 py-1 rounded-[2px] border border-[var(--case-border-muted)] bg-[var(--case-panel)] text-[10.5px]"
          >
            <option value={0.2}>Suave (-14 dBFS · 0.20)</option>
            <option value={0.35}>Estándar (-9 dBFS · 0.35)</option>
            <option value={0.55}>Alto (-5 dBFS · 0.55)</option>
          </select>
        </label>
      </div>

      {/* Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div style={{ color: 'var(--case-ink-muted)' }} className="font-mono text-[10px]">
          Entrada: <strong style={{ color: 'var(--case-ink)' }}>{resolvedInputLabel}</strong> · Salida:{' '}
          <strong style={{ color: 'var(--case-ink)' }}>{resolvedOutputLabel}</strong> · Frecuencia obj.:{' '}
          <strong style={{ color: 'var(--case-ink)' }}>{selectedSampleRate} Hz</strong>
          {isMeasuring && progress && (
            <span style={{ color: 'var(--case-accent-2)' }} className="ml-2 font-bold">
              {progress.phase === 'noise-check'
                ? 'Verificando piso de ruido previo...'
                : progress.phase === 'measuring'
                  ? `Midiendo toma ${Math.min(progress.totalTrials, Math.max(1, progress.currentTrialIndex))} de ${progress.totalTrials} (completadas ${progress.completedTrials}/${progress.totalTrials})...`
                  : 'Inicializando dispositivo...'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isMeasuring ? (
            <button
              type="button"
              data-testid="physical-loopback-cancel-btn"
              onClick={handleCancelMeasurement}
              className="case-drawn-btn px-3 py-1 text-[10.5px] font-mono font-bold cursor-pointer"
            >
              Cancelar medición
            </button>
          ) : (
            <button
              type="button"
              data-testid="physical-loopback-start-btn"
              disabled={!canAttemptConnection || isTransportBusy || hasRiskyLiveSoftwareMonitoring}
              onClick={() => void handleStartMeasurement()}
              className="case-drawn-btn-accent px-3 py-1 text-[10.5px] font-mono font-bold cursor-pointer disabled:opacity-50"
            >
              {report ? 'Repetir medición' : 'Iniciar medición física'}
            </button>
          )}
        </div>
      </div>

      {/* Results: Strictly separated into (A) Physical RTL Measurement, (B) I/O Component Clarification, (C) Browser API Estimates */}
      {report && (
        <div
          data-testid="physical-loopback-results"
          style={{ borderColor: 'var(--case-border-muted)' }}
          className="pt-2 border-t flex flex-col gap-2"
        >
          {report.outputSinkWarning && (
            <div
              data-testid="physical-loopback-sink-warning"
              style={{ borderColor: 'var(--case-accent-2)', color: 'var(--case-ink)' }}
              className="case-panel-soft p-2 border font-mono text-[10px]"
            >
              <strong>Aviso setSinkId:</strong> {report.outputSinkWarning}
            </div>
          )}

          {report.error && (
            <div
              data-testid="physical-loopback-error"
              style={{ borderColor: 'var(--case-danger)', color: 'var(--case-danger)' }}
              className="case-panel-soft p-2 border font-mono text-[10.5px] font-bold"
            >
              {report.error}
            </div>
          )}

          {/* Block A: Measured Physical Loopback Latency */}
          <div className="case-panel-soft p-2.5 border border-[var(--case-border-muted)] flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-bold uppercase">
                A. Medición Física Real por Loopback (AudioBox GO / Cable TS)
              </span>
              <span style={{ color: 'var(--case-ink-muted)' }} className="font-mono text-[9.5px] tabular-nums">
                Modo: {report.executionMode === 'audioworklet' ? 'AudioWorklet lockstep' : 'ScriptProcessor fallback'} ·{' '}
                {report.sampleRate} Hz (solicitado {report.requestedSampleRate} Hz) ·{' '}
                {report.outputSinkApplied ? 'setSinkId aplicado' : 'salida predeterminada SO'}
              </span>
            </div>

            {report.measurement ? (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2 font-mono text-[10.5px] tabular-nums">
                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      RTL FÍSICA PROMEDIO
                    </div>
                    <div data-testid="physical-loopback-avg-ms" className="font-bold text-xs">
                      {report.measurement.averageRoundTripMs !== null
                        ? `${report.measurement.averageRoundTripMs.toFixed(2)} ms`
                        : 'Inválida'}
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      {report.measurement.averageRoundTripSamples !== null
                        ? `${report.measurement.averageRoundTripSamples.toFixed(1)} smp`
                        : '—'}
                    </div>
                  </div>

                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      MÍNIMA / MÁXIMA
                    </div>
                    <div data-testid="physical-loopback-minmax-ms" className="font-bold">
                      {report.measurement.minRoundTripMs !== null &&
                      report.measurement.maxRoundTripMs !== null
                        ? `${report.measurement.minRoundTripMs.toFixed(2)} / ${report.measurement.maxRoundTripMs.toFixed(2)} ms`
                        : '—'}
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      Rango real medido
                    </div>
                  </div>

                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      VARIABILIDAD (JITTER)
                    </div>
                    <div data-testid="physical-loopback-variability-ms" className="font-bold">
                      {report.measurement.variabilitySpreadMs !== null
                        ? `${report.measurement.variabilitySpreadMs.toFixed(2)} ms`
                        : '—'}
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      {report.measurement.variabilityStdDevMs !== null
                        ? `σ = ${report.measurement.variabilityStdDevMs.toFixed(2)} ms`
                        : '—'}
                    </div>
                  </div>

                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      MEDICIONES VÁLIDAS
                    </div>
                    <div data-testid="physical-loopback-valid-count" className="font-bold">
                      {report.measurement.validTrials} / {report.measurement.requestedTrials}
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      Completadas: {report.measurement.completedTrials}
                    </div>
                  </div>

                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      RETARDO GEN./DETECTOR
                    </div>
                    <div className="font-bold">
                      {report.measurement.generatorDetectorOffsetMs.toFixed(2)} ms
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      {report.measurement.generatorDetectorOffsetSamples} smp descontados
                    </div>
                  </div>

                  <div className="case-panel p-2">
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      PISO DE RUIDO PREVIO
                    </div>
                    <div className="font-bold">
                      RMS {report.measurement.noiseFloorRms.toFixed(4)}
                    </div>
                    <div style={{ color: 'var(--case-ink-muted)' }} className="text-[9px]">
                      Pico {report.measurement.noiseFloorPeak.toFixed(4)}
                    </div>
                  </div>
                </div>

                {/* Per-trial log */}
                {report.measurement.trials.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-5 gap-1.5 font-mono text-[9.5px] tabular-nums">
                    {report.measurement.trials.map((t) => (
                      <div
                        key={t.trialIndex}
                        style={{
                          borderColor: t.valid ? 'var(--case-ok)' : 'var(--case-danger)',
                        }}
                        className="case-panel p-1.5 border rounded-[2px]"
                      >
                        <div className="flex items-center justify-between font-bold">
                          <span>Toma #{t.trialIndex}</span>
                          <span style={{ color: t.valid ? 'var(--case-ok)' : 'var(--case-danger)' }}>
                            {t.valid ? `${t.roundTripMs.toFixed(2)} ms` : 'INVÁLIDA'}
                          </span>
                        </div>
                        <div style={{ color: 'var(--case-ink-muted)' }}>
                          r={t.correlation.toFixed(3)} · pico={t.capturePeak.toFixed(3)}
                        </div>
                        {t.invalidDetail && (
                          <div style={{ color: 'var(--case-danger)' }} className="truncate" title={t.invalidDetail}>
                            {t.invalidDetail}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div style={{ color: 'var(--case-ink-muted)' }} className="font-mono text-[10px]">
                La medición no alcanzó a completar las tomas válidas.
              </div>
            )}
          </div>

          {/* Block B & C: Honest separation between Physical RTL, Unseparable I/O Symmetry Estimate, and Browser API Estimates */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono text-[10px]">
            <div className="case-panel-soft p-2 border border-[var(--case-border-muted)] flex flex-col gap-1">
              <div className="font-bold uppercase text-[9.5px]">
                B. Salida vs Entrada (Aclaración Metodológica)
              </div>
              <p style={{ color: 'var(--case-ink-muted)' }}>
                Un único loopback físico mide exclusivamente la latencia total combinada de ida y vuelta (DAC + cable + ADC + buffers). No mide salida y entrada por separado.
              </p>
              <div className="tabular-nums">
                Estimación simétrica opcional (NO medida, RTL / 2):{' '}
                <strong data-testid="physical-loopback-symmetric-estimate">
                  {report.measurement?.symmetricOneWayEstimateMs !== null &&
                  report.measurement?.symmetricOneWayEstimateMs !== undefined
                    ? `~${report.measurement.symmetricOneWayEstimateMs.toFixed(2)} ms (asumiendo simetría I/O)`
                    : 'No disponible'}
                </strong>
              </div>
            </div>

            <div
              data-testid="physical-loopback-api-estimates"
              className="case-panel-soft p-2 border border-[var(--case-border-muted)] flex flex-col gap-1 tabular-nums"
            >
              <div className="font-bold uppercase text-[9.5px]">
                C. Estimaciones Reportadas por APIs del Navegador (Referencia, NO medición física)
              </div>
              <div>
                AudioContext.baseLatency:{' '}
                <strong>
                  {report.apiEstimate.baseLatencyMs !== null
                    ? `${report.apiEstimate.baseLatencyMs.toFixed(2)} ms`
                    : 'No reportado'}
                </strong>
              </div>
              <div>
                AudioContext.outputLatency ({report.apiEstimate.outputLatencySource}):{' '}
                <strong>
                  {report.apiEstimate.outputLatencyMs !== null
                    ? `${report.apiEstimate.outputLatencyMs.toFixed(2)} ms`
                    : 'No reportado'}
                </strong>
              </div>
              <div>
                MediaStreamTrack.getSettings().latency:{' '}
                <strong>
                  {report.apiEstimate.captureLatencyMs !== null
                    ? `${report.apiEstimate.captureLatencyMs.toFixed(2)} ms`
                    : 'No reportado'}
                </strong>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
