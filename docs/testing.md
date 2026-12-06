# Testing & Verification Strategy

## Test Categories

1. **Unit Tests (`tests/unit/engines.test.ts`)**
   - Deterministic allocation engine (seed reproducibility, preference rank priority, accessibility constraints, explicit unallocated handling).
   - OMR scoring rules (`+1` correct, `-0.25` wrong, `0` blank, `+1` dropped for all, multi-correct).
   - Normalisation formula & zero/invalid standard deviation protection (no `NaN` or `Infinity`).
   - Merit list ranking and all tie-breakers (`normalisedMarks DESC -> wrongCount ASC -> dateOfBirth ASC -> applicationNumber ASC`).
   - Event contract validation & v1/v2 compatibility + HMAC-SHA256 verification.

2. **Property-Based Tests (`tests/property/invariants.property.test.ts`)**
   - Powered by `fast-check` (100 random runs per property):
     - Random applicant preferences, timestamps, accessibility flags, and centre capacities: verifies zero overbooking, `<= 1` seat per candidate, strict accessibility satisfaction, and exact determinism.
     - Random payment callback & refund state transitions: verifies `<= 1` charge and `<= 1` refund under arbitrary duplicate/reordered callback sequences.

3. **Integration Tests (`tests/integration/invariants.integration.test.ts`)**
   - Executes live HTTP calls across Identity, Exam Ops, Assessment, Outbox Publisher, Workers, S3, PostgreSQL, and Redis.
   - Explicitly asserts Invariant 10 (Candidate 1 gets HTTP 403 accessing Candidate 2's application or photo), Invariant 8 (privacy-preserving QR output without PII), and Invariant 5/6 (result traceability & read model).

4. **18-Scenario Fault-Injection Runner (`tests/scenarios/runner.ts`)**
   - Run all scenarios: `npm run scenarios`
   - Run individual scenario(s): `npm run scenario -- 1` or `npm run scenario -- 1 2 4 7 10`
   - Resets DB and flushes Redis between scenarios for clean deterministic execution.
   - Reports exact pass/fail status only from executed assertions and writes JSON evidence to `tests/scenarios/reports/latest.json`.

## Commands
```bash
npm test                 # Unit + Property-based tests
npm run test:unit        # Unit tests only
npm run test:property    # Property-based tests only
npm run test:integration # Cross-service live integration tests (stack must be up)
npm run scenarios        # All 18 fault-injection scenarios (stack must be up)
npm run scenario -- 4    # Single scenario (e.g., Scenario 4 worker kill/recovery)
```
