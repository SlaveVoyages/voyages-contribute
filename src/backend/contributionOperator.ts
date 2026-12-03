import express, { NextFunction, Request, RequestHandler, Response } from "express"
import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import { activeImportCount, restoreImportJobs, terminalImportJobs } from "./jobManager"
import { activeApprovalCount, restoreApprovalJobs, terminalApprovalJobs } from "./batchApproveJobs"
import { CheckpointReceipt, CheckpointStore, S3CheckpointStore } from "./operationCheckpoint"

export interface OperatorLatch {
  schemaVersion: 1
  promotionId: string
  generation: string
  closed: boolean
}

export const readOperatorLatch = (file: string): OperatorLatch => {
  const value = JSON.parse(readFileSync(file, "utf8"))
  if (!value || value.schemaVersion !== 1 || typeof value.closed !== "boolean" ||
    typeof value.promotionId !== "string" || !value.promotionId ||
    typeof value.generation !== "string" || !value.generation) {
    throw new Error("Invalid operator latch")
  }
  return value
}

const isPoll = (req: Request): boolean => req.method === "POST" && /^\/publish_poll\/[^/]+\/?$/.test(req.path)
const isWrite = (req: Request): boolean => !["GET", "HEAD", "OPTIONS"].includes(req.method)
type RequestState = { handlerActive: boolean; responseDone: boolean; publication: boolean }

/** The mounted latch is authoritative across pods. An in-memory closure adds
 * a secondary safeguard during shutdown but can never override a closed file. */
export class ContributionOperator {
  private initialized = false
  private locallyClosed = true
  private identity?: OperatorLatch
  private requests = new Map<Request, RequestState>()
  private checkpointReceipt: CheckpointReceipt | null = null
  private checkpointIdentity?: Pick<OperatorLatch, "promotionId" | "generation">
  private checkpointValid = false
  private checkpointing = false
  private mutationSequence = 0

  constructor(
    private readonly latchFile?: string,
    private readonly store?: CheckpointStore,
    private readonly remotePublicationCount: () => Promise<number> = async () => 0
  ) {}

  get enabled(): boolean { return !!this.latchFile }
  get ready(): boolean {
    if (!this.initialized) return false
    try { this.latch(); return true } catch { return false }
  }

  private latch(): OperatorLatch | null {
    return this.latchFile ? readOperatorLatch(this.latchFile) : null
  }

  private matches(latch: OperatorLatch | null, identity: unknown): boolean {
    if (!latch || !identity || typeof identity !== "object") return false
    const other = identity as Partial<OperatorLatch>
    return latch.promotionId === other.promotionId && latch.generation === other.generation
  }

  private closed(): boolean {
    if (!this.initialized || this.locallyClosed) return true
    try {
      const latch = this.latch()
      return !!latch && (latch.closed || !this.matches(latch, this.identity))
    } catch { return true }
  }

  async initialize(): Promise<void> {
    const latch = this.latch()
    if (this.enabled && !this.store) throw new Error("Operator checkpoint storage required")
    const restored = await this.store?.load()
    if (restored) {
      restoreImportJobs(restored.checkpoint.imports)
      restoreApprovalJobs(restored.checkpoint.approvals)
      this.checkpointReceipt = restored.receipt
      this.checkpointIdentity = restored.checkpoint
      this.checkpointValid = !latch || this.matches(latch, restored.checkpoint)
    }
    this.identity = latch ?? undefined
    this.locallyClosed = latch?.closed ?? false
    this.initialized = true
  }

  /** Install before JSON parsing, authentication, multipart handling or routers. */
  readonly guard: RequestHandler = (req, res, next) => {
    if (!isWrite(req)) { next(); return }
    if (!isPoll(req) && this.closed()) { this.unavailable(res); return }
    this.mutationSequence++
    this.checkpointValid = false
    const state = { handlerActive: false, responseDone: false, publication: req.path === "/publish" || isPoll(req) }
    this.requests.set(req, state)
    const finished = () => {
      state.responseDone = true
      if (!state.handlerActive) this.requests.delete(req)
    }
    res.once("finish", finished)
    res.once("close", finished)
    next()
  }

  private unavailable(res: Response): void {
    res.setHeader("Retry-After", "30")
    res.status(503).json({ error: "Contributions are temporarily read-only for maintenance" })
  }

  /** Track actual handler lifetime, including cleanup after response and clients
   * disconnecting while a DB request is still running. */
  track(handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
    return async (req, res, next) => {
      let state = this.requests.get(req)
      if (!state && !isPoll(req) && this.closed()) {
        if (req.file?.path) await fs.unlink(req.file.path).catch(() => {})
        if (!res.destroyed) this.unavailable(res)
        return
      }
      state ??= { handlerActive: false, responseDone: res.writableEnded || res.destroyed, publication: req.path === "/publish" || isPoll(req) }
      state.handlerActive = true
      this.requests.set(req, state)
      this.mutationSequence++
      this.checkpointValid = false
      try { await handler(req, res, next) }
      catch (error) { next(error) }
      finally {
        state.handlerActive = false
        if (state.responseDone) this.requests.delete(req)
      }
    }
  }

