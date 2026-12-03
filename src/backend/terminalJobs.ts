/** Terminal receipts survive planned replacement; active work is never replayed. */
export const JOB_RETENTION_MS = 24 * 60 * 60 * 1000

export interface TerminalRecord {
  jobId: string
  status: string
  finishedAt?: number
}

export const isTerminal = (job: TerminalRecord): boolean =>
  job.status === "completed" || job.status === "failed"

export const terminalRecords = <T extends TerminalRecord>(jobs: Map<string, T>): T[] =>
  structuredClone([...jobs.values()].filter((job) =>
    isTerminal(job) && job.finishedAt !== undefined &&
    Date.now() - job.finishedAt <= JOB_RETENTION_MS
  ))

export const validateTerminalRecords = (records: unknown): void => {
  if (!Array.isArray(records) || records.some((job) =>
    !job || typeof job !== "object" || typeof job.jobId !== "string" ||
    !job.jobId || !isTerminal(job) || !Number.isFinite(job.finishedAt) ||
    job.finishedAt > Date.now() + 60_000
  )) throw new Error("Invalid terminal job checkpoint")
  if (new Set(records.map((job) => job.jobId)).size !== records.length) {
    throw new Error("Duplicate terminal job receipts")
  }
}

export const restoreTerminalRecords = <T extends TerminalRecord>(jobs: Map<string, T>, records: T[]): void => {
  for (const job of records) {
    if (job.finishedAt !== undefined && Date.now() - job.finishedAt <= JOB_RETENTION_MS) {
      jobs.set(job.jobId, structuredClone(job))
    }
  }
}
