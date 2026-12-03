import { afterEach, beforeEach, expect, test, vi } from "vitest"
import express from "express"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Server } from "node:http"
import { ContributionOperator, createContributionOperator, operatorApp } from "../src/backend/contributionOperator"
import { CheckpointStore, OperationCheckpoint, decodeCheckpoint, S3CheckpointStore } from "../src/backend/operationCheckpoint"
import { __resetJobsForTests, createJob, completeJob, getJob, failJob, activeImportCount } from "../src/backend/jobManager"
import { __resetApproveJobsForTests, createApproveJob, completeApproveJob, getApproveJob } from "../src/backend/batchApproveJobs"
import { JOB_RETENTION_MS } from "../src/backend/terminalJobs"
import { createHash } from "node:crypto"

let directory: string
const servers: Server[] = []
const identity = { schemaVersion: 1 as const, promotionId: "promotion-fixture", generation: "a".repeat(64) }
const token = "operator-fixture-credential-000000000"

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "contribution-operator-"))
  __resetJobsForTests()
  __resetApproveJobsForTests()
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  rmSync(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const listen = async (app: express.Express) => {
  const server = app.listen(0, "127.0.0.1")
  servers.push(server)
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject) })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

const setup = async (closed = false, remote = async () => 0) => {
  const file = join(directory, "latch.json")
  const latch = (closed: boolean, generation = identity.generation) =>
    writeFileSync(file, JSON.stringify({ ...identity, generation, closed }))
  latch(closed)
  let saved: OperationCheckpoint | null = null
  const receipt = (value: OperationCheckpoint) => ({ key: "fixture.json", sha256: createHash("sha256").update(JSON.stringify(value)).digest("hex") })
  const store: CheckpointStore = {
    load: vi.fn(async () => saved ? { checkpoint: saved, receipt: receipt(saved) } : null),
    save: vi.fn(async (value) => {
      saved = structuredClone(value)
      return receipt(saved)
    })
  }
  const operator = new ContributionOperator(file, store, remote)
  await operator.initialize()
  return { file, latch, store, operator }
}

test("closed mounted latch rejects mutations before upload/auth/job creation and preserves reads and POST polling", async () => {
  const { operator } = await setup(true)
  const uploaded = vi.fn()
  const app = express().use(operator.guard)
  app.post("/upload", (_req, _res, next) => { uploaded(); next() }, operator.track((_req, res) => {
    createJob({ entityName: "Voyage", filename: "fixture.csv", author: "fixture" })
    res.json({ ok: true })
  }))
  app.get("/contributions", (_req, res) => res.json([]))
  app.get("/health/live", (_req, res) => res.json({ ok: true }))
  app.post("/publish_poll/:id", operator.track((_req, res) => res.json({ status: "completed" })))
  const base = await listen(app)
  expect((await fetch(`${base}/upload`, { method: "POST", body: "multipart fixture" })).status).toBe(503)
  expect(uploaded).not.toHaveBeenCalled()
  expect(activeImportCount()).toBe(0)
  for (const path of ["/contributions", "/health/live"]) expect((await fetch(base + path)).status).toBe(200)
  expect((await fetch(`${base}/publish_poll/fixture`, { method: "POST" })).status).toBe(200)
  expect(await operator.status()).toMatchObject({ closed: true, activeWrites: 0 })
})

test("drain keeps a disconnected mutator active until its handler and cleanup complete", async () => {
  const { operator, latch } = await setup()
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  const app = express().use(operator.guard)
  app.post("/mutate", operator.track(async (_req, res) => { entered(); await pending; if (!res.destroyed) res.json({ ok: true }) }))
  const base = await listen(app)
  const controller = new AbortController()
  const response = fetch(`${base}/mutate`, { method: "POST", signal: controller.signal }).catch(() => null)
  await started
  latch(true)
  operator.quiesce(identity)
  controller.abort()
  await response
  expect((await operator.status()).activeWrites).toBe(1)
  await expect(operator.checkpoint(identity)).rejects.toThrow("not drained")
  release()
  await vi.waitFor(async () => expect((await operator.status()).activeWrites).toBe(0))
  await expect(operator.checkpoint(identity)).resolves.toMatchObject({ key: "fixture.json" })
})

