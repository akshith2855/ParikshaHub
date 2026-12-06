import { describe, expect, it } from 'vitest';
import {
  computeDeterministicAllocation,
  normaliseScores,
  rankMeritList,
  scoreSheetAgainstKey,
  signHmacSha256,
  verifyHmacSha256,
  type AllocationApplicant,
  type AllocationShiftSlot,
  type KeyQuestion,
} from '@parikshahub/contracts';
import { upcastEventPayload, validateEventPayload } from '@parikshahub/event-schemas';

describe('Deterministic Allocation Engine', () => {
  const shifts: AllocationShiftSlot[] = [
    {
      centreId: 'c1',
      centreCode: 'PUNE_1',
      districtCode: 'PUNE',
      hasWheelchairAccess: true,
      hasGroundFloor: true,
      shiftId: 's1',
      shiftCode: 'MORN',
      capacity: 1,
      allocatedCount: 0,
      status: 'ACTIVE',
    },
    {
      centreId: 'c2',
      centreCode: 'PUNE_2',
      districtCode: 'PUNE',
      hasWheelchairAccess: false,
      hasGroundFloor: false,
      shiftId: 's2',
      shiftCode: 'MORN',
      capacity: 2,
      allocatedCount: 0,
      status: 'ACTIVE',
    },
  ];

  const applicants: AllocationApplicant[] = [
    {
      applicationId: 'app-b',
      candidateId: 'cand-b',
      submittedAt: new Date('2026-10-01T10:00:00Z'),
      preferences: [
        { rank: 1, districtCode: 'PUNE' },
        { rank: 2, districtCode: 'MUMBAI' },
        { rank: 3, districtCode: 'NAGPUR' },
      ],
      requiresWheelchair: true,
      requiresGroundFloor: true,
      requiresScribe: false,
    },
    {
      applicationId: 'app-a',
      candidateId: 'cand-a',
      submittedAt: new Date('2026-10-01T09:00:00Z'),
      preferences: [
        { rank: 1, districtCode: 'PUNE' },
        { rank: 2, districtCode: 'MUMBAI' },
        { rank: 3, districtCode: 'NAGPUR' },
      ],
      requiresWheelchair: false,
      requiresGroundFloor: false,
      requiresScribe: false,
    },
  ];

  it('produces identical output for identical inputs and seed', () => {
    const r1 = computeDeterministicAllocation(applicants, shifts, 'SEED-X');
    const r2 = computeDeterministicAllocation(applicants, shifts, 'SEED-X');
    expect(r1).toEqual(r2);
  });

  it('respects accessibility constraints and does not overbook', () => {
    const res = computeDeterministicAllocation(applicants, shifts, 'SEED-ACC');
    // Both app-a and app-b fit without overbooking, and wheelchair candidate MUST get c1 (wheelchair accessible)
    const allocB = res.allocations.find((a) => a.applicationId === 'app-b');
    if (allocB) {
      expect(allocB.centreId).toBe('c1');
    }
    const perShift = new Map<string, number>();
    for (const a of res.allocations) {
      perShift.set(a.shiftId, (perShift.get(a.shiftId) ?? 0) + 1);
    }
    expect(perShift.get('s1') ?? 0).toBeLessThanOrEqual(1);
    expect(perShift.get('s2') ?? 0).toBeLessThanOrEqual(2);
  });

  it('explicitly lists unallocated candidates when capacity is exhausted', () => {
    const tinyShift: AllocationShiftSlot[] = [
      { ...shifts[0], capacity: 1, allocatedCount: 0 },
    ];
    const res = computeDeterministicAllocation(applicants, tinyShift, 'SEED-CAP');
    expect(res.allocations).toHaveLength(1);
    expect(res.unallocatedApplicationIds).toHaveLength(1);
  });
});

