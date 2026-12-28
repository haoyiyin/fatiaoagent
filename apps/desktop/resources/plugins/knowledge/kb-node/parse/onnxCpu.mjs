// Shared ONNX Runtime CPU session options for parser models (whisper, OCR).
// A host may report many logical CPUs while the process has a much smaller CPU
// quota; cap the intra-op pool so ORT does not oversubscribe the quota.
import { availableParallelism } from 'node:os'

export function onnxCpuThreads(cpus = availableParallelism()) {
  const n = Number.isFinite(cpus) ? Math.trunc(cpus) : 1
  return Math.min(4, Math.max(1, n))
}

export function onnxCpuSessionOptions(cpus = availableParallelism()) {
  return {
    graphOptimizationLevel: 'all',
    executionProviders: ['cpu'],
    intraOpNumThreads: onnxCpuThreads(cpus),
  }
}
