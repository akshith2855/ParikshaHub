import { mulberry32 } from '@parikshahub/contracts';

export interface AllocationApplicant {
  applicationId: string;
  candidateId: string;
  submittedAt: Date;
  preferences: Array<{ rank: number; districtCode: string }>;
  requiresWheelchair: boolean;
  requiresGroundFloor: boolean;
  requiresScribe: boolean;
}

export interface AllocationShiftSlot {
  centreId: string;
  centreCode: string;
  districtCode: string;
  hasWheelchairAccess: boolean;
  hasGroundFloor: boolean;
  shiftId: string;
  shiftCode: string;
  capacity: number;
  allocatedCount: number;
  status: 'ACTIVE' | 'CANCELLED';
}

export interface PlannedAllocation {
  applicationId: string;
  candidateId: string;
  centreId: string;
  shiftId: string;
  seatNumber: number;
  preferenceMatched: number;
}

export interface AllocationPlanResult {
  allocations: PlannedAllocation[];
  unallocatedApplicationIds: string[];
}

/**
 * Deterministic centre & shift allocation engine:
 * - Processes preference ranks 1 -> 2 -> 3 in order so district preference has priority.
 * - Within each preference rank, orders candidates stably by (submittedAt ASC, applicationId ASC, candidateId ASC).
 * - Filters shifts strictly by accessibility constraints and remaining capacity.
 * - Uses seeded deterministic shift ordering so identical input + seed produces identical output.
 */
export function computeDeterministicAllocation(
  applicants: AllocationApplicant[],
  shifts: AllocationShiftSlot[],
  seed: string,
): AllocationPlanResult {
  const rng = mulberry32(seed);
  const shiftState = shifts
    .filter((s) => s.status === 'ACTIVE' && s.capacity > s.allocatedCount)
    .map((s) => ({
      ...s,
      remaining: s.capacity - s.allocatedCount,
      nextSeat: s.allocatedCount + 1,
      tieKey: rng(),
    }));

  // Group shifts by district in deterministic seeded order (primary: shiftCode/centreCode tie-broken by seed)
  shiftState.sort((a, b) => {
    if (a.districtCode !== b.districtCode) return a.districtCode.localeCompare(b.districtCode);
    if (a.tieKey !== b.tieKey) return a.tieKey - b.tieKey;
    return a.shiftId.localeCompare(b.shiftId);
  });

  const sortedApplicants = [...applicants].sort((a, b) => {
    const timeDiff = a.submittedAt.getTime() - b.submittedAt.getTime();
    if (timeDiff !== 0) return timeDiff;
    const appDiff = a.applicationId.localeCompare(b.applicationId);
    if (appDiff !== 0) return appDiff;
    return a.candidateId.localeCompare(b.candidateId);
  });

  const allocatedAppIds = new Set<string>();
  const allocations: PlannedAllocation[] = [];

  for (const rank of [1, 2, 3]) {
    for (const applicant of sortedApplicants) {
      if (allocatedAppIds.has(applicant.applicationId)) continue;
      const pref = applicant.preferences.find((p) => p.rank === rank);
      if (!pref) continue;

      const candidateShift = shiftState.find((s) => {
        if (s.districtCode !== pref.districtCode) return false;
        if (s.remaining <= 0) return false;
        if (applicant.requiresWheelchair && !s.hasWheelchairAccess) return false;
        if (applicant.requiresGroundFloor && !s.hasGroundFloor) return false;
        return true;
      });

      if (!candidateShift) continue;

      const seatNumber = candidateShift.nextSeat;
      candidateShift.nextSeat += 1;
      candidateShift.remaining -= 1;

      allocatedAppIds.add(applicant.applicationId);
      allocations.push({
        applicationId: applicant.applicationId,
        candidateId: applicant.candidateId,
        centreId: candidateShift.centreId,
        shiftId: candidateShift.shiftId,
        seatNumber,
        preferenceMatched: rank,
      });
    }
  }

  const unallocatedApplicationIds = sortedApplicants
    .filter((a) => !allocatedAppIds.has(a.applicationId))
    .map((a) => a.applicationId);

  return { allocations, unallocatedApplicationIds };
}
