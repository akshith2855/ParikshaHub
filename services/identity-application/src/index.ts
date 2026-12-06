import 'dotenv/config';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { z } from 'zod';
import {
  authenticate,
  badRequest,
  conflict,
  createRedisClient,
  createS3Client,
  createServiceApp,
  downloadObject,
  EXAM_FEE_PAISE,
  forbidden,
  notFound,
  requireRole,
  ROLES,
  sha256Hex,
  signJwt,
  uploadObject,
} from '@parikshahub/contracts';
import {
  enqueueOutboxEvent,
  prisma,
  recordAuditLog,
  runInTransaction,
} from '@parikshahub/database';

const redis = createRedisClient('identity-application');
const s3 = createS3Client();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'identity-application',
  readinessCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();
    return { ok: true };
  },
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().min(2).max(120),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(10).max(20),
  category: z.enum(['GENERAL', 'OBC', 'SC', 'ST', 'EWS']).default('GENERAL'),
  address: z.string().min(4).max(300),
  departmentPreference: z.enum(['DEPT_REVENUE', 'DEPT_EDUCATION', 'DEPT_HEALTH']).default('DEPT_REVENUE'),
});

app.post('/api/auth/register', async (req, res, next) => {
  try {
    const input = registerSchema.parse(req.body);
    const email = input.email.toLowerCase().trim();
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw conflict('EMAIL_EXISTS', 'An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(input.password, 10);
    const created = await runInTransaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          passwordHash,
          role: 'CANDIDATE',
        },
      });
      const profile = await tx.candidateProfile.create({
        data: {
          userId: user.id,
          fullName: input.fullName,
          dateOfBirth: new Date(`${input.dateOfBirth}T00:00:00.000Z`),
          phone: input.phone,
          category: input.category,
          address: input.address,
          departmentPreference: input.departmentPreference,
          isSynthetic: true,
        },
      });
      await recordAuditLog(tx, {
        service: 'identity-application',
        actorId: user.id,
        actorRole: 'CANDIDATE',
        action: 'CANDIDATE_REGISTERED',
        resourceType: 'User',
        resourceId: user.id,
        correlationId: req.correlationId ?? crypto.randomUUID(),
      });
      return { user, profile };
    });

    const token = signJwt({
      userId: created.user.id,
      email: created.user.email,
      role: ROLES.CANDIDATE,
    });

    res.status(201).json({
      token,
      user: {
        id: created.user.id,
        email: created.user.email,
        role: created.user.role,
        candidateId: created.profile.id,
      },
      profile: created.profile,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const input = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
      })
      .parse(req.body);

    const user = await prisma.user.findUnique({
      where: { email: input.email.toLowerCase().trim() },
      include: { profile: true },
    });
    if (!user || !user.isActive) {
      throw badRequest('INVALID_CREDENTIALS', 'Invalid email or password');
    }
    const valid = await bcrypt.compare(input.password, user.passwordHash);
    if (!valid) {
      throw badRequest('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = signJwt({
      userId: user.id,
      email: user.email,
      role: user.role as (typeof ROLES)[keyof typeof ROLES],
      departmentCode: user.departmentCode ?? undefined,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        departmentCode: user.departmentCode,
        candidateId: user.profile?.id ?? null,
        fullName: user.profile?.fullName ?? null,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/auth/me', authenticate, async (req, res, next) => {
  try {
    if (!req.user) throw forbidden();
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: {
        id: true,
        email: true,
        role: true,
        departmentCode: true,
        profile: {
          include: {
            photos: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1 },
            application: {
              include: {
                preferences: { orderBy: { rank: 'asc' } },
                accessibility: true,
                feeWaiver: true,
              },
            },
          },
        },
      },
    });
    if (!user) throw notFound('User not found');
    res.json({ user });
  } catch (err) {
    next(err);
  }
});