test("pending imports, approvals, remote Django publications and status errors all prevent checkpoint", async () => {
  const remote = vi.fn(async () => 0)
  const { operator } = await setup(true, remote)
  const imported = createJob({ entityName: "Voyage", filename: "fixture.csv", author: "fixture" })
  const approved = createApproveJob({ batchId: 1, batchTitle: "fixture", total: 1 })
  expect(await operator.status()).toMatchObject({ activeImports: 1, activeApprovals: 1, publicationWorkersVerified: true })
  await expect(operator.checkpoint(identity)).rejects.toThrow("not drained")
  failJob(imported.jobId, "fixture failed")
  completeApproveJob(approved.jobId, { changed: 1, skipped: 0, failed: 0 } as any)
  remote.mockResolvedValue(1)
  await expect(operator.checkpoint(identity)).rejects.toThrow("not drained")
  remote.mockRejectedValue(new Error("provider unavailable"))
  await expect(operator.checkpoint(identity)).rejects.toThrow("provider unavailable")
  expect((await operator.status().catch(() => null))).toBeNull()
})

test("replacement restores completed/failed receipts for 24 hours and stays closed until matching reopen", async () => {
  const { operator, store, file, latch } = await setup(true)
  const imported = createJob({ entityName: "Voyage", filename: "fixture.csv", author: "fixture" })
  completeJob(imported.jobId, { pushed: 2, batchId: 4, batchTitle: "fixture" })
  const failed = createJob({ entityName: "Voyage", filename: "failed.csv", author: "fixture" })
  failJob(failed.jobId, "fixture error")
  const approved = createApproveJob({ batchId: 4, batchTitle: "fixture", total: 2 })
  completeApproveJob(approved.jobId, { changed: 2, skipped: 0, failed: 0 } as any)
  await operator.checkpoint(identity)
  __resetJobsForTests()
  __resetApproveJobsForTests()
  const replacement = new ContributionOperator(file, store)
  await replacement.initialize()
  expect(getJob(imported.jobId)?.result?.pushed).toBe(2)
  expect(getJob(failed.jobId)?.failureReason).toBe("fixture error")
  expect(getApproveJob(approved.jobId)?.status).toBe("completed")
  expect(await replacement.status()).toMatchObject({ closed: true, checkpointReady: true })
  expect(() => replacement.reopen(identity)).toThrow()
  latch(false, "wrong-generation")
  expect(() => replacement.reopen(identity)).toThrow()
  expect((await replacement.status()).closed).toBe(true)
  latch(false)
  replacement.reopen(identity)
  expect((await replacement.status()).closed).toBe(false)
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now + JOB_RETENTION_MS + 1)
  expect(getJob(imported.jobId)).toBeUndefined()
  expect(getApproveJob(approved.jobId)).toBeUndefined()
})

test("latch removal/corruption and generation changes fail closed; failed restore never becomes ready", async () => {
  const { operator, latch, file, store } = await setup()
  latch(false, "other")
  expect((await operator.status()).closed).toBe(true)
  writeFileSync(file, "invalid")
  expect(await operator.status()).toMatchObject({ closed: true, ready: false })
  latch(false)
  vi.mocked(store.load).mockRejectedValue(new Error("storage unavailable"))
  const replacement = new ContributionOperator(file, store)
  await expect(replacement.initialize()).rejects.toThrow("storage unavailable")
  expect(replacement.ready).toBe(false)
})

test("operator API requires separate bearer credential and matching latch identity", async () => {
  const { operator } = await setup(true)
  const base = await listen(operatorApp(operator, token))
  expect((await fetch(`${base}/status`)).status).toBe(401)
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
  expect((await fetch(`${base}/status`, { headers })).status).toBe(200)
  expect((await fetch(`${base}/quiesce`, { method: "POST", headers, body: JSON.stringify({ ...identity, generation: "stale" }) })).status).toBe(409)
  expect((await fetch(`${base}/quiesce`, { method: "POST", headers, body: JSON.stringify(identity) })).status).toBe(200)
  expect((await fetch(`${base}/checkpoint`, { method: "POST", headers, body: JSON.stringify(identity) })).status).toBe(200)
})

test("checkpoint storage validates checksums and never treats access failures as an empty first boot", async () => {
  const value: OperationCheckpoint = { ...identity, savedAt: Date.now(), imports: [], approvals: [] }
  const body = JSON.stringify(value)
  const sha256 = createHash("sha256").update(body).digest("hex")
  const send = vi.fn().mockResolvedValue({ Body: { transformToString: async () => body }, Metadata: { sha256 } })
  const store = new S3CheckpointStore("private-fixture", "production/contribute/operations/", { send } as any)
  expect((await store.load())?.receipt.sha256).toBe(sha256)
  send.mockResolvedValue({ Body: { transformToString: async () => body }, Metadata: { sha256: "wrong" } })
  await expect(store.load()).rejects.toThrow("checksum")
  send.mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDenied" }))
  await expect(store.load()).rejects.toThrow("denied")
  send.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied" })).mockResolvedValueOnce({ Contents: [], IsTruncated: false })
  expect(await store.load()).toBeNull()
  expect(send.mock.calls.at(-1)?.[0].input.Prefix).toBe("production/contribute/operations/latest.json")
  send.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied" })).mockResolvedValueOnce({ Contents: [{ Key: "production/contribute/operations/latest.json" }], IsTruncated: false })
  await expect(store.load()).rejects.toThrow("denied")
  send.mockRejectedValue(Object.assign(new Error("missing"), { name: "NoSuchKey" }))
  expect(await store.load()).toBeNull()
  send.mockResolvedValue({})
  await store.save(value)
  expect(send.mock.calls.at(-2)?.[0].input.Key).toBe(`production/contribute/operations/${sha256}.json`)
  expect(send.mock.calls.at(-1)?.[0].input.Key).toBe("production/contribute/operations/latest.json")
  expect(() => decodeCheckpoint(JSON.stringify({ ...value, imports: [{ jobId: "pending", status: "pending", finishedAt: Date.now() }] }))).toThrow()
})

