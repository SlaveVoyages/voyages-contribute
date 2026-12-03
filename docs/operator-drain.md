# Planned replacement

One replica owns the import and approval job maps. Before replacing it, close
the slot's projected operator latch, drain active work, and save terminal
receipts. This does not introduce a queue or replay incomplete jobs.

Set `CONTRIB_OPERATOR_TOKEN`, `CONTRIB_OPERATOR_LATCH_FILE`,
`CONTRIB_OPERATIONS_BUCKET`, and `CONTRIB_OPERATIONS_PREFIX` together. The
operator listens only on `127.0.0.1:3001`; never add a Service or ingress port
for it. The token is separate from browser JWTs and the Django service token.
S3 credentials come from Pod Identity. The operations bucket must be private;
use `production/contribute/operations/` and lifecycle retention of at least two
days so receipts remain available for their full 24-hour application lifetime.

The mounted `latch.json` has this shape:

```json
{"schemaVersion":1,"promotionId":"release-id","generation":"manifest-sha256","closed":true}
```

The file is authoritative. A missing or invalid latch, changed generation, or
failed checkpoint restore keeps business writes closed. Reads, health checks,
and authenticated `POST /publish_poll/:id` remain available. Polling can reconcile
publication status in the local database, so it counts as active work.

Every private request needs `Authorization: Bearer <operator token>`:

1. Set the durable latch to closed, then POST `/quiesce` with matching
   `promotionId` and `generation`.
2. GET `/status` until `activeImports`, `activeApprovals`, `activeWrites`, and
   `activePublications` are zero. The publication count includes Django's durable
   ledger through its service-only `/contrib/operations/publications` endpoint.
   An unavailable dependency fails the drain check.
3. POST `/checkpoint` with the same identity. Record its private object key and
   SHA-256. It persists completed and failed receipts, then atomically updates
   the restart pointer. A concurrent poll invalidates this check; retry it.
4. Replace the pod. Startup verifies the checkpoint checksum and restores
   unexpired terminal receipts before serving requests. The closed latch remains
   closed. Verify identity, counts, checkpoint, and readiness again.
5. Set the same generation's latch to open, then POST `/reopen`. A process
   quiesced in place will not reopen merely because the file changed.

Pending or running jobs must finish before replacement. SIGTERM is a secondary
safeguard: it closes new writes, waits up to 120 seconds, checkpoints terminal
receipts, and closes the servers and database connection. Allow at least 150
seconds of Kubernetes termination grace. A timeout or checkpoint failure exits
unsuccessfully and must never be recorded as a successful drain.
