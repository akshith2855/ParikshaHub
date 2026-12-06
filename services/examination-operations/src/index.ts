import 'dotenv/config';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  authenticate,
  badRequest,
  computeDeterministicAllocation,
  createRedisClient,
  createS3Client,
  createServiceApp,
  downloadObject,
  forbidden,
  notFound,
  requireRole,
  ROLES,
  type AllocationApplicant,
} from '@parikshahub/contracts';
import {
  enqueueOutboxEvent,
  prisma,
  recordAuditLog,
  runInTransaction,
} from '@parikshahub/database';

const redis = createRedisClient('examination-operations');
const s3 = createS3Client();
const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'examination-operations',
  readinessCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();
    return { ok: true };
  },
});

interface IdentityAppDTO {
  id: string;
  applicationNumber: string;
  candidateId: string;
  status: string;
  submittedAt: string | null;
  candidate: {
    id: string;
    fullName: string;
    dateOfBirth: string;
    phone: string;
    departmentPreference: string;
    photos: Array<{ version: number; s3Key: string }>;
  };
  preferences: Array<{ rank: number; districtCode: string }>;
  accessibility: {
    requiresWheelchair: boolean;
    requiresScribe: boolean;
    requiresGroundFloor: boolean;
  } | null;
}

async function fetchAllocationCandidates(correlationId?: string): Promise<IdentityAppDTO[]> {
  const resp = await fetch(`${identityUrl()}/api/internal/allocation-candidates`, {
    headers: {
      'x-internal-service-token': internalToken(),
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch candidates from identity service: ${resp.status}`);
  }
  const data = (await resp.json()) as { applications: IdentityAppDTO[] };
  return data.applications;
}

async function fetchMyIdentityApp(authHeader: string, correlationId?: string) {
  const resp = await fetch(`${identityUrl()}/api/applications/mine`, {
    headers: {
      authorization: authHeader,
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { profile: { id: string }; application: { id: string } | null };
  return data;
}

app.get('/api/districts', async (_req, res, next) => {
  try {
    const districts = await prisma.district.findMany({ orderBy: { code: 'asc' } });
    res.json({ districts });
  } catch (err) {
    next(err);
  }
});

app.get('/api/centres', authenticate, async (_req, res, next) => {
  try {
    const centres = await prisma.examinationCentre.findMany({
      include: { shifts: { orderBy: { shiftCode: 'asc' } } },
      orderBy: [{ districtCode: 'asc' }, { code: 'asc' }],
    });
    res.json({ centres });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/centres',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        code: z.string().min(3),
        name: z.string().min(3),
        districtCode: z.string().min(2),
        address: z.string().min(3),
        hasWheelchairAccess: z.boolean().default(true),
        hasGroundFloor: z.boolean().default(true),
        shifts: z
          .array(
            z.object({
              shiftCode: z.string(),
              examDate: z.string(),
              startTime: z.string(),
              endTime: z.string(),
              capacity: z.number().int().positive(),
            }),
          )
          .min(1),
      });
      const input = schema.parse(req.body);
      const centre = await prisma.examinationCentre.create({
        data: {
          code: input.code,
          name: input.name,
          districtCode: input.districtCode,
          address: input.address,
          hasWheelchairAccess: input.hasWheelchairAccess,
          hasGroundFloor: input.hasGroundFloor,
          shifts: {
            create: input.shifts.map((s) => ({
              shiftCode: s.shiftCode,
              examDate: new Date(`${s.examDate}T00:00:00.000Z`),
              startTime: s.startTime,
              endTime: s.endTime,
              capacity: s.capacity,
            })),
          },
        },
        include: { shifts: true },
      });
      res.status(201).json({ centre });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/allocations/run',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        seed: z.string().min(1).default('PARIKSHA-2026-SEED-01'),
      });
      const { seed } = schema.parse(req.body ?? {});

      const allApps = await fetchAllocationCandidates(req.correlationId);
      const existingActive = await prisma.seatAllocation.findMany({
        where: { status: 'ACTIVE' },
        select: { applicationId: true },
      });
      const alreadyAllocatedSet = new Set(existingActive.map((a) => a.applicationId));

      const pendingApps: AllocationApplicant[] = allApps
        .filter((a) => !alreadyAllocatedSet.has(a.id))
        .map((a) => ({
          applicationId: a.id,
          candidateId: a.candidateId,
          submittedAt: a.submittedAt ? new Date(a.submittedAt) : new Date(0),
          preferences: a.preferences,
          requiresWheelchair: a.accessibility?.requiresWheelchair ?? false,
          requiresGroundFloor: a.accessibility?.requiresGroundFloor ?? false,
          requiresScribe: a.accessibility?.requiresScribe ?? false,
        }));

      const shifts = await prisma.centreShift.findMany({
        where: { status: 'ACTIVE', centre: { status: 'ACTIVE' } },
        include: { centre: true },
      });

      const plan = computeDeterministicAllocation(
        pendingApps,
        shifts.map((s) => ({
          centreId: s.centreId,
          centreCode: s.centre.code,
          districtCode: s.centre.districtCode,
          hasWheelchairAccess: s.centre.hasWheelchairAccess,
          hasGroundFloor: s.centre.hasGroundFloor,
          shiftId: s.id,
          shiftCode: s.shiftCode,
          capacity: s.capacity,
          allocatedCount: s.allocatedCount,
          status: s.status as 'ACTIVE' | 'CANCELLED',
        })),
        seed,
      );

      const run = await runInTransaction(async (tx) => {
        const runRec = await tx.allocationRun.create({
          data: {
            seed,
            status: 'COMPLETED',
            totalApplicants: pendingApps.length,
            allocatedCount: plan.allocations.length,
            unallocatedCount: plan.unallocatedApplicationIds.length,
            triggeredBy: req.user?.userId ?? 'system',
            completedAt: new Date(),
          },
        });

        const shiftIncrementMap = new Map<string, number>();
        for (const alloc of plan.allocations) {
          shiftIncrementMap.set(alloc.shiftId, (shiftIncrementMap.get(alloc.shiftId) ?? 0) + 1);
          const createdAlloc = await tx.seatAllocation.create({
            data: {
              applicationId: alloc.applicationId,
              candidateId: alloc.candidateId,
              runId: runRec.id,
              centreId: alloc.centreId,
              shiftId: alloc.shiftId,
              seatNumber: alloc.seatNumber,
              preferenceMatched: alloc.preferenceMatched,
              status: 'ACTIVE',
            },
          });

          await enqueueOutboxEvent(tx, {
            aggregateType: 'SeatAllocation',
            aggregateId: createdAlloc.id,
            eventType: 'SeatAllocated',
            eventVersion: 1,
            correlationId: req.correlationId,
            idempotencyKey: `SeatAllocated:${createdAlloc.id}`,
            payload: {
              allocationId: createdAlloc.id,
              runId: runRec.id,
              applicationId: alloc.applicationId,
              candidateId: alloc.candidateId,
              centreId: alloc.centreId,
              shiftId: alloc.shiftId,
              seatNumber: alloc.seatNumber,
            },
          });
        }

        for (const [shiftId, count] of shiftIncrementMap.entries()) {
          await tx.centreShift.update({
            where: { id: shiftId },
            data: { allocatedCount: { increment: count } },
          });
        }

        await recordAuditLog(tx, {
          service: 'examination-operations',
          actorId: req.user?.userId ?? 'system',
          actorRole: req.user?.role ?? 'SYSTEM',
          action: 'ALLOCATION_RUN_EXECUTED',
          resourceType: 'AllocationRun',
          resourceId: runRec.id,
          correlationId: req.correlationId ?? crypto.randomUUID(),
          details: {
            seed,
            allocatedCount: plan.allocations.length,
            unallocatedCount: plan.unallocatedApplicationIds.length,
          },
        });

        return runRec;
      });

      // Update application statuses via Identity service
      await Promise.all(
        plan.allocations.map((a) =>
          fetch(`${identityUrl()}/api/internal/applications/${a.applicationId}/status`, {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              'x-internal-service-token': internalToken(),
            },
            body: JSON.stringify({ status: 'SEAT_ALLOCATED' }),
          }).catch(() => {}),
        ),
      );

      res.status(201).json({
        run,
        allocatedCount: plan.allocations.length,
        unallocatedApplicationIds: plan.unallocatedApplicationIds,
      });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/centres/:centreId/cancel',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const { centreId } = req.params;
      const { reason, seed } = z
        .object({
          reason: z.string().min(3).default('Centre unavailable / administrative cancellation'),
          seed: z.string().default('REALLOC-2026-SEED-01'),
        })
        .parse(req.body ?? {});

      const centre = await prisma.examinationCentre.findUnique({
        where: { id: centreId },
        include: { shifts: true },
      });
      if (!centre) throw notFound('Centre not found');

      const affectedAllocations = await prisma.seatAllocation.findMany({
        where: { centreId, status: 'ACTIVE' },
      });

      const allApps = await fetchAllocationCandidates(req.correlationId);
      const appMap = new Map(allApps.map((a) => [a.id, a]));

      const affectedApplicants: AllocationApplicant[] = affectedAllocations
        .map((alloc) => appMap.get(alloc.applicationId))
        .filter((a): a is IdentityAppDTO => Boolean(a))
        .map((a) => ({
          applicationId: a.id,
          candidateId: a.candidateId,
          submittedAt: a.submittedAt ? new Date(a.submittedAt) : new Date(0),
          preferences: a.preferences,
          requiresWheelchair: a.accessibility?.requiresWheelchair ?? false,
          requiresGroundFloor: a.accessibility?.requiresGroundFloor ?? false,
          requiresScribe: a.accessibility?.requiresScribe ?? false,
        }));

      const activeShifts = await prisma.centreShift.findMany({
        where: {
          status: 'ACTIVE',
          centreId: { not: centreId },
          centre: { status: 'ACTIVE' },
        },
        include: { centre: true },
      });

      const plan = computeDeterministicAllocation(
        affectedApplicants,
        activeShifts.map((s) => ({
          centreId: s.centreId,
          centreCode: s.centre.code,
          districtCode: s.centre.districtCode,
          hasWheelchairAccess: s.centre.hasWheelchairAccess,
          hasGroundFloor: s.centre.hasGroundFloor,
          shiftId: s.id,
          shiftCode: s.shiftCode,
          capacity: s.capacity,
          allocatedCount: s.allocatedCount,
          status: s.status as 'ACTIVE' | 'CANCELLED',
        })),
        seed,
      );

      const result = await runInTransaction(async (tx) => {
        await tx.examinationCentre.update({
          where: { id: centreId },
          data: { status: 'CANCELLED' },
        });
        await tx.centreShift.updateMany({
          where: { centreId },
          data: { status: 'CANCELLED', allocatedCount: 0 },
        });

        for (const oldAlloc of affectedAllocations) {
          await tx.seatAllocation.update({
            where: { id: oldAlloc.id },
            data: { status: 'REALLOCATED', cancelledAt: new Date(), version: { increment: 1 } },
          });

          const card = await tx.admitCard.findUnique({ where: { applicationId: oldAlloc.applicationId } });
          if (card) {
            await tx.admitCardVersion.updateMany({
              where: { admitCardId: card.id, isValid: true },
              data: { isValid: false, invalidatedReason: 'CENTRE_CANCELLED' },
            });
            await tx.admitCard.update({
              where: { id: card.id },
              data: { status: 'INVALIDATED' },
            });
          }
        }

        const runRec = await tx.allocationRun.create({
          data: {
            seed,
            status: 'COMPLETED',
            totalApplicants: affectedApplicants.length,
            allocatedCount: plan.allocations.length,
            unallocatedCount: plan.unallocatedApplicationIds.length,
            triggeredBy: req.user?.userId ?? 'system',
            completedAt: new Date(),
          },
        });

        const shiftInc = new Map<string, number>();
        for (const newAlloc of plan.allocations) {
          shiftInc.set(newAlloc.shiftId, (shiftInc.get(newAlloc.shiftId) ?? 0) + 1);
          const created = await tx.seatAllocation.create({
            data: {
              applicationId: newAlloc.applicationId,
              candidateId: newAlloc.candidateId,
              runId: runRec.id,
              centreId: newAlloc.centreId,
              shiftId: newAlloc.shiftId,
              seatNumber: newAlloc.seatNumber,
              preferenceMatched: newAlloc.preferenceMatched,
              status: 'ACTIVE',
            },
          });

          // If candidate previously had an admit card, issue priority regeneration
          const existingCard = await tx.admitCard.findUnique({
            where: { applicationId: newAlloc.applicationId },
          });
          if (existingCard) {
            const nextVer = existingCard.activeVersion + 1;
            const qrToken = `QR-${newAlloc.applicationId}-V${nextVer}-${crypto.randomUUID().slice(0, 8)}`;
            await tx.admitCard.update({
              where: { id: existingCard.id },
              data: {
                allocationId: created.id,
                activeVersion: nextVer,
                qrToken,
                status: 'PENDING',
              },
            });
            await tx.admitCardVersion.create({
              data: {
                admitCardId: existingCard.id,
                version: nextVer,
                qrToken,
                shiftId: newAlloc.shiftId,
                isValid: true,
              },
            });
            await enqueueOutboxEvent(tx, {
              aggregateType: 'AdmitCard',
              aggregateId: existingCard.id,
              eventType: 'AdmitCardRequested',
              eventVersion: 1,
              correlationId: req.correlationId,
              idempotencyKey: `AdmitCardRequested:${existingCard.id}:v${nextVer}`,
              payload: {
                admitCardId: existingCard.id,
                applicationId: newAlloc.applicationId,
                candidateId: newAlloc.candidateId,
                allocationId: created.id,
                version: nextVer,
                priority: 'PRIORITY',
                reason: 'CENTRE_REALLOCATED',
              },
            });
          }
        }

        for (const [shiftId, inc] of shiftInc.entries()) {
          await tx.centreShift.update({
            where: { id: shiftId },
            data: { allocatedCount: { increment: inc } },
          });
        }

        await enqueueOutboxEvent(tx, {
          aggregateType: 'ExaminationCentre',
          aggregateId: centreId,
          eventType: 'CentreCancelled',
          eventVersion: 1,
          correlationId: req.correlationId,
          idempotencyKey: `CentreCancelled:${centreId}:${runRec.id}`,
          payload: {
            centreId,
            reason,
            affectedApplicationIds: affectedAllocations.map((a) => a.applicationId),
          },
        });

        return {
          cancelledCentreId: centreId,
          affectedCount: affectedAllocations.length,
          reallocatedCount: plan.allocations.length,
          unallocatedApplicationIds: plan.unallocatedApplicationIds,
          runId: runRec.id,
        };
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/allocations/runs', authenticate, requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER), async (_req, res, next) => {
  try {
    const runs = await prisma.allocationRun.findMany({ orderBy: { startedAt: 'desc' }, take: 50 });
    res.json({ runs });
  } catch (err) {
    next(err);
  }
});

app.get('/api/allocations', authenticate, requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER), async (_req, res, next) => {
  try {
    const allocations = await prisma.seatAllocation.findMany({
      where: { status: 'ACTIVE' },
      include: { shift: { include: { centre: true } } },
      orderBy: { allocatedAt: 'asc' },
    });
    res.json({ count: allocations.length, allocations });
  } catch (err) {
    next(err);
  }
});

app.get('/api/allocations/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
    if (!mine?.application) {
      res.json({ allocation: null });
      return;
    }
    const allocation = await prisma.seatAllocation.findFirst({
      where: { applicationId: mine.application.id, status: 'ACTIVE' },
      include: { shift: { include: { centre: true } } },
    });
    res.json({ allocation });
  } catch (err) {
    next(err);
  }
});

// Admit card bulk generation
app.post(
  '/api/admit-cards/generate-bulk',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const activeAllocations = await prisma.seatAllocation.findMany({
        where: { status: 'ACTIVE' },
      });

      const queued: string[] = [];
      await runInTransaction(async (tx) => {
        for (const alloc of activeAllocations) {
          let card = await tx.admitCard.findUnique({ where: { applicationId: alloc.applicationId } });
          if (card && card.status === 'READY' && card.allocationId === alloc.id) {
            continue;
          }
          if (!card) {
            const qrToken = `QR-${alloc.applicationId}-V1-${crypto.randomUUID().slice(0, 8)}`;
            card = await tx.admitCard.create({
              data: {
                applicationId: alloc.applicationId,
                candidateId: alloc.candidateId,
                allocationId: alloc.id,
                activeVersion: 1,
                qrToken,
                status: 'PENDING',
              },
            });
            await tx.admitCardVersion.create({
              data: {
                admitCardId: card.id,
                version: 1,
                qrToken,
                shiftId: alloc.shiftId,
                isValid: true,
              },
            });
          } else {
            await tx.admitCard.update({
              where: { id: card.id },
              data: { status: 'PENDING', allocationId: alloc.id },
            });
          }

          await enqueueOutboxEvent(tx, {
            aggregateType: 'AdmitCard',
            aggregateId: card.id,
            eventType: 'AdmitCardRequested',
            eventVersion: 1,
            correlationId: req.correlationId,
            idempotencyKey: `AdmitCardRequested:${card.id}:v${card.activeVersion}:${Date.now()}`,
            payload: {
              admitCardId: card.id,
              applicationId: alloc.applicationId,
              candidateId: alloc.candidateId,
              allocationId: alloc.id,
              version: card.activeVersion,
              priority: 'BULK',
              reason: 'BULK_GENERATION',
            },
          });
          queued.push(card.id);
        }
      });

      res.status(202).json({ queuedCount: queued.length, admitCardIds: queued });
    } catch (err) {
      next(err);
    }
  },
);

// Priority regeneration (photo update or admin trigger)
async function handlePriorityRegeneration(applicationId: string, photoVersion: number, reason: string, correlationId?: string) {
  const alloc = await prisma.seatAllocation.findFirst({
    where: { applicationId, status: 'ACTIVE' },
  });
  if (!alloc) throw notFound('No active seat allocation found for application');

  return runInTransaction(async (tx) => {
    let card = await tx.admitCard.findUnique({ where: { applicationId } });
    const nextVersion = card ? card.activeVersion + 1 : 1;
    const qrToken = `QR-${applicationId}-V${nextVersion}-${crypto.randomUUID().slice(0, 8)}`;

    if (!card) {
      card = await tx.admitCard.create({
        data: {
          applicationId,
          candidateId: alloc.candidateId,
          allocationId: alloc.id,
          activeVersion: nextVersion,
          qrToken,
          status: 'PENDING',
        },
      });
    } else {
      await tx.admitCardVersion.updateMany({
        where: { admitCardId: card.id, isValid: true },
        data: { isValid: false, invalidatedReason: reason },
      });
      card = await tx.admitCard.update({
        where: { id: card.id },
        data: {
          activeVersion: nextVersion,
          qrToken,
          status: 'PENDING',
        },
      });
    }

    await tx.admitCardVersion.create({
      data: {
        admitCardId: card.id,
        version: nextVersion,
        qrToken,
        photoVersion,
        shiftId: alloc.shiftId,
        isValid: true,
      },
    });

    await enqueueOutboxEvent(tx, {
      aggregateType: 'AdmitCard',
      aggregateId: card.id,
      eventType: 'AdmitCardRequested',
      eventVersion: 1,
      correlationId,
      idempotencyKey: `AdmitCardRequested:${card.id}:v${nextVersion}`,
      payload: {
        admitCardId: card.id,
        applicationId,
        candidateId: alloc.candidateId,
        allocationId: alloc.id,
        version: nextVersion,
        priority: 'PRIORITY',
        reason,
      },
    });

    return card;
  });
}

app.post('/api/internal/admit-cards/regenerate', authenticate, async (req, res, next) => {
  try {
    if (!req.isInternalService && req.user?.role !== ROLES.BOARD_ADMIN) {
      throw forbidden('Internal or admin access required');
    }
    const input = z
      .object({
        applicationId: z.string(),
        photoVersion: z.number().int().positive().default(1),
        reason: z.string().default('PRIORITY_REGENERATION'),
      })
      .parse(req.body);
    const card = await handlePriorityRegeneration(
      input.applicationId,
      input.photoVersion,
      input.reason,
      req.correlationId,
    );
    res.status(202).json({ admitCard: card });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/admit-cards/:applicationId/regenerate',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.CANDIDATE),
  async (req, res, next) => {
    try {
      const { applicationId } = req.params;
      if (req.user?.role === ROLES.CANDIDATE) {
        const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
        if (!mine?.application || mine.application.id !== applicationId) {
          throw forbidden('Cannot regenerate another candidate admit card');
        }
      }
      const card = await handlePriorityRegeneration(
        applicationId,
        1,
        'USER_PRIORITY_REQUEST',
        req.correlationId,
      );
      res.status(202).json({ admitCard: card });
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/admit-cards/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
    if (!mine?.application) {
      res.json({ admitCard: null });
      return;
    }
    const card = await prisma.admitCard.findUnique({
      where: { applicationId: mine.application.id },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    res.json({ admitCard: card });
  } catch (err) {
    next(err);
  }
});

app.get('/api/admit-cards', authenticate, requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER), async (_req, res, next) => {
  try {
    const cards = await prisma.admitCard.findMany({
      include: { versions: { orderBy: { version: 'desc' } } },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    res.json({ count: cards.length, admitCards: cards });
  } catch (err) {
    next(err);
  }
});

app.get('/api/admit-cards/:id/download', authenticate, async (req, res, next) => {
  try {
    const card = await prisma.admitCard.findUnique({
      where: { id: req.params.id },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    if (!card) throw notFound('Admit card not found');

    if (req.user?.role === ROLES.CANDIDATE) {
      const mine = await fetchMyIdentityApp(req.header('authorization') ?? '', req.correlationId);
      if (!mine?.application || mine.application.id !== card.applicationId) {
        throw forbidden('Cannot download another candidate admit card');
      }
    }

    const activeVer = card.versions.find((v) => v.version === card.activeVersion && v.isValid);
    if (!activeVer || !activeVer.s3Key || card.status !== 'READY') {
      throw badRequest('ADMIT_CARD_NOT_READY', 'Admit card PDF is not ready yet');
    }

    const obj = await downloadObject(s3, activeVer.s3Key);
    await prisma.admitCard.update({
      where: { id: card.id },
      data: { downloadCount: { increment: 1 }, lastDownloadedAt: new Date() },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="admit-card-${card.applicationId}-v${card.activeVersion}.pdf"`);
    res.send(obj.body);
  } catch (err) {
    next(err);
  }
});

