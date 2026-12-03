import { createHash } from "node:crypto"
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { JobState } from "./jobManager"
import { ApproveJobState } from "./batchApproveJobs"
import { validateTerminalRecords } from "./terminalJobs"
import { mediaObjectKey } from "./mediaStorage"

export interface OperationCheckpoint {
  schemaVersion: 1
  promotionId: string
  generation: string
  savedAt: number
  imports: JobState[]
  approvals: ApproveJobState[]
}

export interface CheckpointReceipt {
  key: string
  sha256: string
}

export interface CheckpointStore {
  load(): Promise<{ checkpoint: OperationCheckpoint; receipt: CheckpointReceipt } | null>
  save(checkpoint: OperationCheckpoint): Promise<CheckpointReceipt>
}

export const decodeCheckpoint = (body: string): OperationCheckpoint => {
  const value = JSON.parse(body)
  if (!value || value.schemaVersion !== 1 ||
    typeof value.promotionId !== "string" || typeof value.generation !== "string" ||
    !Number.isFinite(value.savedAt)) throw new Error("Invalid operation checkpoint")
  validateTerminalRecords(value.imports)
  validateTerminalRecords(value.approvals)
  for (const job of value.imports) {
    if (typeof job.entityName !== "string" || typeof job.filename !== "string" ||
      typeof job.author !== "string" || !Array.isArray(job.errors) ||
      !job.progress || !Number.isFinite(job.progress.processed) || !Number.isFinite(job.progress.total)) {
      throw new Error("Invalid import receipt")
    }
  }
  for (const job of value.approvals) {
    if (!Number.isSafeInteger(job.batchId) || typeof job.batchTitle !== "string" ||
      !job.progress || !Number.isFinite(job.progress.processed) || !Number.isFinite(job.progress.total)) {
      throw new Error("Invalid approval receipt")
    }
  }
  return value
}

/** No credentials in source: the SDK obtains Pod Identity credentials. */
export class S3CheckpointStore implements CheckpointStore {
  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    private readonly client = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" })
  ) {
    if (!bucket || /[\s/]/.test(bucket)) throw new Error("Invalid CONTRIB_OPERATIONS_BUCKET")
    mediaObjectKey(prefix, "latest.json")
  }

  async load(): Promise<{ checkpoint: OperationCheckpoint; receipt: CheckpointReceipt } | null> {
    let response
    try {
      response = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket, Key: mediaObjectKey(this.prefix, "latest.json")
      }))
    } catch (error) {
      // A new environment has no receipts. Access/network errors must fail closed.
      if ((error as Error).name === "NoSuchKey") return null
      if ((error as Error).name === "AccessDenied") {
        // Prefix-restricted ListBucket can make a missing key look forbidden.
        // Prove absence by listing only the exact restart-pointer prefix; never
        // treat a forbidden existing checkpoint as an empty first boot.
        const key = mediaObjectKey(this.prefix, "latest.json")
        const listed = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 2 }))
        if (!listed.IsTruncated && !(listed.Contents ?? []).some((object) => object.Key === key)) return null
      }
      throw error
    }
    const body = await response.Body?.transformToString()
    if (!body) throw new Error("Empty operation checkpoint")
    const sha256 = createHash("sha256").update(body).digest("hex")
    if (response.Metadata?.sha256 !== sha256) throw new Error("Operation checkpoint checksum mismatch")
    return {
      checkpoint: decodeCheckpoint(body),
      receipt: { key: mediaObjectKey(this.prefix, `${sha256}.json`), sha256 }
    }
  }

  async save(checkpoint: OperationCheckpoint): Promise<CheckpointReceipt> {
    const body = JSON.stringify(checkpoint)
    decodeCheckpoint(body)
    const sha256 = createHash("sha256").update(body).digest("hex")
    const key = mediaObjectKey(this.prefix, `${sha256}.json`)
    // Record immutable content first, then atomically replace the restart pointer.
    for (const objectKey of [key, mediaObjectKey(this.prefix, "latest.json")]) {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: objectKey, Body: body,
        ContentType: "application/json", Metadata: { sha256 }
      }))
    }
    return { key, sha256 }
  }
}
