import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { prisma } from './client.js';
import { seedDatabase } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

export async function resetDatabase() {
  const tables = [
    'infra.dead_letter_records',
    'infra.job_records',
    'infra.audit_logs',
    'infra.processed_events',
    'infra.outbox_events',
    'notifications.webhook_deliveries',
    'notifications.department_webhooks',
    'notifications.delivery_receipts',
    'notifications.notification_attempts',
    'notifications.notifications',
    'results.department_selections',
    'results.merit_list_entries',
    'results.merit_lists',
    'results.result_revisions',
    'results.result_publications',
    'assessment.sheet_scores',
    'assessment.scoring_runs',
    'assessment.normalisation_versions',
    'assessment.objections',
    'assessment.answer_key_versions',
    'assessment.answer_keys',
    'assessment.answer_sheet_reviews',
    'assessment.answer_sheets',
    'assessment.sheet_images',
    'assessment.scan_batches',
    'assessment.scanning_hubs',
    'exam_ops.attendance_records',
    'exam_ops.admit_card_versions',
    'exam_ops.admit_cards',
    'exam_ops.seat_allocations',
    'exam_ops.allocation_runs',
    'exam_ops.centre_shifts',
    'exam_ops.examination_centres',
    'exam_ops.districts',
    'payments.financial_transactions',
    'payments.refunds',
    'payments.payment_reconciliations',
    'payments.payment_callbacks',
    'payments.payments',
    'identity.fee_waivers',
    'identity.accessibility_requirements',
    'identity.application_preferences',
    'identity.applications',
    'identity.candidate_photos',
    'identity.candidate_profiles',
    'identity.users',
  ];

  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.join(', ')} RESTART IDENTITY CASCADE;`);
  await seedDatabase();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  resetDatabase()
    .then(() => {
      console.log('ParikshaHub database reset and re-seeded cleanly.');
      return prisma.$disconnect();
    })
    .catch(async (err) => {
      console.error('Reset failed:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