// Privacy-preserving QR verification
app.get('/api/admit-cards/verify/:qrToken', async (req, res, next) => {
  try {
    const { qrToken } = req.params;
    const version = await prisma.admitCardVersion.findUnique({
      where: { qrToken },
      include: { admitCard: true },
    });
    if (!version) {
      res.status(404).json({ valid: false, reason: 'QR_NOT_FOUND' });
      return;
    }
    const card = version.admitCard;
    if (!version.isValid || card.activeVersion !== version.version || card.status === 'INVALIDATED') {
      res.json({
        valid: false,
        reason: version.invalidatedReason ?? 'SUPERSEDED_BY_NEWER_VERSION',
        scannedVersion: version.version,
        activeVersion: card.activeVersion,
      });
      return;
    }

    const allocation = await prisma.seatAllocation.findFirst({
      where: { id: card.allocationId, status: 'ACTIVE' },
      include: { shift: { include: { centre: true } } },
    });
    if (!allocation) {
      res.json({ valid: false, reason: 'ALLOCATION_INACTIVE' });
      return;
    }

    // Privacy-preserving: omit phone, address, DOB, photo, full email
    res.json({
      valid: true,
      version: version.version,
      applicationId: card.applicationId,
      centreCode: allocation.shift.centre.code,
      centreName: allocation.shift.centre.name,
      shiftCode: allocation.shift.shiftCode,
      seatNumber: allocation.seatNumber,
      examDate: allocation.shift.examDate,
    });
  } catch (err) {
    next(err);
  }
});

