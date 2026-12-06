import { prisma } from './client.js';

/**
 * Applies partial unique indexes and check constraints that Prisma schema syntax
 * cannot express natively, guaranteeing critical business invariants at the DB layer.
 */
export async function ensureDbConstraints(): Promise<void> {
  // 1. At most ONE active SUCCEEDED EXAM_FEE payment per application
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_one_succeeded_exam_fee
    ON payments.payments ("applicationId")
    WHERE purpose = 'EXAM_FEE' AND status IN ('SUCCEEDED', 'REFUNDED');
  `);

  // 2. At most ONE active SUCCEEDED OBJECTION_FEE payment per objection referenceId
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_one_succeeded_objection_fee
    ON payments.payments ("referenceId")
    WHERE purpose = 'OBJECTION_FEE' AND status IN ('SUCCEEDED', 'REFUNDED');
  `);

  // 3. Each application/candidate can hold at most ONE ACTIVE seat allocation
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_seat_allocations_one_active_per_app
    ON exam_ops.seat_allocations ("applicationId")
    WHERE status = 'ACTIVE';
  `);

  // 4. Within a shift, a seatNumber can only be actively allocated once
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_seat_allocations_active_seat_in_shift
    ON exam_ops.seat_allocations ("shiftId", "seatNumber")
    WHERE status = 'ACTIVE';
  `);

  // 5. Prevent centre shift overbooking at database level
  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_centre_shifts_capacity'
      ) THEN
        ALTER TABLE exam_ops.centre_shifts
        ADD CONSTRAINT chk_centre_shifts_capacity
        CHECK ("allocatedCount" >= 0 AND "allocatedCount" <= capacity);
      END IF;
    END $$;
  `);

  // 6. At most ONE active ResultPublication at a time
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_result_publications_single_active
    ON results.result_publications ("isActive")
    WHERE "isActive" = true;
  `);

  // 7. Non-negative integer minor-unit money check
  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_payments_non_negative_amount'
      ) THEN
        ALTER TABLE payments.payments
        ADD CONSTRAINT chk_payments_non_negative_amount
        CHECK ("amountPaise" >= 0);
      END IF;
    END $$;
  `);
}