  async status() {
    let latch: OperatorLatch | null = null
    let latchError = false
    try { latch = this.latch() } catch { latchError = true }
    const remote = await this.remotePublicationCount()
    if (!Number.isSafeInteger(remote) || remote < 0) throw new Error("Invalid publication drain status")
    return {
      latch,
      closed: this.closed(),
      ready: this.ready && !latchError,
      activeImports: activeImportCount(),
      activeApprovals: activeApprovalCount(),
      activeWrites: this.requests.size,
      activePublications: remote + [...this.requests.values()].filter((request) => request.publication).length,
      publicationWorkersVerified: this.enabled,
      checkpointReady: this.checkpointValid && !this.checkpointing && this.matches(latch, this.checkpointIdentity),
      checkpoint: this.checkpointReceipt
    }
  }

  quiesce(identity: unknown): void {
    const latch = this.latch()
    if (!latch?.closed || !this.matches(latch, identity)) throw new Error("Closed latch identity does not match")
    this.identity = latch
    this.locallyClosed = true
  }

  async checkpoint(identity: unknown): Promise<CheckpointReceipt> {
    return this.persistCheckpoint(identity, false)
  }

  private async persistCheckpoint(identity: unknown, shutdown: boolean): Promise<CheckpointReceipt> {
    const latch = this.latch()
    if (!latch || (!latch.closed && !shutdown) || !this.matches(latch, identity) || !this.closed() || !this.store) {
      throw new Error("Checkpoint requires the matching closed latch")
    }
    if (this.checkpointing) throw new Error("Checkpoint already in progress")
    this.checkpointing = true
    this.checkpointValid = false
    try {
      const sequence = this.mutationSequence
      const status = await this.status()
      if (status.activeImports || status.activeApprovals || status.activeWrites || status.activePublications) {
        throw new Error("Contribution operations have not drained")
      }
      const receipt = await this.store.save({
        schemaVersion: 1, promotionId: latch.promotionId, generation: latch.generation,
        savedAt: Date.now(), imports: terminalImportJobs(), approvals: terminalApprovalJobs()
      })
      if (sequence !== this.mutationSequence) throw new Error("A publication poll overlapped the checkpoint; retry after it drains")
      this.checkpointReceipt = receipt
      this.checkpointIdentity = latch
      this.checkpointValid = true
      return receipt
    } finally { this.checkpointing = false }
  }

  reopen(identity: unknown): void {
    const latch = this.latch()
    if (!this.initialized || !latch || latch.closed || !this.matches(latch, identity) ||
      !this.matches(latch, this.identity) || !this.matches(latch, this.checkpointIdentity) || !this.checkpointValid || this.checkpointing) {
      throw new Error("Reopening requires the matching open latch and restored checkpoint")
    }
    this.locallyClosed = false
  }

  async drainForShutdown(timeoutMs = 120_000): Promise<void> {
    this.locallyClosed = true
    const deadline = Date.now() + timeoutMs
    while (true) {
      const status = await this.status()
      if (!status.activeImports && !status.activeApprovals && !status.activeWrites && !status.activePublications) break
      if (Date.now() >= deadline) throw new Error("Timed out draining contribution operations")
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const latch = this.latch()
    // Keep the controller's exact receipt across an explicit checkpoint and
    // restart. A poll/write invalidates it; a new generation needs a new save.
    // Routine SIGTERM still preserves receipts without editing the latch.
    const reusable = this.checkpointValid && this.checkpointReceipt && !this.checkpointing &&
      this.matches(latch, this.checkpointIdentity)
    if (latch && !reusable) await this.persistCheckpoint(latch, true)
  }
}

export const createContributionOperator = (env: NodeJS.ProcessEnv, remotePublicationCount: () => Promise<number>): ContributionOperator => {
  const names = ["CONTRIB_OPERATOR_TOKEN", "CONTRIB_OPERATOR_LATCH_FILE", "CONTRIB_OPERATIONS_BUCKET", "CONTRIB_OPERATIONS_PREFIX"] as const
  if (names.some((name) => env[name]) && names.some((name) => !env[name])) {
    throw new Error("Contribution operator token, latch and operations storage must be configured together")
  }
  if (!env.CONTRIB_OPERATOR_LATCH_FILE) return new ContributionOperator()
  if (!/^[A-Za-z0-9._~+/-]{32,}=*$/.test(env.CONTRIB_OPERATOR_TOKEN!)) throw new Error("Invalid contribution operator token")
  return new ContributionOperator(env.CONTRIB_OPERATOR_LATCH_FILE,
    new S3CheckpointStore(env.CONTRIB_OPERATIONS_BUCKET!, env.CONTRIB_OPERATIONS_PREFIX!), remotePublicationCount)
}

/** The operator API is deliberately not mounted on the public application. */
export const operatorApp = (operator: ContributionOperator, token: string) => {
  const app = express()
  app.use((req, res, next) => {
    const actual = Buffer.from(req.headers.authorization ?? "")
    const expected = Buffer.from(`Bearer ${token}`)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.status(401).json({ error: "Operator authorization required" }); return
    }
    next()
  })
  app.use(express.json({ limit: "4kb" }))
  app.get("/status", async (_req, res) => {
    try { res.json(await operator.status()) }
    catch { res.status(503).json({ error: "Operator status unavailable" }) }
  })
  for (const action of ["quiesce", "checkpoint", "reopen"] as const) {
    app.post(`/${action}`, async (req, res) => {
      try {
        const receipt = await operator[action](req.body)
        res.json({ ...(await operator.status()), ...(receipt ? { checkpoint: receipt } : {}) })
      } catch { res.status(409).json({ error: `Operator ${action} preconditions not met` }) }
    })
  }
  return app
}