app.put('/api/candidates/profile', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const schema = z.object({
      fullName: z.string().min(2).max(120).optional(),
      phone: z.string().min(10).max(20).optional(),
      address: z.string().min(4).max(300).optional(),
      departmentPreference: z.enum(['DEPT_REVENUE', 'DEPT_EDUCATION', 'DEPT_HEALTH']).optional(),
    });
    const input = schema.parse(req.body);
    const profile = await prisma.candidateProfile.findUnique({ where: { userId: req.user!.userId } });
    if (!profile) throw notFound('Candidate profile not found');

    const updated = await prisma.candidateProfile.update({
      where: { id: profile.id },
      data: input,
    });
    res.json({ profile: updated });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/candidates/photo',
  authenticate,
  requireRole(ROLES.CANDIDATE),
  upload.single('photo'),
  async (req, res, next) => {
    try {
      const profile = await prisma.candidateProfile.findUnique({
        where: { userId: req.user!.userId },
        include: { application: true },
      });
      if (!profile) throw notFound('Candidate profile not found');

      let fileBuf: Buffer;
      let contentType = 'image/png';
      if (req.file) {
        fileBuf = req.file.buffer;
        contentType = req.file.mimetype;
      } else if (typeof req.body?.photoBase64 === 'string') {
        fileBuf = Buffer.from(req.body.photoBase64, 'base64');
        contentType = typeof req.body.contentType === 'string' ? req.body.contentType : 'image/png';
      } else {
        throw badRequest('MISSING_PHOTO', 'Provide multipart photo file or photoBase64');
      }

      if (fileBuf.length < 8) {
        throw badRequest('INVALID_PHOTO', 'Photo payload is too small or corrupt');
      }

      const latestPhoto = await prisma.candidatePhoto.findFirst({
        where: { candidateId: profile.id },
        orderBy: { version: 'desc' },
      });
      const nextVersion = (latestPhoto?.version ?? 0) + 1;
      const ext = contentType.includes('jpeg') ? 'jpg' : 'png';
      const s3Key = `photos/${profile.id}/v${nextVersion}.${ext}`;
      const sha256 = sha256Hex(fileBuf);

      await uploadObject(s3, s3Key, fileBuf, contentType);

      const photo = await runInTransaction(async (tx) => {
        await tx.candidatePhoto.updateMany({
          where: { candidateId: profile.id, isActive: true },
          data: { isActive: false },
        });
        const created = await tx.candidatePhoto.create({
          data: {
            candidateId: profile.id,
            s3Key,
            sha256,
            contentType,
            sizeBytes: fileBuf.length,
            version: nextVersion,
            isActive: true,
          },
        });
        await recordAuditLog(tx, {
          service: 'identity-application',
          actorId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'CANDIDATE_PHOTO_UPLOADED',
          resourceType: 'CandidatePhoto',
          resourceId: created.id,
          correlationId: req.correlationId ?? crypto.randomUUID(),
          details: { version: nextVersion, s3Key },
        });
        return created;
      });

      // If candidate already has an allocated seat / admit card, request priority regeneration
      if (profile.application && ['SEAT_ALLOCATED', 'ADMIT_CARD_READY'].includes(profile.application.status)) {
        const examOpsUrl = process.env.EXAM_OPS_SERVICE_URL ?? 'http://127.0.0.1:4003';
        const internalToken = process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';
        await fetch(`${examOpsUrl}/api/internal/admit-cards/regenerate`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-token': internalToken,
            'x-correlation-id': req.correlationId ?? crypto.randomUUID(),
          },
          body: JSON.stringify({
            applicationId: profile.application.id,
            photoVersion: nextVersion,
            reason: 'PHOTO_UPDATED',
          }),
        }).catch((err) => logger.warn({ err }, 'Failed to notify exam-ops of photo update'));
      }

      res.status(201).json({ photo });
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/candidates/:candidateId/photo', authenticate, async (req, res, next) => {
  try {
    const { candidateId } = req.params;
    const isStaff =
      req.isInternalService ||
      (req.user && [ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER].includes(req.user.role as never));

    if (!isStaff) {
      const ownProfile = await prisma.candidateProfile.findUnique({ where: { userId: req.user!.userId } });
      if (!ownProfile || ownProfile.id !== candidateId) {
        throw forbidden('Cannot access another candidate photo');
      }
    }

    const photo = await prisma.candidatePhoto.findFirst({
      where: { candidateId, isActive: true },
      orderBy: { version: 'desc' },
    });
    if (!photo) throw notFound('Candidate photo not found');

    const obj = await downloadObject(s3, photo.s3Key);
    res.setHeader('Content-Type', obj.contentType);
    res.send(obj.body);
  } catch (err) {
    next(err);
  }
});

