import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';

export function ExamOfficerPage() {
  const qc = useQueryClient();
  const [appId, setAppId] = useState('');
  const [status, setStatus] = useState<'PRESENT' | 'ABSENT' | 'LATE_PRESENT'>('PRESENT');
  const [msg, setMsg] = useState<string | null>(null);

  const { data: allocs } = useQuery({
    queryKey: ['officer-allocations'],
    queryFn: () => apiRequest<{ allocations: Array<{ applicationId: string; seatNumber: number; shift: { shiftCode: string; centre: { code: string } } }> }>('exam-ops', '/api/allocations'),
  });

  const { data: attendance } = useQuery({
    queryKey: ['officer-attendance'],
    queryFn: () => apiRequest<{ records: Array<Record<string, unknown>> }>('exam-ops', '/api/attendance'),
  });

  const { data: reviews } = useQuery({
    queryKey: ['officer-reviews'],
    queryFn: () => apiRequest<{ sheets: Array<{ id: string; applicationNumber: string; unreadableQuestions: number[]; reviewStatus: string }> }>('assessment', '/api/sheets/reviews'),
  });

  async function markAttendance(e: React.FormEvent) {
    e.preventDefault();
    if (!appId) return;
    await apiRequest('exam-ops', '/api/attendance', {
      method: 'POST',
      body: JSON.stringify({ applicationId: appId, status }),
    });
    setMsg(`Marked ${status} for ${appId}`);
    void qc.invalidateQueries();
  }

  async function resolveReview(sheetId: string, unreadable: number[]) {
    const corrections: Record<string, 'A' | 'BLANK'> = {};
    for (const q of unreadable) corrections[String(q)] = 'A';
    await apiRequest('assessment', `/api/sheets/${sheetId}/review`, {
      method: 'POST',
      body: JSON.stringify({ corrections, notes: 'Resolved by Exam Officer' }),
    });
    setMsg(`Manual review resolved for sheet ${sheetId}`);
    void qc.invalidateQueries();
  }

  return (
    <div className="space-y-6">
      {msg && <div className="rounded bg-emerald-50 p-3 text-sm text-emerald-800">{msg}</div>}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <section className="rounded-xl border bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold">Attendance Operations</h3>
          <form onSubmit={markAttendance} className="mt-3 flex flex-wrap gap-2">
            <select value={appId} onChange={(e) => setAppId(e.target.value)} className="flex-1 rounded border px-2 py-1.5 text-xs">
              <option value="">Select Allocated Application...</option>
              {(allocs?.allocations ?? []).map((a) => (
                <option key={a.applicationId} value={a.applicationId}>
                  {a.applicationId} ({a.shift.centre.code} Seat #{a.seatNumber})
                </option>
              ))}
            </select>
            <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="rounded border px-2 py-1.5 text-xs">
              <option value="PRESENT">PRESENT</option>
              <option value="LATE_PRESENT">LATE_PRESENT</option>
              <option value="ABSENT">ABSENT</option>
            </select>
            <button type="submit" className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white">
              Save
            </button>
          </form>
          <div className="mt-3 text-xs text-slate-600">
            Recorded attendance count: {attendance?.records.length ?? 0}
          </div>
        </section>

        <section className="rounded-xl border bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold">Unreadable Sheet Manual Review Queue</h3>
          <div className="mt-3 space-y-2">
            {(reviews?.sheets ?? []).length === 0 ? (
              <p className="text-xs text-slate-500">No sheets awaiting manual review.</p>
            ) : (
              (reviews?.sheets ?? []).map((s) => (
                <div key={s.id} className="flex items-center justify-between rounded border bg-slate-50 p-2.5 text-xs">
                  <span>
                    {s.applicationNumber} · {s.reviewStatus} · Unreadable Qs: {s.unreadableQuestions.join(', ')}
                  </span>
                  {s.reviewStatus === 'PENDING' && (
                    <button
                      onClick={() => resolveReview(s.id, s.unreadableQuestions)}
                      className="rounded bg-slate-900 px-2.5 py-1 text-white"
                    >
                      Resolve
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export function FinanceOfficerPage() {
  const { data } = useQuery({
    queryKey: ['finance-ledger'],
    queryFn: () =>
      apiRequest<{
        summary: {
          totalPayments: number;
          totalRefunds: number;
          totalChargedPaise: number;
          totalRefundedPaise: number;
          netPaise: number;
        };
        payments: Array<Record<string, unknown>>;
        refunds: Array<Record<string, unknown>>;
        reconciliations: Array<Record<string, unknown>>;
      }>('payments', '/api/payments'),
  });

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border bg-white p-4">
          <div className="text-xs text-slate-500">Total Collected</div>
          <div className="text-2xl font-bold text-emerald-700">₹{((data?.summary.totalChargedPaise ?? 0) / 100).toFixed(2)}</div>
        </div>
        <div className="rounded-xl border bg-white p-4">
          <div className="text-xs text-slate-500">Total Refunded</div>
          <div className="text-2xl font-bold text-amber-700">₹{((data?.summary.totalRefundedPaise ?? 0) / 100).toFixed(2)}</div>
        </div>
        <div className="rounded-xl border bg-white p-4">
          <div className="text-xs text-slate-500">Net Revenue</div>
          <div className="text-2xl font-bold text-slate-900">₹{((data?.summary.netPaise ?? 0) / 100).toFixed(2)}</div>
        </div>
      </div>

      <section className="rounded-xl border bg-white p-5 shadow-sm">
        <h3 className="text-base font-semibold">Payments & Reconciliations</h3>
        <pre className="mt-3 max-h-80 overflow-auto rounded bg-slate-50 p-3 text-xs">
          {JSON.stringify({ payments: data?.payments.slice(0, 20), refunds: data?.refunds, reconciliations: data?.reconciliations }, null, 2)}
        </pre>
      </section>
    </div>
  );
}

export function DepartmentUserPage() {
  const qc = useQueryClient();
  const { data: selections } = useQuery({
    queryKey: ['dept-selections'],
    queryFn: () => apiRequest<{ selections: Array<Record<string, unknown>> }>('assessment', '/api/results/department-selections'),
  });

  const { data: deliveries } = useQuery({
    queryKey: ['dept-deliveries'],
    queryFn: () => apiRequest<{ deliveries: Array<Record<string, unknown>> }>('notifications', '/api/webhooks/deliveries'),
  });

  async function reconcileWebhooks() {
    await apiRequest('notifications', '/api/webhooks/reconcile', { method: 'POST', body: JSON.stringify({}) });
    void qc.invalidateQueries();
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border bg-white p-5 shadow-sm">
        <h3 className="text-base font-semibold">Department Selection List & Revision Tracking</h3>
        <pre className="mt-3 max-h-64 overflow-auto rounded bg-slate-50 p-3 text-xs">
          {JSON.stringify(selections?.selections ?? [], null, 2)}
        </pre>
      </section>

      <section className="rounded-xl border bg-white p-5 shadow-sm">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">Signed Webhook Deliveries</h3>
          <button onClick={reconcileWebhooks} className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white">
            Reconcile Failed Deliveries
          </button>
        </div>
        <pre className="mt-3 max-h-64 overflow-auto rounded bg-slate-50 p-3 text-xs">
          {JSON.stringify(deliveries?.deliveries ?? [], null, 2)}
        </pre>
      </section>
    </div>
  );
}