describe('Scoring, Normalisation & Merit Ranking', () => {
  const key: KeyQuestion[] = [
    { qNo: 1, acceptedOptions: ['A'], isDropped: false },
    { qNo: 2, acceptedOptions: ['B', 'C'], isDropped: false }, // Multiple correct
    { qNo: 3, acceptedOptions: ['D'], isDropped: true }, // Dropped: +1 for everyone
    { qNo: 4, acceptedOptions: ['A'], isDropped: false },
  ];

  it('scores +1 correct, -0.25 wrong, 0 blank, +1 dropped, and multiple accepted options', () => {
    const score = scoreSheetAgainstKey(
      {
        answerSheetId: 'sh1',
        applicationId: 'app1',
        applicationNumber: 'PH2026-0001',
        candidateName: 'Test Candidate',
        dateOfBirth: new Date('1999-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'shift1',
        sheetImageId: 'img1',
        responses: ['A', 'C', 'BLANK', 'B'], // Q1 +1, Q2 +1 (multi), Q3 +1 (dropped), Q4 -0.25 => 2.75
      },
      key,
    );
    expect(score.correctCount).toBe(2);
    expect(score.droppedAwardedCount).toBe(1);
    expect(score.wrongCount).toBe(1);
    expect(score.blankCount).toBe(0);
    expect(score.rawMarks).toBe(2.75);
  });

  it('normalises safely without NaN or Infinity when shift stdDev is zero', () => {
    const raw = [
      scoreSheetAgainstKey(
        {
          answerSheetId: 's1',
          applicationId: 'a1',
          applicationNumber: 'PH1',
          candidateName: 'C1',
          dateOfBirth: new Date('1999-01-01'),
          departmentPreference: 'DEPT_REVENUE',
          shiftId: 'sh-zero',
          sheetImageId: 'i1',
          responses: ['A', 'B', 'A', 'A'],
        },
        key,
      ),
    ];
    const norm = normaliseScores(raw);
    expect(Number.isFinite(norm.scores[0].normalisedMarks)).toBe(true);
    expect(norm.scores[0].normalisedMarks).toBe(4);
  });

  it('applies exact normalisation formula across two shifts', () => {
    const raw = [
      {
        answerSheetId: '1',
        applicationId: 'a1',
        applicationNumber: 'PH1',
        candidateName: 'A1',
        dateOfBirth: new Date('1999-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S1',
        sheetImageId: 'i1',
        correctCount: 10,
        wrongCount: 0,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 10,
      },
      {
        answerSheetId: '2',
        applicationId: 'a2',
        applicationNumber: 'PH2',
        candidateName: 'A2',
        dateOfBirth: new Date('1999-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S1',
        sheetImageId: 'i2',
        correctCount: 20,
        wrongCount: 0,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 20,
      },
      {
        answerSheetId: '3',
        applicationId: 'a3',
        applicationNumber: 'PH3',
        candidateName: 'A3',
        dateOfBirth: new Date('1999-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S2',
        sheetImageId: 'i3',
        correctCount: 30,
        wrongCount: 0,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 30,
      },
      {
        answerSheetId: '4',
        applicationId: 'a4',
        applicationNumber: 'PH4',
        candidateName: 'A4',
        dateOfBirth: new Date('1999-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S2',
        sheetImageId: 'i4',
        correctCount: 50,
        wrongCount: 0,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 50,
      },
    ];
    // Overall mean = 27.5, S1 mean=15 std=5, S2 mean=40 std=10
    const norm = normaliseScores(raw);
    expect(norm.overallMean).toBe(27.5);
    // For a1 (raw 10, S1 z=-1) and a3 (raw 30, S2 z=-1), normalised marks MUST be identical!
    expect(norm.scores[0].normalisedMarks).toBe(norm.scores[2].normalisedMarks);
    expect(norm.scores[1].normalisedMarks).toBe(norm.scores[3].normalisedMarks);
  });

  it('ranks merit list by normalisedMarks DESC, wrongCount ASC, DOB ASC, applicationNumber ASC', () => {
    const entries = [
      {
        answerSheetId: '1',
        applicationId: 'app-3',
        applicationNumber: 'PH-003',
        candidateName: 'Younger Tied',
        dateOfBirth: new Date('2000-05-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S1',
        sheetImageId: 'i1',
        correctCount: 50,
        wrongCount: 2,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 49.5,
        normalisedMarks: 50,
      },
      {
        answerSheetId: '2',
        applicationId: 'app-2',
        applicationNumber: 'PH-002',
        candidateName: 'Older Tied',
        dateOfBirth: new Date('1998-05-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S1',
        sheetImageId: 'i2',
        correctCount: 50,
        wrongCount: 2,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 49.5,
        normalisedMarks: 50,
      },
      {
        answerSheetId: '3',
        applicationId: 'app-1',
        applicationNumber: 'PH-001',
        candidateName: 'Fewer Wrong',
        dateOfBirth: new Date('2001-01-01'),
        departmentPreference: 'DEPT_REVENUE',
        shiftId: 'S1',
        sheetImageId: 'i3',
        correctCount: 50,
        wrongCount: 0,
        blankCount: 0,
        droppedAwardedCount: 0,
        rawMarks: 50,
        normalisedMarks: 50,
      },
    ];
    const ranked = rankMeritList(entries);
    expect(ranked.map((r) => r.applicationNumber)).toEqual(['PH-001', 'PH-002', 'PH-003']);
  });
});

describe('Event Versioning & HMAC Security', () => {
  it('supports v1 and v2 backward-compatible ApplicationSubmitted payloads and rejects v99', () => {
    const base = {
      applicationId: 'app-1',
      applicationNumber: 'PH2026-0001',
      candidateId: 'cand-1',
      feeWaiverEligible: false,
      feeAmountPaise: 50000,
      submittedAt: '2026-12-01T10:00:00.000Z',
    };
    expect(validateEventPayload('ApplicationSubmitted', 1, base)).toBeDefined();
    expect(upcastEventPayload('ApplicationSubmitted', 2, { ...base, category: 'EWS' })).toMatchObject({
      category: 'EWS',
      _sourceVersion: 2,
    });
    expect(() => validateEventPayload('ApplicationSubmitted', 99, base)).toThrow();
  });

  it('signs and verifies HMAC-SHA256 webhook payloads', () => {
    const secret = 'test-hmac-secret';
    const payload = JSON.stringify({ eventId: 'ev-1', revisionNumber: 1 });
    const sig = signHmacSha256(secret, payload);
    expect(verifyHmacSha256(secret, payload, sig)).toBe(true);
    expect(verifyHmacSha256(secret, payload + 'tamper', sig)).toBe(false);
  });
});
