import 'dotenv/config';
import { execSync } from 'node:child_process';

console.log('=== ParikshaHub Final Quality Gate & 10 Non-Negotiable Invariants ===');
const commands = [
  { label: 'Unit + Property Tests', cmd: 'npm test' },
  { label: 'Integration Tests (All 10 Invariants)', cmd: 'npm run test:integration' },
  { label: 'All 18 Fault-Injection Scenarios', cmd: 'npm run scenarios' },
];

for (const step of commands) {
  console.log(`\n>>> Running: ${step.label} (${step.cmd})`);
  execSync(step.cmd, { stdio: 'inherit' });
}

console.log('\n[PASS] All unit, property, integration, and 18 scenario checks passed.');
