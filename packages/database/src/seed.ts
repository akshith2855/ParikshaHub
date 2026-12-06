import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import { prisma, ensureDbConstraints } from './index.js';
import { EXAM_FEE_PAISE, TOTAL_QUESTIONS } from '@parikshahub/contracts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

function buildDeterministicKeyQuestions() {
  const options = ['A', 'B', 'C', 'D'];
  return Array.from({ length: TOTAL_QUESTIONS }, (_, idx) => ({
    qNo: idx + 1,
    acceptedOptions: [options[idx % 4]],
    isDropped: false,
  }));
}

export async function seedDatabase() {
  await ensureDbConstraints();

  const passwordHash = await bcrypt.hash('Pariksha@2026', 10);

  // 1. Staff & Department Users
  const staffUsers = [
    { email: 'admin@parikshahub.demo', role: 'BOARD_ADMIN' as const, departmentCode: null },
    { email: 'exam.officer@parikshahub.demo', role: 'EXAM_OFFICER' as const, departmentCode: null },
    { email: 'finance.officer@parikshahub.demo', role: 'FINANCE_OFFICER' as const, departmentCode: null },
    { email: 'dept.revenue@parikshahub.demo', role: 'DEPARTMENT_USER' as const, departmentCode: 'DEPT_REVENUE' },
    { email: 'dept.education@parikshahub.demo', role: 'DEPARTMENT_USER' as const, departmentCode: 'DEPT_EDUCATION' },
    { email: 'dept.health@parikshahub.demo', role: 'DEPARTMENT_USER' as const, departmentCode: 'DEPT_HEALTH' },
  ];

  for (const u of staffUsers) {
    await prisma.user.upsert({
      where: { email: u.email },
      update: { passwordHash, role: u.role, departmentCode: u.departmentCode },
      create: {
        email: u.email,
        passwordHash,
        role: u.role,
        departmentCode: u.departmentCode,
      },
    });
  }

  // 2. Districts
  const districts = [
    { code: 'PUNE', name: 'Pune', state: 'Maharashtra' },
    { code: 'MUMBAI', name: 'Mumbai', state: 'Maharashtra' },
    { code: 'NAGPUR', name: 'Nagpur', state: 'Maharashtra' },
    { code: 'NASHIK', name: 'Nashik', state: 'Maharashtra' },
    { code: 'AURANGABAD', name: 'Chhatrapati Sambhajinagar', state: 'Maharashtra' },
  ];

  for (const d of districts) {
    await prisma.district.upsert({
      where: { code: d.code },
      update: { name: d.name, state: d.state },
      create: d,
    });
  }

  // 3. Examination Centres & Shifts
  const centres = [
    {
      code: 'CENTRE_PUNE_01',
      name: 'Pune Central Govt College [SYNTHETIC]',
      districtCode: 'PUNE',
      address: 'Shivajinagar Campus, Pune 411005',
      hasWheelchairAccess: true,
      hasGroundFloor: true,
      shifts: [
        { shiftCode: 'SHIFT_MORNING', startTime: '09:30', endTime: '12:00', capacity: 6 },
        { shiftCode: 'SHIFT_AFTERNOON', startTime: '14:30', endTime: '17:00', capacity: 6 },
      ],
    },
    {
      code: 'CENTRE_PUNE_02',
      name: 'Pune Hilltop Annex (No Lift) [SYNTHETIC]',
      districtCode: 'PUNE',
      address: 'Parvati Hill Road, Pune 411009',
      hasWheelchairAccess: false,
      hasGroundFloor: false,
      shifts: [{ shiftCode: 'SHIFT_MORNING', startTime: '09:30', endTime: '12:00', capacity: 4 }],
    },
    {
      code: 'CENTRE_MUMBAI_01',
      name: 'Mumbai Tech Institute [SYNTHETIC]',
      districtCode: 'MUMBAI',
      address: 'Matunga East, Mumbai 400019',
      hasWheelchairAccess: true,
      hasGroundFloor: true,
      shifts: [
        { shiftCode: 'SHIFT_MORNING', startTime: '09:30', endTime: '12:00', capacity: 8 },
        { shiftCode: 'SHIFT_AFTERNOON', startTime: '14:30', endTime: '17:00', capacity: 8 },
      ],
    },
    {
      code: 'CENTRE_NAGPUR_01',
      name: 'Nagpur Vidarbha Bhavan [SYNTHETIC]',
      districtCode: 'NAGPUR',
      address: 'Civil Lines, Nagpur 440001',
      hasWheelchairAccess: true,
      hasGroundFloor: true,
      shifts: [{ shiftCode: 'SHIFT_MORNING', startTime: '09:30', endTime: '12:00', capacity: 6 }],
    },
    {
      code: 'CENTRE_NASHIK_01',
      name: 'Nashik Govt Polytechnic [SYNTHETIC]',
      districtCode: 'NASHIK',
      address: 'Samangaon Road, Nashik 422101',
      hasWheelchairAccess: true,
      hasGroundFloor: true,
      shifts: [{ shiftCode: 'SHIFT_MORNING', startTime: '09:30', endTime: '12:00', capacity: 6 }],
    },
  ];

  const examDate = new Date('2026-12-20T00:00:00.000Z');
  for (const c of centres) {
    const centre = await prisma.examinationCentre.upsert({
      where: { code: c.code },
      update: {
        name: c.name,
        districtCode: c.districtCode,
        address: c.address,
        hasWheelchairAccess: c.hasWheelchairAccess,
        hasGroundFloor: c.hasGroundFloor,
        status: 'ACTIVE',
      },
      create: {
        code: c.code,
        name: c.name,
        districtCode: c.districtCode,
        address: c.address,
        hasWheelchairAccess: c.hasWheelchairAccess,
        hasGroundFloor: c.hasGroundFloor,
      },
    });

    for (const s of c.shifts) {
      await prisma.centreShift.upsert({
        where: { centreId_shiftCode: { centreId: centre.id, shiftCode: s.shiftCode } },
        update: { capacity: s.capacity, status: 'ACTIVE', examDate, startTime: s.startTime, endTime: s.endTime },
        create: {
          centreId: centre.id,
          shiftCode: s.shiftCode,
          examDate,
          startTime: s.startTime,
          endTime: s.endTime,
          capacity: s.capacity,
        },
      });
    }
  }

  // 4. Synthetic Candidates & Ready Applications
  const syntheticCandidates = [
    {
      idx: 1,
      name: 'Aarav Kulkarni [SYNTHETIC]',
      dob: '1999-04-15',
      phone: '+919800000001',
      category: 'GENERAL',
      dept: 'DEPT_REVENUE',
      prefs: ['PUNE', 'MUMBAI', 'NAGPUR'],
      wheelchair: false,
      waiver: false,
    },
    {
      idx: 2,
      name: 'Priya Deshmukh [SYNTHETIC]',
      dob: '1998-11-02',
      phone: '+919800000002',
      category: 'EWS',
      dept: 'DEPT_EDUCATION',
      prefs: ['PUNE', 'NASHIK', 'MUMBAI'],
      wheelchair: true,
      waiver: true,
    },
    {
      idx: 3,
      name: 'Rohan Joshi [SYNTHETIC]',
      dob: '2000-01-22',
      phone: '+919800000003',
      category: 'OBC',
      dept: 'DEPT_REVENUE',
      prefs: ['PUNE', 'MUMBAI', 'NASHIK'],
      wheelchair: false,
      waiver: false,
    },
    {
      idx: 4,
      name: 'Sneha Patil [SYNTHETIC]',
      dob: '1997-08-19',
      phone: '+919800000004',
      category: 'SC',
      dept: 'DEPT_HEALTH',
      prefs: ['MUMBAI', 'PUNE', 'NAGPUR'],
      wheelchair: false,
      waiver: true,
    },
    {
      idx: 5,
      name: 'Vikram Shinde [SYNTHETIC]',
      dob: '1999-07-07',
      phone: '+919800000005',
      category: 'GENERAL',
      dept: 'DEPT_EDUCATION',
      prefs: ['NAGPUR', 'PUNE', 'MUMBAI'],
      wheelchair: false,
      waiver: false,
    },
    {
      idx: 6,
      name: 'Ananya Gokhale [SYNTHETIC]',
      dob: '1998-03-11',
      phone: '+919800000006',
      category: 'GENERAL',
      dept: 'DEPT_REVENUE',
      prefs: ['NASHIK', 'PUNE', 'MUMBAI'],
      wheelchair: false,
      waiver: false,
    },
    {
      idx: 7,
      name: 'Kabir Pawar [SYNTHETIC]',
      dob: '2001-05-30',
      phone: '+919800000007',
      category: 'OBC',
      dept: 'DEPT_HEALTH',
      prefs: ['MUMBAI', 'NASHIK', 'PUNE'],
      wheelchair: true,
      waiver: false,
    },
    {
      idx: 8,
      name: 'Meera Sawant [SYNTHETIC]',
      dob: '1999-09-14',
      phone: '+919800000008',
      category: 'ST',
      dept: 'DEPT_REVENUE',
      prefs: ['PUNE', 'NAGPUR', 'MUMBAI'],
      wheelchair: false,
      waiver: true,
    },
    {
      idx: 9,
      name: 'Siddharth Nair [SYNTHETIC]',
      dob: '1997-12-01',
      phone: '+919800000009',
      category: 'GENERAL',
      dept: 'DEPT_EDUCATION',
      prefs: ['MUMBAI', 'PUNE', 'NASHIK'],
      wheelchair: false,
      waiver: false,
    },
    {
      idx: 10,
      name: 'Neha Chavan [SYNTHETIC]',
      dob: '2000-06-18',
      phone: '+919800000010',
      category: 'EWS',
      dept: 'DEPT_HEALTH',
      prefs: ['NAGPUR', 'MUMBAI', 'PUNE'],
      wheelchair: false,
      waiver: true,
    },
  ];

  const districtMap = new Map(districts.map((d) => [d.code, d.name]));

  for (const c of syntheticCandidates) {
    const email = `candidate${c.idx}@parikshahub.demo`;
    const user = await prisma.user.upsert({
      where: { email },
      update: { passwordHash, role: 'CANDIDATE' },
      create: { email, passwordHash, role: 'CANDIDATE' },
    });

    const profile = await prisma.candidateProfile.upsert({
      where: { userId: user.id },
      update: {
        fullName: c.name,
        dateOfBirth: new Date(`${c.dob}T00:00:00.000Z`),
        phone: c.phone,
        category: c.category,
        departmentPreference: c.dept,
        isSynthetic: true,
      },
      create: {
        userId: user.id,
        fullName: c.name,
        dateOfBirth: new Date(`${c.dob}T00:00:00.000Z`),
        phone: c.phone,
        category: c.category,
        address: `Synthetic Address Block ${c.idx}, Maharashtra`,
        departmentPreference: c.dept,
        isSynthetic: true,
      },
    });

    const appNo = `PH2026-${String(c.idx).padStart(4, '0')}`;
    const submittedAt = new Date(Date.UTC(2026, 10, 1, 9, c.idx, 0));

    const existingApp = await prisma.application.findUnique({ where: { candidateId: profile.id } });
    if (!existingApp) {
      const app = await prisma.application.create({
        data: {
          applicationNumber: appNo,
          candidateId: profile.id,
          status: c.waiver ? 'FEE_WAIVED' : 'PAYMENT_CONFIRMED',
          feeWaiverEligible: c.waiver,
          feeAmountPaise: c.waiver ? 0 : EXAM_FEE_PAISE,
          submittedAt,
          preferences: {
            create: c.prefs.map((code, i) => ({
              rank: i + 1,
              districtCode: code,
              districtName: districtMap.get(code) ?? code,
            })),
          },
          accessibility: {
            create: {
              requiresWheelchair: c.wheelchair,
              requiresScribe: false,
              requiresGroundFloor: c.wheelchair,
              notes: c.wheelchair ? 'Wheelchair and ground-floor room required' : null,
            },
          },
          ...(c.waiver
            ? {
                feeWaiver: {
                  create: {
                    reason: `${c.category} category synthetic fee waiver`,
                    status: 'APPROVED',
                    approvedBy: 'seed-system',
                    approvedAt: submittedAt,
                  },
                },
              }
            : {}),
        },
      });

      if (!c.waiver) {
        const payment = await prisma.payment.create({
          data: {
            idempotencyKey: `seed-exam-fee-${app.id}`,
            applicationId: app.id,
            candidateId: profile.id,
            purpose: 'EXAM_FEE',
            referenceId: app.id,
            amountPaise: EXAM_FEE_PAISE,
            status: 'SUCCEEDED',
            gatewayOrderId: `GW-ORD-SEED-${c.idx}`,
            gatewayTxnId: `GW-TXN-SEED-${c.idx}`,
          },
        });
        await prisma.financialTransaction.create({
          data: {
            paymentId: payment.id,
            entryType: 'CHARGE',
            amountPaise: EXAM_FEE_PAISE,
            referenceId: app.id,
          },
        });
      }
    }
  }

  // 5. Scanning Hubs
  const hubs = [
    { code: 'HUB_PUNE', name: 'Pune OMR Scanning Hub [SYNTHETIC]', districtCode: 'PUNE' },
    { code: 'HUB_MUMBAI', name: 'Mumbai OMR Scanning Hub [SYNTHETIC]', districtCode: 'MUMBAI' },
    { code: 'HUB_NAGPUR', name: 'Nagpur OMR Scanning Hub [SYNTHETIC]', districtCode: 'NAGPUR' },
  ];
  for (const h of hubs) {
    await prisma.scanningHub.upsert({
      where: { code: h.code },
      update: { name: h.name, districtCode: h.districtCode },
      create: h,
    });
  }

  // 6. Provisional Answer Keys (v1) for Morning & Afternoon Shifts
  const defaultQuestions = buildDeterministicKeyQuestions();
  for (const shiftCode of ['SHIFT_MORNING', 'SHIFT_AFTERNOON']) {
    const key = await prisma.answerKey.upsert({
      where: { examCode_shiftCode: { examCode: 'EXAM_2026', shiftCode } },
      update: {},
      create: { examCode: 'EXAM_2026', shiftCode, activeVersion: 1 },
    });

    await prisma.answerKeyVersion.upsert({
      where: { answerKeyId_version: { answerKeyId: key.id, version: 1 } },
      update: {},
      create: {
        answerKeyId: key.id,
        version: 1,
        isProvisional: true,
        isFinal: false,
        questions: defaultQuestions,
        createdBy: 'seed-system',
      },
    });
  }

  // 7. Department Webhooks
  const hmacSecret = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-webhook-hmac-secret-2026';
  const deptBase = process.env.DEPARTMENT_ENDPOINT_SIM_URL ?? 'http://127.0.0.1:4104';
  for (const deptCode of ['DEPT_REVENUE', 'DEPT_EDUCATION', 'DEPT_HEALTH']) {
    await prisma.departmentWebhook.upsert({
      where: { departmentCode: deptCode },
      update: { endpointUrl: `${deptBase}/webhooks/${deptCode}`, hmacSecret, isActive: true },
      create: {
        departmentCode: deptCode,
        endpointUrl: `${deptBase}/webhooks/${deptCode}`,
        hmacSecret,
        isActive: true,
      },
    });
  }

  console.log('ParikshaHub seed completed successfully (10 synthetic candidates, 5 centres, 6 staff/dept users).');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seedDatabase()
    .then(() => prisma.$disconnect())
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
