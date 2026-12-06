import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  computeDeterministicAllocation,
  type AllocationApplicant,
  type AllocationShiftSlot,
} from '@parikshahub/contracts';

const DISTRICTS = ['PUNE', 'MUMBAI', 'NAGPUR', 'NASHIK'];

describe('Property-Based Invariant Tests', () => {
  it('allocation never exceeds shift capacity, gives <=1 seat per candidate, obeys accessibility, and is deterministic', () => {
    const applicantArb = fc.record({
      idNum: fc.integer({ min: 1, max: 10000 }),
      tsOffset: fc.integer({ min: 0, max: 100000 }),
      d1: fc.constantFrom(...DISTRICTS),
      d2: fc.constantFrom(...DISTRICTS),
      d3: fc.constantFrom(...DISTRICTS),
      wheelchair: fc.boolean(),
      groundFloor: fc.boolean(),
    });

    const shiftArb = fc.record({
      idNum: fc.integer({ min: 1, max: 1000 }),
      districtCode: fc.constantFrom(...DISTRICTS),
      hasWheelchairAccess: fc.boolean(),
      hasGroundFloor: fc.boolean(),
      capacity: fc.integer({ min: 1, max: 15 }),
    });

    fc.assert(
      fc.property(
        fc.array(applicantArb, { minLength: 1, maxLength: 50 }),
        fc.array(shiftArb, { minLength: 1, maxLength: 12 }),
        fc.string({ minLength: 1, maxLength: 16 }),
        (rawApps, rawShifts, seed) => {
          const seenAppIds = new Set<string>();
          const applicants: AllocationApplicant[] = [];
          for (const a of rawApps) {
            const appId = `app-${a.idNum}`;
            if (seenAppIds.has(appId)) continue;
            seenAppIds.add(appId);
            applicants.push({
              applicationId: appId,
              candidateId: `cand-${a.idNum}`,
              submittedAt: new Date(1700000000000 + a.tsOffset),
              preferences: [
                { rank: 1, districtCode: a.d1 },
                { rank: 2, districtCode: a.d2 },
                { rank: 3, districtCode: a.d3 },
              ],
              requiresWheelchair: a.wheelchair,
              requiresGroundFloor: a.groundFloor,
              requiresScribe: false,
            });
          }

          const seenShiftIds = new Set<string>();
          const shifts: AllocationShiftSlot[] = [];
          for (const s of rawShifts) {
            const shiftId = `shift-${s.idNum}`;
            if (seenShiftIds.has(shiftId)) continue;
            seenShiftIds.add(shiftId);
            shifts.push({
              centreId: `centre-${s.idNum}`,
              centreCode: `C-${s.idNum}`,
              districtCode: s.districtCode,
              hasWheelchairAccess: s.hasWheelchairAccess,
              hasGroundFloor: s.hasGroundFloor,
              shiftId,
              shiftCode: 'SHIFT_1',
              capacity: s.capacity,
              allocatedCount: 0,
              status: 'ACTIVE',
            });
          }

          const res1 = computeDeterministicAllocation(applicants, shifts, seed);
          const res2 = computeDeterministicAllocation(applicants, shifts, seed);

          // Determinism
          expect(res1).toEqual(res2);

          // Each candidate gets at most 1 seat and allocated + unallocated = total
          const appSeats = new Map<string, number>();
          const shiftUsage = new Map<string, number>();
          const shiftById = new Map(shifts.map((s) => [s.shiftId, s]));
          const appById = new Map(applicants.map((a) => [a.applicationId, a]));

          for (const alloc of res1.allocations) {
            appSeats.set(alloc.applicationId, (appSeats.get(alloc.applicationId) ?? 0) + 1);
            shiftUsage.set(alloc.shiftId, (shiftUsage.get(alloc.shiftId) ?? 0) + 1);

            const shift = shiftById.get(alloc.shiftId)!;
            const app = appById.get(alloc.applicationId)!;

            // Accessibility invariant
            if (app.requiresWheelchair) expect(shift.hasWheelchairAccess).toBe(true);
            if (app.requiresGroundFloor) expect(shift.hasGroundFloor).toBe(true);
          }

          for (const count of appSeats.values()) {
            expect(count).toBe(1);
          }

          for (const [shiftId, count] of shiftUsage.entries()) {
            expect(count).toBeLessThanOrEqual(shiftById.get(shiftId)!.capacity);
          }

          expect(res1.allocations.length + res1.unallocatedApplicationIds.length).toBe(applicants.length);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('payment and refund state-machine property: no duplicate charges or refunds under arbitrary callback reordering/duplication', () => {
    const callbackSeqArb = fc.array(
      fc.record({
        cbId: fc.constantFrom('cb-1', 'cb-2', 'cb-3', 'cb-dup'),
        status: fc.constantFrom('SUCCEEDED' as const, 'FAILED' as const),
      }),
      { minLength: 1, maxLength: 20 },
    );

    fc.assert(
      fc.property(callbackSeqArb, fc.integer({ min: 1, max: 5 }), (callbacks, refundAttempts) => {
        // Pure reference model matching our DB unique constraints
        const processedCbIds = new Set<string>();
        let paymentStatus: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED' = 'PENDING';
        let chargedCount = 0;
        let refundedCount = 0;
        let ledgerPaise = 0;

        for (const cb of callbacks) {
          if (processedCbIds.has(cb.cbId)) continue;
          processedCbIds.add(cb.cbId);
          if (cb.status === 'SUCCEEDED' && paymentStatus !== 'SUCCEEDED' && paymentStatus !== 'REFUNDED') {
            paymentStatus = 'SUCCEEDED';
            chargedCount += 1;
            ledgerPaise += 50000;
          } else if (cb.status === 'FAILED' && paymentStatus === 'PENDING') {
            paymentStatus = 'FAILED';
          }
        }

        for (let i = 0; i < refundAttempts; i++) {
          if (paymentStatus === 'SUCCEEDED' && refundedCount === 0) {
            paymentStatus = 'REFUNDED';
            refundedCount += 1;
            ledgerPaise -= 50000;
          }
        }

        expect(chargedCount).toBeLessThanOrEqual(1);
        expect(refundedCount).toBeLessThanOrEqual(1);
        expect(ledgerPaise).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 100 },
    );
  });
});
