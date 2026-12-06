export interface KeyQuestion {
  qNo: number;
  acceptedOptions: string[];
  isDropped: boolean;
}

export interface SheetEvaluationInput {
  answerSheetId: string;
  applicationId: string;
  applicationNumber: string;
  candidateName: string;
  dateOfBirth: Date;
  departmentPreference: string;
  shiftId: string;
  sheetImageId: string;
  responses: string[];
}

export interface SheetRawScore {
  answerSheetId: string;
  applicationId: string;
  applicationNumber: string;
  candidateName: string;
  dateOfBirth: Date;
  departmentPreference: string;
  shiftId: string;
  sheetImageId: string;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedAwardedCount: number;
  rawMarks: number;
}

export interface ShiftNormalisationStats {
  shiftId: string;
  count: number;
  mean: number;
  stdDev: number;
}

export interface NormalisedSheetScore extends SheetRawScore {
  normalisedMarks: number;
}

export interface RankedMeritEntry extends NormalisedSheetScore {
  rank: number;
}

export function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function scoreSheetAgainstKey(
  sheet: SheetEvaluationInput,
  questions: KeyQuestion[],
): SheetRawScore {
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedAwardedCount = 0;

  for (const q of questions) {
    const resp = sheet.responses[q.qNo - 1] ?? 'BLANK';
    if (q.isDropped) {
      droppedAwardedCount += 1;
      continue;
    }
    if (resp === 'BLANK') {
      blankCount += 1;
      continue;
    }
    if (q.acceptedOptions.includes(resp)) {
      correctCount += 1;
    } else {
      wrongCount += 1;
    }
  }

  const rawMarks = round2(correctCount * 1 + droppedAwardedCount * 1 - wrongCount * 0.25);

  return {
    answerSheetId: sheet.answerSheetId,
    applicationId: sheet.applicationId,
    applicationNumber: sheet.applicationNumber,
    candidateName: sheet.candidateName,
    dateOfBirth: sheet.dateOfBirth,
    departmentPreference: sheet.departmentPreference,
    shiftId: sheet.shiftId,
    sheetImageId: sheet.sheetImageId,
    correctCount,
    wrongCount,
    blankCount,
    droppedAwardedCount,
    rawMarks,
  };
}

function computeMeanAndStdDev(values: number[]): { mean: number; stdDev: number } {
  if (values.length === 0) return { mean: 0, stdDev: 0 };
  const sum = values.reduce((acc, v) => acc + v, 0);
  const mean = sum / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  const stdDev = Math.sqrt(variance);
  return {
    mean: Number.isFinite(mean) ? mean : 0,
    stdDev: Number.isFinite(stdDev) ? stdDev : 0,
  };
}

/**
 * Exact assessment normalisation formula:
 * Normalised marks = ((raw marks - shift mean) / shift stdDev) * overall stdDev + overall mean
 * Rounded to 2 decimal places, safely handling zero/invalid stdDev without NaN or Infinity.
 */
export function normaliseScores(rawScores: SheetRawScore[]): {
  scores: NormalisedSheetScore[];
  shiftStats: Record<string, ShiftNormalisationStats>;
  overallMean: number;
  overallStdDev: number;
} {
  const byShift = new Map<string, SheetRawScore[]>();
  for (const s of rawScores) {
    const list = byShift.get(s.shiftId) ?? [];
    list.push(s);
    byShift.set(s.shiftId, list);
  }

  const shiftStats: Record<string, ShiftNormalisationStats> = {};
  for (const [shiftId, list] of byShift.entries()) {
    const { mean, stdDev } = computeMeanAndStdDev(list.map((x) => x.rawMarks));
    shiftStats[shiftId] = { shiftId, count: list.length, mean, stdDev };
  }

  const overall = computeMeanAndStdDev(rawScores.map((x) => x.rawMarks));

  const scores: NormalisedSheetScore[] = rawScores.map((s) => {
    const st = shiftStats[s.shiftId];
    let normalised: number;
    if (!st || st.stdDev <= 1e-9 || !Number.isFinite(st.stdDev)) {
      // Zero variance in shift: z-score is 0 -> maps safely to overallMean (never NaN/Infinity)
      normalised = overall.mean;
    } else if (overall.stdDev <= 1e-9 || !Number.isFinite(overall.stdDev)) {
      normalised = overall.mean;
    } else {
      normalised = ((s.rawMarks - st.mean) / st.stdDev) * overall.stdDev + overall.mean;
    }

    if (!Number.isFinite(normalised)) {
      normalised = s.rawMarks;
    }

    return {
      ...s,
      normalisedMarks: round2(normalised),
    };
  });

  return {
    scores,
    shiftStats,
    overallMean: round2(overall.mean),
    overallStdDev: round2(overall.stdDev),
  };
}

/**
 * Deterministic merit-list ranking:
 * 1. Normalised marks descending
 * 2. Fewer wrong answers ascending
 * 3. Earlier date of birth ascending (older candidate ranked higher)
 * 4. Final deterministic tie-breaker: applicationNumber ascending, then applicationId ascending
 */
export function rankMeritList(scores: NormalisedSheetScore[]): RankedMeritEntry[] {
  const sorted = [...scores].sort((a, b) => {
    if (b.normalisedMarks !== a.normalisedMarks) {
      return b.normalisedMarks - a.normalisedMarks;
    }
    if (a.wrongCount !== b.wrongCount) {
      return a.wrongCount - b.wrongCount;
    }
    const dobDiff = a.dateOfBirth.getTime() - b.dateOfBirth.getTime();
    if (dobDiff !== 0) {
      return dobDiff;
    }
    const appNoDiff = a.applicationNumber.localeCompare(b.applicationNumber);
    if (appNoDiff !== 0) {
      return appNoDiff;
    }
    return a.applicationId.localeCompare(b.applicationId);
  });

  return sorted.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}