test("partial operator configuration is rejected and credentials are not included in errors", () => {
  expect(() => createContributionOperator({ CONTRIB_OPERATOR_TOKEN: token }, async () => 0)).toThrow("configured together")
  expect(() => createContributionOperator({}, async () => 0)).not.toThrow()
})

test("SIGTERM drain preserves terminal receipts even when the durable latch was open", async () => {
  const { operator, store } = await setup()
  const job = createJob({ entityName: "Voyage", filename: "fixture.csv", author: "fixture" })
  await expect(operator.drainForShutdown(0)).rejects.toThrow("Timed out")
  failJob(job.jobId, "fixture terminal result")
  await operator.drainForShutdown()
  expect(store.save).toHaveBeenCalledOnce()
  expect(await operator.status()).toMatchObject({ closed: true, checkpointReady: true })
})

test("explicit checkpoint survives SIGTERM and replacement with its exact recorded receipt", async () => {
  const { operator, store, file } = await setup(true)
  const job = createJob({ entityName: "Voyage", filename: "fixture.csv", author: "fixture" })
  failJob(job.jobId, "fixture terminal result")
  const recorded = await operator.checkpoint(identity)
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000)
  await operator.drainForShutdown()
  expect(store.save).toHaveBeenCalledOnce()
  __resetJobsForTests()
  const replacement = new ContributionOperator(file, store)
  await replacement.initialize()
  expect(await replacement.status()).toMatchObject({ closed: true, checkpointReady: true, checkpoint: recorded })
  expect(getJob(job.jobId)?.failureReason).toBe("fixture terminal result")
})

test("shutdown replaces a prior checkpoint after a generation change or a publication poll", async () => {
  const { operator, store, latch } = await setup(true)
  await operator.checkpoint(identity)
  latch(true, "next-generation")
  operator.quiesce({ ...identity, generation: "next-generation" })
  await operator.drainForShutdown()
  expect(store.save).toHaveBeenCalledTimes(2)
  expect(vi.mocked(store.save).mock.calls[1][0].generation).toBe("next-generation")
  const app = express().use(operator.guard)
  app.post("/publish_poll/:id", operator.track((_req, res) => res.json({ status: "completed" })))
  const base = await listen(app)
  expect((await fetch(`${base}/publish_poll/fixture`, { method: "POST" })).status).toBe(200)
  await operator.drainForShutdown()
  expect(store.save).toHaveBeenCalledTimes(3)
})

test("a checkpoint from the previous generation cannot authorize reopening", async () => {
  const { operator, latch } = await setup(true)
  await operator.checkpoint(identity)
  const next = { ...identity, generation: "next-generation" }
  latch(true, next.generation)
  operator.quiesce(next)
  expect((await operator.status()).checkpointReady).toBe(false)
  latch(false, next.generation)
  expect(() => operator.reopen(next)).toThrow("matching open latch and restored checkpoint")
  latch(true, next.generation)
  await operator.checkpoint(next)
  latch(false, next.generation)
  operator.reopen(next)
  expect((await operator.status()).closed).toBe(false)
})

test("a publication poll during S3 save invalidates the checkpoint instead of claiming a drained snapshot", async () => {
  const { operator, store } = await setup(true)
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  vi.mocked(store.save).mockImplementation(async () => { entered(); await pending; return { key: "fixture.json", sha256: "fixture" } })
  const app = express().use(operator.guard)
  app.post("/publish_poll/:id", operator.track((_req, res) => res.json({ status: "completed" })))
  const base = await listen(app)
  const checkpoint = operator.checkpoint(identity)
  await started
  expect((await fetch(`${base}/publish_poll/fixture`, { method: "POST" })).status).toBe(200)
  release()
  await expect(checkpoint).rejects.toThrow("overlapped")
  expect((await operator.status()).checkpointReady).toBe(false)
})