const upsertApplicationSchema = z.object({
  preferences: z
    .array(
      z.object({
        rank: z.number().int().min(1).max(3),
        districtCode: z.string().min(2),
        districtName: z.string().min(2),
      }),
    )
    .length(3),
  accessibility: z
    .object({
      requiresWheelchair: z.boolean().default(false),
      requiresScribe: z.boolean().default(false),
      requiresGroundFloor: z.boolean().default(false),
      notes: z.string().max(300).optional(),
    })
    .default({ requiresWheelchair: false, requiresScribe: false, requiresGroundFloor: false }),
  requestFeeWaiver: z.boolean().default(false),
  waiverReason: z.string().max(200).optional(),
});

app.post('/api/applications', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const input = upsertApplicationSchema.parse(req.body);
    const ranks = new Set(input.preferences.map((p) => p.rank));
    const districts = new Set(input.preferences.map((p) => p.districtCode));
    if (ranks.size !== 3 || districts.size !== 3) {
      throw badRequest('INVALID_PREFERENCES', 'Exactly 3 distinct district preferences (ranks 1, 2, 3) are required');
    }

    const profile = await prisma.candidateProfile.findUnique({
      where: { userId: req.user!.userId },
      include: { application: true },
    });
    if (!profile) throw notFound('Candidate profile not found');

    if (profile.application && profile.application.status !== 'DRAFT') {
      throw conflict('ALREADY_SUBMITTED', 'Submitted application cannot be edited');
    }

    const waiverEligible =
      input.requestFeeWaiver || ['SC', 'ST', 'EWS'].includes(profile.category);

    const appRecord = await runInTransaction(async (tx) => {
      if (profile.application) {
        await tx.applicationPreference.deleteMany({ where: { applicationId: profile.application.id } });
        return tx.application.update({
          where: { id: profile.application.id },
          data: {
            feeWaiverEligible: waiverEligible,
            feeAmountPaise: waiverEligible ? 0 : EXAM_FEE_PAISE,
            version: { increment: 1 },
            preferences: { create: input.preferences },
            accessibility: {
              upsert: {
                create: input.accessibility,
                update: input.accessibility,
              },
            },
          },
          include: { preferences: { orderBy: { rank: 'asc' } }, accessibility: true, feeWaiver: true },
        });
      }

      const count = await tx.application.count();
      const applicationNumber = `PH2026-${String(count + 1001).padStart(4, '0')}`;
      return tx.application.create({
        data: {
          applicationNumber,
          candidateId: profile.id,
          status: 'DRAFT',
          feeWaiverEligible: waiverEligible,
          feeAmountPaise: waiverEligible ? 0 : EXAM_FEE_PAISE,
          preferences: { create: input.preferences },
          accessibility: { create: input.accessibility },
          ...(waiverEligible
            ? {
                feeWaiver: {
                  create: {
                    reason: input.waiverReason ?? `${profile.category} category waiver`,
                    status: 'APPROVED',
                    approvedBy: 'auto-policy',
                    approvedAt: new Date(),
                  },
                },
              }
            : {}),
        },
        include: { preferences: { orderBy: { rank: 'asc' } }, accessibility: true, feeWaiver: true },
      });
    });

    res.status(201).json({ application: appRecord });
  } catch (err) {
    next(err);
  }
});

app.post('/api/applications/submit', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const profile = await prisma.candidateProfile.findUnique({
      where: { userId: req.user!.userId },
      include: {
        application: { include: { preferences: true, accessibility: true, feeWaiver: true } },
      },
    });
    if (!profile || !profile.application) {
      throw notFound('Draft application not found');
    }
    const existing = profile.application;
    if (existing.status !== 'DRAFT') {
      res.json({ application: existing, alreadySubmitted: true });
      return;
    }
    if (existing.preferences.length !== 3) {
      throw badRequest('INCOMPLETE_PREFERENCES', 'Three district preferences are required before submission');
    }

    const nextStatus = existing.feeWaiverEligible ? 'FEE_WAIVED' : 'PAYMENT_PENDING';
    const submittedAt = new Date();

    const updated = await runInTransaction(async (tx) => {
      const appRow = await tx.application.update({
        where: { id: existing.id },
        data: {
          status: nextStatus,
          submittedAt,
          version: { increment: 1 },
        },
        include: { preferences: { orderBy: { rank: 'asc' } }, accessibility: true, feeWaiver: true },
      });

      await enqueueOutboxEvent(tx, {
        aggregateType: 'Application',
        aggregateId: appRow.id,
        eventType: 'ApplicationSubmitted',
        eventVersion: 2,
        correlationId: req.correlationId,
        idempotencyKey: `ApplicationSubmitted:${appRow.id}`,
        payload: {
          applicationId: appRow.id,
          applicationNumber: appRow.applicationNumber,
          candidateId: profile.id,
          feeWaiverEligible: appRow.feeWaiverEligible,
          feeAmountPaise: appRow.feeAmountPaise,
          submittedAt: submittedAt.toISOString(),
          category: profile.category,
          examCycle: 'EXAM_2026',
        },
      });

      await recordAuditLog(tx, {
        service: 'identity-application',
        actorId: req.user!.userId,
        actorRole: req.user!.role,
        action: 'APPLICATION_SUBMITTED',
        resourceType: 'Application',
        resourceId: appRow.id,
        correlationId: req.correlationId ?? crypto.randomUUID(),
        details: { status: nextStatus },
      });

      return appRow;
    });

    res.json({ application: updated });
  } catch (err) {
    next(err);
  }
});

