import 'dotenv/config';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  authenticate,
  badRequest,
  conflict,
  createRedisClient,
  createS3Client,
  createServiceApp,
  forbidden,
  InjectableClock,
  notFound,
  rankMeritList,
  requireRole,
  ROLES,
  setGlobalTestClock,
  sha256Hex,
  TOTAL_QUESTIONS,
  uploadObject,
  type KeyQuestion,
  type NormalisedSheetScore,
} from '@parikshahub/contracts';
import {
  enqueueOutboxEvent,
  prisma,
  recordAuditLog,
  runInTransaction,
} from '@parikshahub/database';

const redis = createRedisClient('assessment-results');
const s3 = createS3Client();
const clock = new InjectableClock(redis);

const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const examOpsUrl = () => process.env.EXAM_OPS_SERVICE_URL ?? 'http://127.0.0.1:4003';
const paymentsUrl = () => process.env.PAYMENTS_SERVICE_URL ?? 'http://127.0.0.1:4002';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'assessment-results',
  readinessCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();
    return { ok: true };
  },
});

interface CandidateAppInfo {
  id: string;
  applicationNumber: string;
  candidateId: string;
  candidate: {
    id: string;
    userId?: string;
    fullName: string;
    dateOfBirth: string;
    departmentPreference: string;
  };
}

