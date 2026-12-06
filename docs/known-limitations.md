# Known Limitations & Honest Trade-Offs

1. **Local Single-Node Scale vs. Production 9 Lakh / 20 Lakh Workload**
   - Local tests run on a single macOS machine with 1 PostgreSQL primary, 1 Redis instance, 1 Express instance per service, and 1 worker replica per queue (unless scaled manually).
   - Load tests measure local single-node lookup throughput up to 250 virtual users. They prove Redis read-model caching behavior and identify local saturation points; they do **not** claim single-node capacity for 20 lakh concurrent users.

2. **Simulated External Gateways & Scanning Hub**
   - Payment gateway (`simulators/payment-gateway`), OMR scanning hub (`simulators/scanning-hub`), SMS/WhatsApp provider (`simulators/sms-whatsapp`), and department webhooks (`simulators/department-endpoint`) are deterministic local HTTP simulators with configurable fault-injection modes rather than live third-party SaaS integrations.
   - OMR bubble extraction uses deterministic synthetic payload headers (`PARIKSHAHUB_OMR_V1`) inside PNG-headered files rather than computer-vision optical mark recognition on scanned paper.

3. **Native Local Execution vs. Docker/MinIO on Host**
   - The host environment used for verification did not have Docker Desktop or `minio` installed, so native local startup (`scripts/start-local.sh`) uses local Homebrew PostgreSQL, local `redis-server`, and `simulators/s3-local` implementing the path-style S3 REST protocol on `:9000`.
   - `docker-compose.yml` + `Dockerfile.service` + `apps/web/Dockerfile` are included for Docker + MinIO execution, though live runtime verification on this machine was performed via `scripts/start-local.sh`.

4. **Authentication & Key Management Simplifications**
   - Uses shared symmetric JWT signing (`JWT_SECRET`) and HMAC secrets (`WEBHOOK_HMAC_SECRET`) via `.env` rather than an external KMS/JWKS rotation service.
   - Rate limiting uses in-memory `express-rate-limit` per service process rather than a distributed Redis-backed rate-limiter store across horizontally scaled replicas.

5. **Outbox Polling Latency**
   - `workers/outbox-publisher` polls `infra.outbox_events` every `250ms` using `FOR UPDATE SKIP LOCKED`. At 9 lakh events, polling would be replaced or augmented with PostgreSQL logical replication (Debezium CDC) or partitioned outbox tables.