app.get('/api/applications/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const profile = await prisma.candidateProfile.findUnique({
      where: { userId: req.user!.userId },
      include: {
        photos: { where: { isActive: true }, take: 1 },
        application: {
          include: {
            preferences: { orderBy: { rank: 'asc' } },
            accessibility: true,
            feeWaiver: true,
          },
        },
      },
    });
    if (!profile) throw notFound('Candidate profile not found');
    res.json({ profile, application: profile.application });
  } catch (err) {
    next(err);
  }
});

app.get(
  '/api/applications',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.EXAM_OFFICER, ROLES.FINANCE_OFFICER),
  async (req, res, next) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const apps = await prisma.application.findMany({
        where: status ? { status: status as never } : undefined,
        include: {
          candidate: {
            select: {
              id: true,
              fullName: true,
              dateOfBirth: true,
              phone: true,
              category: true,
              departmentPreference: true,
            },
          },
          preferences: { orderBy: { rank: 'asc' } },
          accessibility: true,
          feeWaiver: true,
        },
        orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
        take: 500,
      });
      res.json({ count: apps.length, applications: apps });
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/applications/:id', authenticate, async (req, res, next) => {
  try {
    const appRow = await prisma.application.findUnique({
      where: { id: req.params.id },
      include: {
        candidate: {
          include: { photos: { where: { isActive: true }, take: 1 } },
        },
        preferences: { orderBy: { rank: 'asc' } },
        accessibility: true,
        feeWaiver: true,
      },
    });
    if (!appRow) throw notFound('Application not found');

    if (!req.isInternalService && req.user?.role === ROLES.CANDIDATE) {
      if (appRow.candidate.userId !== req.user.userId) {
        throw forbidden('Cannot view another candidate application');
      }
    }

    res.json({ application: appRow });
  } catch (err) {
    next(err);
  }
});

// Internal endpoint used by Payments & Exam-Ops services (service boundary compliance)
app.patch('/api/internal/applications/:id/status', authenticate, async (req, res, next) => {
  try {
    if (!req.isInternalService && req.user?.role !== ROLES.BOARD_ADMIN) {
      throw forbidden('Internal service token required');
    }
    const { status } = z
      .object({
        status: z.enum([
          'PAYMENT_PENDING',
          'PAYMENT_CONFIRMED',
          'FEE_WAIVED',
          'SEAT_ALLOCATED',
          'ADMIT_CARD_READY',
          'CANCELLED',
        ]),
      })
      .parse(req.body);

    const updated = await prisma.application.update({
      where: { id: req.params.id },
      data: { status, version: { increment: 1 } },
    });
    res.json({ application: updated });
  } catch (err) {
    next(err);
  }
});

app.get('/api/internal/allocation-candidates', authenticate, async (req, res, next) => {
  try {
    if (!req.isInternalService && req.user?.role !== ROLES.BOARD_ADMIN) {
      throw forbidden('Internal service token required');
    }
    const apps = await prisma.application.findMany({
      where: {
        status: { in: ['PAYMENT_CONFIRMED', 'FEE_WAIVED', 'SEAT_ALLOCATED', 'ADMIT_CARD_READY'] },
      },
      include: {
        candidate: {
          select: {
            id: true,
            fullName: true,
            dateOfBirth: true,
            phone: true,
            departmentPreference: true,
            photos: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1 },
          },
        },
        preferences: { orderBy: { rank: 'asc' } },
        accessibility: true,
      },
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
    });
    res.json({ applications: apps });
  } catch (err) {
    next(err);
  }
});

finalizeErrorHandlers();

const port = Number(process.env.IDENTITY_PORT ?? 4001);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'identity-application service listening');
});