async function fetchCandidateAppsMap(correlationId?: string): Promise<Map<string, CandidateAppInfo>> {
  const resp = await fetch(`${identityUrl()}/api/internal/allocation-candidates`, {
    headers: {
      'x-internal-service-token': internalToken(),
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) throw new Error(`Identity service error ${resp.status}`);
  const data = (await resp.json()) as { applications: CandidateAppInfo[] };
  const map = new Map<string, CandidateAppInfo>();
  for (const a of data.applications) {
    map.set(a.applicationNumber, a);
    map.set(a.id, a);
  }
  return map;
}

async function fetchAbsentApplicationIds(correlationId?: string): Promise<Set<string>> {
  const resp = await fetch(`${examOpsUrl()}/api/internal/attendance`, {
    headers: {
      'x-internal-service-token': internalToken(),
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) return new Set();
  const data = (await resp.json()) as { records: Array<{ applicationId: string; status: string }> };
  return new Set(data.records.filter((r) => r.status === 'ABSENT').map((r) => r.applicationId));
}

async function fetchMyIdentityApp(authHeader: string, correlationId?: string) {
  const resp = await fetch(`${identityUrl()}/api/applications/mine`, {
    headers: {
      authorization: authHeader,
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { profile: { id: string }; application: { id: string; applicationNumber: string } | null };
  return data;
}

// ============================================================================
// SCANNING & IMAGE INGESTION (Chunked/resumable, duplicate prevention, corrupt isolation)
// ============================================================================

app.get('/api/scanning/batches', authenticate, requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER), async (_req, res, next) => {
  try {
    const batches = await prisma.scanBatch.findMany({
      include: {
        hub: true,
        images: { orderBy: { uploadedAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json({ batches });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/scanning/batches',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER),
  async (req, res, next) => {
    try {
      const schema = z.object({
        batchKey: z.string().min(3),
        hubCode: z.string().default('HUB_PUNE'),
        shiftId: z.string(),
        totalExpected: z.number().int().nonnegative(),
      });
      const input = schema.parse(req.body);
      const hub = await prisma.scanningHub.findUnique({ where: { code: input.hubCode } });
      if (!hub) throw notFound(`Scanning hub ${input.hubCode} not found`);

      const existing = await prisma.scanBatch.findUnique({ where: { batchKey: input.batchKey } });
      if (existing) {
        res.json({ batch: existing, resumed: true });
        return;
      }

      const batch = await prisma.scanBatch.create({
        data: {
          batchKey: input.batchKey,
          hubId: hub.id,
          shiftId: input.shiftId,
          totalExpected: input.totalExpected,
          status: 'UPLOADING',
        },
      });
      res.status(201).json({ batch, resumed: false });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/scanning/batches/:batchId/upload',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER),
  async (req, res, next) => {
    try {
      const { batchId } = req.params;
      const schema = z.object({
        sheets: z
          .array(
            z.object({
              applicationNumber: z.string(),
              contentBase64: z.string(),
              expectedSha256: z.string().optional(),
              chunkIndex: z.number().int().min(1).default(1),
              chunkCount: z.number().int().min(1).default(1),
            }),
          )
          .min(1),
      });
      const input = schema.parse(req.body);

      const batch = await prisma.scanBatch.findUnique({ where: { id: batchId } });
      if (!batch) throw notFound('Scan batch not found');

      const appsMap = await fetchCandidateAppsMap(req.correlationId);
      const results: Array<{
        applicationNumber: string;
        status: string;
        duplicate?: boolean;
        isCorrupt?: boolean;
        reason?: string;
      }> = [];

      for (const item of input.sheets) {
        const logicalSheetKey = `${batch.shiftId}:${item.applicationNumber}`;
        const existingSheet = await prisma.sheetImage.findUnique({
          where: { logicalSheetKey },
        });
        if (existingSheet && existingSheet.chunksReceived >= existingSheet.chunkCount) {
          results.push({
            applicationNumber: item.applicationNumber,
            status: existingSheet.status,
            duplicate: true,
            isCorrupt: existingSheet.isCorrupt,
          });
          continue;
        }

        const rawBuf = Buffer.from(item.contentBase64, 'base64');
        const actualSha = sha256Hex(rawBuf);

        // Corrupt image detection: PNG header + valid PARIKSHAHUB_OMR_V1 JSON + checksum check
        let isCorrupt = false;
        let corruptReason: string | null = null;
        let extractedResponses: string[] = [];

        if (item.expectedSha256 && item.expectedSha256 !== actualSha) {
          isCorrupt = true;
          corruptReason = 'CHECKSUM_MISMATCH';
        } else if (rawBuf.length < 16) {
          isCorrupt = true;
          corruptReason = 'TRUNCATED_FILE';
        } else {
          const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          if (!rawBuf.subarray(0, 8).equals(pngMagic)) {
            isCorrupt = true;
            corruptReason = 'INVALID_IMAGE_HEADER';
          } else {
            try {
              const decoded = JSON.parse(rawBuf.subarray(8).toString('utf8')) as {
                magic?: string;
                responses?: string[];
              };
              if (decoded.magic !== 'PARIKSHAHUB_OMR_V1' || !Array.isArray(decoded.responses)) {
                isCorrupt = true;
                corruptReason = 'CORRUPT_OMR_PAYLOAD';
              } else {
                extractedResponses = decoded.responses;
              }
            } catch {
              isCorrupt = true;
              corruptReason = 'MALFORMED_IMAGE_METADATA';
            }
          }
        }

        const s3Key = `sheets/${batch.shiftId}/${item.applicationNumber}-${actualSha.slice(0, 10)}.omr`;
        await uploadObject(s3, s3Key, rawBuf, 'application/octet-stream');

        const appInfo = appsMap.get(item.applicationNumber);

        await runInTransaction(async (tx) => {
          const sheetImg = existingSheet
            ? await tx.sheetImage.update({
                where: { id: existingSheet.id },
                data: {
                  chunksReceived: item.chunkIndex,
                  isCorrupt,
                  corruptReason,
                  status: isCorrupt ? 'CORRUPT' : 'VALID',
                  s3Key,
                  sha256: actualSha,
                  fileSizeBytes: rawBuf.length,
                },
              })
            : await tx.sheetImage.create({
                data: {
                  batchId: batch.id,
                  logicalSheetKey,
                  applicationNumber: item.applicationNumber,
                  s3Key,
                  sha256: actualSha,
                  fileSizeBytes: rawBuf.length,
                  chunkCount: item.chunkCount,
                  chunksReceived: item.chunkIndex,
                  isCorrupt,
                  corruptReason,
                  status: isCorrupt ? 'CORRUPT' : 'VALID',
                },
              });

          if (!isCorrupt && appInfo && item.chunkIndex >= item.chunkCount) {
            const unreadable = extractedResponses
              .map((r, i) => (r === 'UNREADABLE' ? i + 1 : -1))
              .filter((q) => q > 0);
            const needsManualReview = unreadable.length > 0;

            await tx.answerSheet.upsert({
              where: { applicationId: appInfo.id },
              update: {},
              create: {
                applicationId: appInfo.id,
                applicationNumber: item.applicationNumber,
                shiftId: batch.shiftId,
                sheetImageId: sheetImg.id,
                extractedResponses,
                unreadableQuestions: unreadable,
                needsManualReview,
                reviewStatus: needsManualReview ? 'PENDING' : 'NOT_NEEDED',
              },
            });

            await enqueueOutboxEvent(tx, {
              aggregateType: 'SheetImage',
              aggregateId: sheetImg.id,
              eventType: 'SheetUploaded',
              eventVersion: 1,
              correlationId: req.correlationId,
              idempotencyKey: `SheetUploaded:${logicalSheetKey}`,
              payload: {
                sheetImageId: sheetImg.id,
                batchId: batch.id,
                applicationNumber: item.applicationNumber,
                shiftId: batch.shiftId,
                s3Key,
              },
            });
          }
        });

        results.push({
          applicationNumber: item.applicationNumber,
          status: isCorrupt ? 'CORRUPT' : 'VALID',
          isCorrupt,
          reason: corruptReason ?? undefined,
        });
      }

      // Recompute batch aggregates deterministically
      const counts = await prisma.sheetImage.groupBy({
        by: ['status'],
        where: { batchId: batch.id },
        _count: true,
      });
      const validCount = counts.find((c) => c.status === 'VALID')?._count ?? 0;
      const corruptCount = counts.find((c) => c.status === 'CORRUPT')?._count ?? 0;
      const uploadedCount = validCount + corruptCount;
      const batchStatus =
        uploadedCount >= batch.totalExpected
          ? corruptCount > 0
            ? 'PARTIAL_ERROR'
            : 'COMPLETED'
          : 'UPLOADING';

      const updatedBatch = await prisma.scanBatch.update({
        where: { id: batch.id },
        data: { uploadedCount, validCount, corruptCount, status: batchStatus },
      });

      res.json({ batch: updatedBatch, results });
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================================
// MANUAL SHEET REVIEW (Scenario 8)
// ============================================================================

app.get(
  '/api/sheets/reviews',
  authenticate,
  requireRole(ROLES.EXAM_OFFICER, ROLES.BOARD_ADMIN),
  async (_req, res, next) => {
    try {
      const sheets = await prisma.answerSheet.findMany({
        where: { needsManualReview: true },
        include: { reviews: true, sheetImage: true },
        orderBy: { createdAt: 'asc' },
      });
      res.json({ sheets });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/sheets/:id/review',
  authenticate,
  requireRole(ROLES.EXAM_OFFICER, ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        corrections: z.record(z.enum(['A', 'B', 'C', 'D', 'BLANK'])),
        notes: z.string().min(2),
      });
      const input = schema.parse(req.body);
      const sheet = await prisma.answerSheet.findUnique({ where: { id: req.params.id } });
      if (!sheet) throw notFound('Answer sheet not found');

      const responses = [...(sheet.extractedResponses as string[])];
      for (const [qStr, val] of Object.entries(input.corrections)) {
        const qNo = Number(qStr);
        if (qNo >= 1 && qNo <= TOTAL_QUESTIONS) {
          responses[qNo - 1] = val;
        }
      }

      const remainingUnreadable = responses
        .map((r, idx) => (r === 'UNREADABLE' ? idx + 1 : -1))
        .filter((q) => q > 0);
      if (remainingUnreadable.length > 0) {
        throw badRequest('UNREADABLE_REMAINS', `Questions ${remainingUnreadable.join(', ')} still unreadable`);
      }

      const updated = await runInTransaction(async (tx) => {
        await tx.answerSheetReview.create({
          data: {
            answerSheetId: sheet.id,
            reviewerId: req.user!.userId,
            correctedResponses: input.corrections,
            notes: input.notes,
          },
        });
        return tx.answerSheet.update({
          where: { id: sheet.id },
          data: {
            extractedResponses: responses,
            unreadableQuestions: [],
            reviewStatus: 'RESOLVED',
          },
        });
      });

      res.json({ answerSheet: updated });
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================================
// ANSWER KEYS & OBJECTIONS
// ============================================================================

app.get('/api/answer-keys', authenticate, async (_req, res, next) => {
  try {
    const keys = await prisma.answerKey.findMany({
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    res.json({ answerKeys: keys });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/answer-keys/:answerKeyId/revise',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        modifications: z
          .array(
            z.object({
              qNo: z.number().int().min(1).max(TOTAL_QUESTIONS),
              acceptedOptions: z.array(z.enum(['A', 'B', 'C', 'D'])),
              isDropped: z.boolean().default(false),
            }),
          )
          .min(1),
        markFinal: z.boolean().default(true),
      });
      const input = schema.parse(req.body);

      const key = await prisma.answerKey.findUnique({
        where: { id: req.params.answerKeyId },
        include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      });
      if (!key || key.versions.length === 0) throw notFound('Answer key not found');

      const prevVer = key.versions[0];
      const nextVersionNum = prevVer.version + 1;
      const questions = [...(prevVer.questions as unknown as KeyQuestion[])];
      for (const mod of input.modifications) {
        const idx = questions.findIndex((q) => q.qNo === mod.qNo);
        if (idx >= 0) {
          questions[idx] = mod;
        }
      }

      const result = await runInTransaction(async (tx) => {
        const newKeyVersion = await tx.answerKeyVersion.create({
          data: {
            answerKeyId: key.id,
            version: nextVersionNum,
            isProvisional: !input.markFinal,
            isFinal: input.markFinal,
            questions: questions as unknown as object,
            createdBy: req.user!.userId,
          },
        });

        await tx.answerKey.update({
          where: { id: key.id },
          data: { activeVersion: nextVersionNum },
        });

        // Create a NormalisationVersion + ScoringRun automatically for consistent reprocessing
        const normCount = await tx.normalisationVersion.count();
        const normVersion = await tx.normalisationVersion.create({
          data: {
            version: normCount + 1,
            formulaDescription:
              '((raw - shiftMean) / shiftStdDev) * overallStdDev + overallMean',
            shiftStats: {},
            overallMean: 0,
            overallStdDev: 0,
          },
        });

        const scoringRun = await tx.scoringRun.create({
          data: {
            idempotencyKey: `key-rev:${newKeyVersion.id}`,
            answerKeyVersionId: newKeyVersion.id,
            normalisationVersionId: normVersion.id,
            status: 'RUNNING',
          },
        });

        await enqueueOutboxEvent(tx, {
          aggregateType: 'AnswerKeyVersion',
          aggregateId: newKeyVersion.id,
          eventType: 'AnswerKeyRevised',
          eventVersion: 1,
          correlationId: req.correlationId,
          idempotencyKey: `AnswerKeyRevised:${newKeyVersion.id}`,
          payload: {
            answerKeyId: key.id,
            answerKeyVersionId: newKeyVersion.id,
            version: nextVersionNum,
            isFinal: input.markFinal,
            scoringRunId: scoringRun.id,
          },
        });

        await enqueueOutboxEvent(tx, {
          aggregateType: 'ScoringRun',
          aggregateId: scoringRun.id,
          eventType: 'ScoringRequested',
          eventVersion: 1,
          correlationId: req.correlationId,
          idempotencyKey: `ScoringRequested:${scoringRun.id}`,
          payload: {
            scoringRunId: scoringRun.id,
            answerKeyVersionId: newKeyVersion.id,
            normalisationVersionId: normVersion.id,
            reason: `ANSWER_KEY_REVISED_V${nextVersionNum}`,
          },
        });

        return { newKeyVersion, normVersion, scoringRun };
      });

      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// Objections (₹100 fee + expert review + exactly-once refund when upheld)
app.post('/api/objections', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const input = z
      .object({
        answerKeyVersionId: z.string(),
        questionNumber: z.number().int().min(1).max(TOTAL_QUESTIONS),
        claimedOption: z.enum(['A', 'B', 'C', 'D', 'DROP']),
        rationale: z.string().min(5).max(500),
      })
      .parse(req.body);

    const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
    if (!mine?.application) throw notFound('Candidate application not found');

    const objection = await prisma.objection.create({
      data: {
        applicationId: mine.application.id,
        candidateId: mine.profile.id,
        answerKeyVersionId: input.answerKeyVersionId,
        questionNumber: input.questionNumber,
        claimedOption: input.claimedOption,
        rationale: input.rationale,
        status: 'SUBMITTED',
      },
    });
    res.status(201).json({ objection });
  } catch (err) {
    next(err);
  }
});

app.get('/api/objections', authenticate, async (req, res, next) => {
  try {
    if (req.user?.role === ROLES.CANDIDATE) {
      const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
      const list = mine?.application
        ? await prisma.objection.findMany({
            where: { applicationId: mine.application.id },
            orderBy: { createdAt: 'desc' },
          })
        : [];
      res.json({ objections: list });
      return;
    }
    const list = await prisma.objection.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
    res.json({ count: list.length, objections: list });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/objections/:id/review',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const input = z
        .object({
          decision: z.enum(['UPHELD', 'REJECTED']),
          reviewNotes: z.string().min(2).default('Expert panel review'),
        })
        .parse(req.body);

      const objection = await prisma.objection.findUnique({ where: { id: req.params.id } });
      if (!objection) throw notFound('Objection not found');

      const updated = await prisma.objection.update({
        where: { id: objection.id },
        data: {
          status: input.decision,
          reviewedBy: req.user!.userId,
          reviewNotes: input.reviewNotes,
          reviewedAt: new Date(),
        },
      });

      let refundResult: unknown = null;
      if (input.decision === 'UPHELD' && objection.feePaymentId) {
        const resp = await fetch(`${paymentsUrl()}/api/payments/refunds`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-token': internalToken(),
            'x-correlation-id': req.correlationId ?? crypto.randomUUID(),
          },
          body: JSON.stringify({
            paymentId: objection.feePaymentId,
            objectionId: objection.id,
            reason: `Objection Q${objection.questionNumber} upheld`,
          }),
        });
        if (resp.ok) {
          refundResult = await resp.json();
        }
      }

      res.json({ objection: updated, refund: refundResult });
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================================
// SCORING RUNS
// ============================================================================

app.post(
  '/api/scoring/runs',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const input = z
        .object({
          answerKeyVersionId: z.string().optional(),
          idempotencyKey: z.string().optional(),
          markKeyFinal: z.boolean().default(true),
        })
        .parse(req.body ?? {});

      let keyVersion = input.answerKeyVersionId
        ? await prisma.answerKeyVersion.findUnique({ where: { id: input.answerKeyVersionId } })
        : await prisma.answerKeyVersion.findFirst({ orderBy: { createdAt: 'desc' } });

      if (!keyVersion) throw notFound('Answer key version not found');

      if (input.markKeyFinal && !keyVersion.isFinal) {
        keyVersion = await prisma.answerKeyVersion.update({
          where: { id: keyVersion.id },
          data: { isFinal: true, isProvisional: false },
        });
      }

      const idempotencyKey = input.idempotencyKey ?? `manual-score:${keyVersion.id}:${Date.now()}`;
      const existing = await prisma.scoringRun.findUnique({ where: { idempotencyKey } });
      if (existing) {
        res.json({ scoringRun: existing, idempotentReplay: true });
        return;
      }

      const result = await runInTransaction(async (tx) => {
        const normCount = await tx.normalisationVersion.count();
        const normVersion = await tx.normalisationVersion.create({
          data: {
            version: normCount + 1,
            formulaDescription:
              '((raw - shiftMean) / shiftStdDev) * overallStdDev + overallMean',
            shiftStats: {},
            overallMean: 0,
            overallStdDev: 0,
          },
        });

        const scoringRun = await tx.scoringRun.create({
          data: {
            idempotencyKey,
            answerKeyVersionId: keyVersion!.id,
            normalisationVersionId: normVersion.id,
            status: 'RUNNING',
          },
        });

        await enqueueOutboxEvent(tx, {
          aggregateType: 'ScoringRun',
          aggregateId: scoringRun.id,
          eventType: 'ScoringRequested',
          eventVersion: 1,
          correlationId: req.correlationId,
          idempotencyKey: `ScoringRequested:${scoringRun.id}`,
          payload: {
            scoringRunId: scoringRun.id,
            answerKeyVersionId: keyVersion!.id,
            normalisationVersionId: normVersion.id,
            reason: 'ADMIN_SCORING_RUN',
          },
        });

        return { scoringRun, normVersion };
      });

      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/scoring/runs', authenticate, requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER), async (_req, res, next) => {
  try {
    const runs = await prisma.scoringRun.findMany({
      include: { answerKeyVersion: true, normalisationVersion: true },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
    res.json({ runs });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// ATOMIC RESULT PUBLICATION, REVISION & INDEPENDENT READ MODEL
// ============================================================================

async function refreshRedisResultCache(publicationId: string) {
  const pub = await prisma.resultPublication.findUnique({
    where: { id: publicationId },
    include: { entries: { orderBy: { rank: 'asc' } } },
  });
  if (!pub) return;

  await redis.set(
    'results:active:meta',
    JSON.stringify({
      publicationId: pub.id,
      revisionNumber: pub.revisionNumber,
      announcedAt: pub.announcedAt.toISOString(),
      publishedAt: pub.publishedAt?.toISOString() ?? null,
      totalCandidates: pub.entries.length,
    }),
    'EX',
    3600,
  );

  const pipeline = redis.pipeline();
  for (const entry of pub.entries) {
    const payload = JSON.stringify({
      publicationId: pub.id,
      revisionNumber: pub.revisionNumber,
      announcedAt: pub.announcedAt.toISOString(),
      rank: entry.rank,
      applicationId: entry.applicationId,
      applicationNumber: entry.applicationNumber,
      candidateName: entry.candidateName,
      shiftId: entry.shiftId,
      rawMarks: Number(entry.rawMarks),
      normalisedMarks: Number(entry.normalisedMarks),
      correctCount: entry.correctCount,
      wrongCount: entry.wrongCount,
      sheetImageId: entry.sheetImageId,
      answerKeyVersion: entry.answerKeyVersion,
      normalisationVersion: entry.normalisationVersion,
      departmentAllocated: entry.departmentAllocated,
    });
    pipeline.set(`results:active:appno:${entry.applicationNumber}`, payload, 'EX', 3600);
    pipeline.set(`results:active:appid:${entry.applicationId}`, payload, 'EX', 3600);
  }
  await pipeline.exec();
}

async function validatePrePublicationGates(scoringRunId: string) {
  const run = await prisma.scoringRun.findUnique({
    where: { id: scoringRunId },
    include: { answerKeyVersion: true, normalisationVersion: true, scores: true },
  });
  if (!run) throw notFound('Scoring run not found');
  if (run.status !== 'COMPLETED') {
    throw badRequest('SCORING_INCOMPLETE', `Scoring run status is ${run.status}, expected COMPLETED`);
  }
  if (!run.answerKeyVersion.isFinal) {
    throw badRequest('KEY_NOT_FINAL', 'Results can only be published against a final answer key version');
  }

  const pendingReviews = await prisma.answerSheet.count({
    where: { needsManualReview: true, reviewStatus: 'PENDING' },
  });
  if (pendingReviews > 0) {
    throw badRequest('PENDING_MANUAL_REVIEWS', `${pendingReviews} unreadable answer sheet(s) still await manual review`);
  }

  const absentIds = await fetchAbsentApplicationIds();
  const nonAbsentSheets = await prisma.answerSheet.findMany({
    where: { applicationId: { notIn: Array.from(absentIds) } },
    select: { id: true },
  });

  const scoredSheetIds = new Set(run.scores.map((s) => s.answerSheetId));
  const missing = nonAbsentSheets.filter((s) => !scoredSheetIds.has(s.id));
  if (missing.length > 0) {
    throw badRequest('UNSCORED_SHEETS_EXIST', `${missing.length} non-absent sheet(s) have not been scored in run ${run.id}`);
  }
  if (run.scores.length === 0) {
    throw badRequest('NO_SCORES', 'Cannot publish empty result set');
  }

  return run;
}

app.post(
  '/api/results/publish',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const input = z
        .object({
          scoringRunId: z.string(),
          announcedAt: z.string().datetime().optional(),
          reason: z.string().optional(),
        })
        .parse(req.body);

      const run = await validatePrePublicationGates(input.scoringRunId);
      const appsMap = await fetchCandidateAppsMap(req.correlationId);

      const scoreInputs: NormalisedSheetScore[] = run.scores.map((s) => {
        const appInfo = appsMap.get(s.applicationId);
        return {
          answerSheetId: s.answerSheetId,
          applicationId: s.applicationId,
          applicationNumber: appInfo?.applicationNumber ?? s.applicationId,
          candidateName: appInfo?.candidate.fullName ?? 'Candidate',
          dateOfBirth: appInfo ? new Date(appInfo.candidate.dateOfBirth) : new Date('1999-01-01'),
          departmentPreference: appInfo?.candidate.departmentPreference ?? 'DEPT_REVENUE',
          shiftId: s.shiftId,
          sheetImageId: s.sheetImageId,
          correctCount: s.correctCount,
          wrongCount: s.wrongCount,
          blankCount: s.blankCount,
          droppedAwardedCount: s.droppedAwardedCount,
          rawMarks: Number(s.rawMarks),
          normalisedMarks: Number(s.normalisedMarks),
        };
      });

      const ranked = rankMeritList(scoreInputs);
      const now = await clock.now();
      const announcedAt = input.announcedAt ? new Date(input.announcedAt) : now;

      const latestPub = await prisma.resultPublication.findFirst({
        orderBy: { revisionNumber: 'desc' },
      });
      const nextRev = (latestPub?.revisionNumber ?? 0) + 1;
      const isRevision = nextRev > 1;

      const publication = await runInTransaction(async (tx) => {
        // Deactivate previous active publication & entries atomically
        if (latestPub) {
          await tx.resultPublication.updateMany({
            where: { isActive: true },
            data: { isActive: false, status: 'SUPERSEDED' },
          });
          await tx.meritListEntry.updateMany({
            where: { isActive: true },
            data: { isActive: false },
          });
          await tx.departmentSelection.updateMany({
            where: { status: 'ACTIVE' },
            data: { status: 'SUPERSEDED' },
          });
        }

        const pub = await tx.resultPublication.create({
          data: {
            revisionNumber: nextRev,
            scoringRunId: run.id,
            answerKeyVersionId: run.answerKeyVersionId,
            normalisationVersionId: run.normalisationVersionId,
            announcedAt,
            publishedAt: now,
            isActive: true,
            status: 'PUBLISHED',
            publishedBy: req.user!.userId,
          },
        });

        const meritList = await tx.meritList.create({
          data: {
            publicationId: pub.id,
            revisionNumber: nextRev,
            totalCandidates: ranked.length,
          },
        });

        const affectedDepartments = new Set<string>();
        for (const item of ranked) {
          affectedDepartments.add(item.departmentPreference);
          await tx.meritListEntry.create({
            data: {
              meritListId: meritList.id,
              publicationId: pub.id,
              revisionNumber: nextRev,
              rank: item.rank,
              applicationId: item.applicationId,
              applicationNumber: item.applicationNumber,
              candidateName: item.candidateName,
              dateOfBirth: item.dateOfBirth,
              shiftId: item.shiftId,
              rawMarks: item.rawMarks,
              normalisedMarks: item.normalisedMarks,
              wrongCount: item.wrongCount,
              correctCount: item.correctCount,
              sheetImageId: item.sheetImageId,
              answerKeyVersion: run.answerKeyVersion.version,
              normalisationVersion: run.normalisationVersion.version,
              departmentAllocated: item.departmentPreference,
              isActive: true,
            },
          });

          await tx.departmentSelection.create({
            data: {
              publicationId: pub.id,
              revisionNumber: nextRev,
              departmentCode: item.departmentPreference,
              applicationId: item.applicationId,
              applicationNumber: item.applicationNumber,
              candidateName: item.candidateName,
              rank: item.rank,
              normalisedMarks: item.normalisedMarks,
              status: 'ACTIVE',
            },
          });
        }

        if (isRevision) {
          await tx.resultRevision.create({
            data: {
              revisionNumber: nextRev,
              previousRevisionNumber: latestPub?.revisionNumber ?? null,
              reason: input.reason ?? 'Revised merit list publication',
              affectedCandidatesCount: ranked.length,
              affectedDepartments: Array.from(affectedDepartments),
              createdBy: req.user!.userId,
            },
          });
        }

        await enqueueOutboxEvent(tx, {
          aggregateType: 'ResultPublication',
          aggregateId: pub.id,
          eventType: isRevision ? 'ResultRevised' : 'ResultPublished',
          eventVersion: 2,
          correlationId: req.correlationId,
          idempotencyKey: `${isRevision ? 'ResultRevised' : 'ResultPublished'}:${pub.id}:v${nextRev}`,
          payload: {
            publicationId: pub.id,
            revisionNumber: nextRev,
            isRevision,
            reason: input.reason,
            affectedApplicationIds: ranked.map((r) => r.applicationId),
            affectedDepartments: Array.from(affectedDepartments),
            schemaTag: 'v2',
            meritListTotal: ranked.length,
          },
        });

        await recordAuditLog(tx, {
          service: 'assessment-results',
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: isRevision ? 'RESULT_REVISED' : 'RESULT_PUBLISHED',
          resourceType: 'ResultPublication',
          resourceId: pub.id,
          correlationId: req.correlationId ?? crypto.randomUUID(),
          details: { revisionNumber: nextRev, totalCandidates: ranked.length },
        });

        return pub;
      });

      await refreshRedisResultCache(publication.id);

      res.status(201).json({ publication, totalRanked: ranked.length });
    } catch (err) {
      next(err);
    }
  },
);

// Public / Candidate Result Lookup (Read model + Redis cache + publication time gate)
app.get('/api/results/lookup', async (req, res, next) => {
  try {
    const applicationNumber =
      typeof req.query.applicationNumber === 'string' ? req.query.applicationNumber.trim() : '';
    if (!applicationNumber) {
      throw badRequest('MISSING_APPLICATION_NUMBER', 'Query parameter applicationNumber is required');
    }

    const now = await clock.now();
    const metaRaw = await redis.get('results:active:meta');
    if (metaRaw) {
      const meta = JSON.parse(metaRaw) as { announcedAt: string };
      if (now < new Date(meta.announcedAt)) {
        res.status(403).json({
          code: 'RESULTS_NOT_YET_AVAILABLE',
          message: `Results will be accessible from ${meta.announcedAt}`,
          announcedAt: meta.announcedAt,
          currentTime: now.toISOString(),
        });
        return;
      }
      const cached = await redis.get(`results:active:appno:${applicationNumber}`);
      if (cached) {
        res.setHeader('x-cache', 'HIT');
        res.json({ result: JSON.parse(cached) });
        return;
      }
    }

    const activePub = await prisma.resultPublication.findFirst({
      where: { isActive: true, status: 'PUBLISHED' },
    });
    if (!activePub) {
      throw notFound('No active published results found');
    }
    if (now < activePub.announcedAt) {
      res.status(403).json({
        code: 'RESULTS_NOT_YET_AVAILABLE',
        message: `Results will be accessible from ${activePub.announcedAt.toISOString()}`,
        announcedAt: activePub.announcedAt.toISOString(),
        currentTime: now.toISOString(),
      });
      return;
    }

    const entry = await prisma.meritListEntry.findFirst({
      where: { publicationId: activePub.id, applicationNumber, isActive: true },
    });
    if (!entry) throw notFound('Result entry not found for applicationNumber');

    res.setHeader('x-cache', 'MISS');
    res.json({
      result: {
        publicationId: activePub.id,
        revisionNumber: activePub.revisionNumber,
        announcedAt: activePub.announcedAt.toISOString(),
        rank: entry.rank,
        applicationId: entry.applicationId,
        applicationNumber: entry.applicationNumber,
        candidateName: entry.candidateName,
        shiftId: entry.shiftId,
        rawMarks: Number(entry.rawMarks),
        normalisedMarks: Number(entry.normalisedMarks),
        correctCount: entry.correctCount,
        wrongCount: entry.wrongCount,
        sheetImageId: entry.sheetImageId,
        answerKeyVersion: entry.answerKeyVersion,
        normalisationVersion: entry.normalisationVersion,
        departmentAllocated: entry.departmentAllocated,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/results/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
    if (!mine?.application) {
      res.json({ result: null, revisions: [] });
      return;
    }
    const now = await clock.now();
    const activePub = await prisma.resultPublication.findFirst({
      where: { isActive: true, status: 'PUBLISHED' },
    });
    if (!activePub) {
      res.json({ result: null, revisions: [] });
      return;
    }
    if (now < activePub.announcedAt) {
      res.status(403).json({
        code: 'RESULTS_NOT_YET_AVAILABLE',
        message: `Results will be accessible from ${activePub.announcedAt.toISOString()}`,
      });
      return;
    }

    const [entry, revisions] = await Promise.all([
      prisma.meritListEntry.findFirst({
        where: { publicationId: activePub.id, applicationId: mine.application.id },
      }),
      prisma.resultRevision.findMany({ orderBy: { revisionNumber: 'desc' } }),
    ]);

    res.json({ result: entry, publication: activePub, revisions });
  } catch (err) {
    next(err);
  }
});

app.get(
  '/api/results/merit-list',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER, ROLES.DEPARTMENT_USER),
  async (req, res, next) => {
    try {
      const revision = req.query.revision ? Number(req.query.revision) : undefined;
      const pub = revision
        ? await prisma.resultPublication.findUnique({ where: { revisionNumber: revision } })
        : await prisma.resultPublication.findFirst({ where: { isActive: true } });

      if (!pub) {
        res.json({ publication: null, entries: [], revisions: [] });
        return;
      }

      const [entries, revisions] = await Promise.all([
        prisma.meritListEntry.findMany({
          where: {
            publicationId: pub.id,
            ...(req.user?.role === ROLES.DEPARTMENT_USER && req.user.departmentCode
              ? { departmentAllocated: req.user.departmentCode }
              : {}),
          },
          orderBy: { rank: 'asc' },
        }),
        prisma.resultRevision.findMany({ orderBy: { revisionNumber: 'desc' } }),
      ]);

      res.json({ publication: pub, entries, revisions });
    } catch (err) {
      next(err);
    }
  },
);

app.get(
  '/api/results/department-selections',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.DEPARTMENT_USER),
  async (req, res, next) => {
    try {
      const deptCode =
        req.user?.role === ROLES.DEPARTMENT_USER
          ? req.user.departmentCode
          : typeof req.query.departmentCode === 'string'
            ? req.query.departmentCode
            : undefined;

      const selections = await prisma.departmentSelection.findMany({
        where: {
          ...(deptCode ? { departmentCode: deptCode } : {}),
        },
        orderBy: [{ revisionNumber: 'desc' }, { rank: 'asc' }],
      });
      res.json({ selections });
    } catch (err) {
      next(err);
    }
  },
);

// Injectable clock control for testing & scenarios (pre-publication time gating)
app.post(
  '/api/admin/clock',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const { isoTimestamp } = z
        .object({ isoTimestamp: z.string().datetime().nullable() })
        .parse(req.body);
      await setGlobalTestClock(redis, isoTimestamp);
      const current = await clock.now();
      res.json({ testClock: isoTimestamp, effectiveNow: current.toISOString() });
    } catch (err) {
      next(err);
    }
  },
);

finalizeErrorHandlers();

const port = Number(process.env.ASSESSMENT_PORT ?? 4004);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'assessment-results service listening');
});