// Attendance tracking
app.post(
  '/api/attendance',
  authenticate,
  requireRole(ROLES.EXAM_OFFICER, ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        applicationId: z.string(),
        status: z.enum(['PRESENT', 'ABSENT', 'LATE_PRESENT']),
      });
      const input = schema.parse(req.body);
      const alloc = await prisma.seatAllocation.findFirst({
        where: { applicationId: input.applicationId, status: 'ACTIVE' },
      });
      if (!alloc) throw notFound('Active seat allocation not found for application');

      const record = await prisma.attendanceRecord.upsert({
        where: { applicationId: input.applicationId },
        update: {
          status: input.status,
          markedBy: req.user?.userId ?? 'officer',
          syncedAt: new Date(),
        },
        create: {
          applicationId: input.applicationId,
          shiftId: alloc.shiftId,
          centreId: alloc.centreId,
          status: input.status,
          markedBy: req.user?.userId ?? 'officer',
        },
      });
      res.json({ attendance: record });
    } catch (err) {
      next(err);
    }
  },
);

app.get(
  '/api/attendance',
  authenticate,
  requireRole(ROLES.EXAM_OFFICER, ROLES.BOARD_ADMIN),
  async (_req, res, next) => {
    try {
      const records = await prisma.attendanceRecord.findMany({ orderBy: { syncedAt: 'desc' }, take: 500 });
      res.json({ count: records.length, records });
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/internal/attendance', authenticate, async (req, res, next) => {
  try {
    if (!req.isInternalService && req.user?.role !== ROLES.BOARD_ADMIN) {
      throw forbidden('Internal access required');
    }
    const records = await prisma.attendanceRecord.findMany();
    res.json({ records });
  } catch (err) {
    next(err);
  }
});

finalizeErrorHandlers();

const port = Number(process.env.EXAM_OPS_PORT ?? 4003);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'examination-operations service listening');
});
