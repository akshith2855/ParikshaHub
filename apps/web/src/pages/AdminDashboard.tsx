import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';

export function AdminDashboard() {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [seed, setSeed] = useState('PARIKSHA-2026-SEED-01');

  const { data: appsData } = useQuery({
    queryKey: ['admin-apps'],
    queryFn: () => apiRequest<{ count: number; applications: Array<Record<string, unknown>> }>('identity', '/api/applications'),
  });

  const { data: centresData } = useQuery({
    queryKey: ['centres'],
    queryFn: () => apiRequest<{ centres: Array<{ id: string; code: string; name: string; status: string; districtCode: string; shifts: Array<{ id: string; shiftCode: string; capacity: number; allocatedCount: number }> }> }>('exam-ops', '/api/centres'),
  });

  const { data: queueStats } = useQuery({
    queryKey: ['queue-stats'],
    queryFn: () => apiRequest<Record<string, unknown>>('notifications', '/api/queues/stats'),
    refetchInterval: 4000,
  });

  const { data: keysData } = useQuery({
    queryKey: ['answer-keys'],
    queryFn: () => apiRequest<{ answerKeys: Array<{ id: string; shiftCode: string; activeVersion: number; versions: Array<{ id: string; version: number; isFinal: boolean }> }> }>('assessment', '/api/answer-keys'),
  });

  const { data: runsData } = useQuery({
    queryKey: ['scoring-runs'],
    queryFn: () => apiRequest<{ runs: Array<Record<string, unknown>> }>('assessment', '/api/scoring/runs'),
  });

  const { data: objData } = useQuery({
    queryKey: ['admin-objections'],
    queryFn: () => apiRequest<{ objections: Array<Record<string, unknown>> }>('assessment', '/api/objections'),
  });

  const { data: meritData } = useQuery({
    queryKey: ['admin-merit'],
    queryFn: () => apiRequest<{ publication: Record<string, unknown> | null; entries: Array<Record<string, unknown>>; revisions: Array<Record<string, unknown>> }>('assessment', '/api/results/merit-list'),
  });

  const refresh = () => void qc.invalidateQueries();

  async function runAllocation() {
    setErr(null);
    setMsg(null);
    try {
      const res = await apiRequest<{ allocatedCount: number; unallocatedApplicationIds: string[] }>(
        'exam-ops',
        '/api/allocations/run',
        { method: 'POST', body: JSON.stringify({ seed }) },
      );
      setMsg(`Allocated ${res.allocatedCount} candidates (unallocated: ${res.unallocatedApplicationIds.length}).`);
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Allocation failed');
    }
  }

  async function cancelCentre(centreId: string) {
    setErr(null);
    try {
      const res = await apiRequest<{ affectedCount: number; reallocatedCount: number }>(
        'exam-ops',
        `/api/centres/${centreId}/cancel`,
        { method: 'POST', body: JSON.stringify({ reason: 'Admin centre cancellation drill' }) },
      );
      setMsg(`Centre cancelled: ${res.affectedCount} affected, ${res.reallocatedCount} selectively reallocated.`);
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Cancel failed');
    }
  }

  async function generateBulkAdmitCards() {
    setErr(null);
    try {
      const res = await apiRequest<{ queuedCount: number }>('exam-ops', '/api/admit-cards/generate-bulk', {
        method: 'POST',
      });
      setMsg(`Queued ${res.queuedCount} bulk admit-card PDF jobs.`);
      setTimeout(refresh, 800);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Bulk generation failed');
    }
  }

  async function triggerScoringRun() {
    setErr(null);
    try {
      await apiRequest('assessment', '/api/scoring/runs', {
        method: 'POST',
        body: JSON.stringify({ markKeyFinal: true }),
      });
      setMsg('Scoring & normalisation job queued.');
      setTimeout(refresh, 800);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Scoring trigger failed');
    }
  }

  async function reviseAnswerKey(answerKeyId: string) {
    setErr(null);
    try {
      await apiRequest('assessment', `/api/answer-keys/${answerKeyId}/revise`, {
        method: 'POST',
        body: JSON.stringify({
          modifications: [{ qNo: 1, acceptedOptions: ['A', 'B'], isDropped: false }],
          markFinal: true,
        }),
      });
      setMsg('Answer key revised & automatic re-scoring run queued.');
      setTimeout(refresh, 800);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Key revision failed');
    }
  }

  async function publishResults() {
    const latestRun = runsData?.runs?.find((r) => r.status === 'COMPLETED');
    if (!latestRun) {
      setErr('No COMPLETED scoring run available to publish.');
      return;
    }
    setErr(null);
    try {
      const res = await apiRequest<{ totalRanked: number }>('assessment', '/api/results/publish', {
        method: 'POST',
        body: JSON.stringify({ scoringRunId: latestRun.id, reason: 'Admin UI publication' }),
      });
      setMsg(`Published immutable result snapshot for ${res.totalRanked} candidates.`);
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Publication failed');
    }
  }

  async function reviewObjection(id: string, decision: 'UPHELD' | 'REJECTED') {
    setErr(null);
    try {
      await apiRequest('assessment', `/api/objections/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, reviewNotes: `Board admin marked ${decision}` }),
      });
      setMsg(`Objection ${decision}.`);
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Review failed');
    }
  }

  return (
    <div className="space-y-6">
      {msg && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">{msg}</div>}
      {err && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{err}</div>}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Applications</div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{appsData?.count ?? 0}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Centres</div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{centresData?.centres.length ?? 0}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Pending Outbox</div>
          <div className="mt-1 text-2xl font-bold text-indigo-700">{String(queueStats?.pendingOutbox ?? 0)}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Active Result Revision</div>
          <div className="mt-1 text-2xl font-bold text-emerald-700">
            {meritData?.publication ? `v${String(meritData.publication.revisionNumber)}` : 'None'}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Allocation & Centres */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">Centre Capacity & Deterministic Allocation</h3>
          <div className="mt-3 flex flex-wrap gap-2">
            <input
              value={seed}
              onChange={(e) => setSeed(e.target.value)}
              className="rounded border px-2 py-1.5 text-xs"
            />
            <button onClick={runAllocation} className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white">
              Run Allocation
            </button>
            <button onClick={generateBulkAdmitCards} className="rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white">
              Bulk Admit Cards
            </button>
          </div>
          <div className="mt-4 space-y-2">
            {(centresData?.centres ?? []).map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded border border-slate-100 bg-slate-50 p-2.5 text-xs">
                <div>
                  <div className="font-semibold">
                    {c.code} ({c.districtCode}) · <span className={c.status === 'ACTIVE' ? 'text-emerald-700' : 'text-red-600'}>{c.status}</span>
                  </div>
                  <div className="text-slate-500">
                    {c.shifts.map((s) => `${s.shiftCode}: ${s.allocatedCount}/${s.capacity}`).join(' | ')}
                  </div>
                </div>
                {c.status === 'ACTIVE' && (
                  <button
                    onClick={() => cancelCentre(c.id)}
                    className="rounded border border-red-200 bg-red-50 px-2 py-1 text-red-700 hover:bg-red-100"
                  >
                    Cancel & Reallocate
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>

        {/* Scoring, Answer Keys & Publication */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">Answer Keys, Scoring & Atomic Publication</h3>
          <div className="mt-3 flex flex-wrap gap-2">
            <button onClick={triggerScoringRun} className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white">
              Trigger Scoring Run
            </button>
            <button onClick={publishResults} className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">
              Publish Results Snapshot
            </button>
          </div>
          <div className="mt-3 space-y-2">
            {(keysData?.answerKeys ?? []).map((k) => (
              <div key={k.id} className="flex items-center justify-between rounded border bg-slate-50 px-3 py-2 text-xs">
                <span>
                  <strong>{k.shiftCode}</strong> · Active v{k.activeVersion}
                </span>
                <button
                  onClick={() => reviseAnswerKey(k.id)}
                  className="rounded border border-indigo-300 bg-white px-2.5 py-1 text-indigo-700"
                >
                  Revise Key & Re-score
                </button>
              </div>
            ))}
          </div>
          <div className="mt-3 text-xs text-slate-600">
            <strong>Scoring Runs:</strong>{' '}
            {(runsData?.runs ?? []).slice(0, 3).map((r) => `${String(r.status)} (${String(r.scoredSheets)} sheets)`).join(', ') || 'None'}
          </div>
          <div className="mt-3">
            <h4 className="text-xs font-semibold text-slate-700">Objections Queue ({objData?.objections.length ?? 0})</h4>
            <div className="mt-1 space-y-1">
              {(objData?.objections ?? []).slice(0, 5).map((o) => (
                <div key={String(o.id)} className="flex items-center justify-between rounded border px-2 py-1 text-xs">
                  <span>Q{String(o.questionNumber)} · Claim {String(o.claimedOption)} · {String(o.status)}</span>
                  {o.status === 'SUBMITTED' && (
                    <span className="flex gap-1">
                      <button onClick={() => reviewObjection(String(o.id), 'UPHELD')} className="rounded bg-emerald-600 px-2 py-0.5 text-white">Uphold</button>
                      <button onClick={() => reviewObjection(String(o.id), 'REJECTED')} className="rounded bg-slate-600 px-2 py-0.5 text-white">Reject</button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Queue Monitor */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-base font-semibold text-slate-900">BullMQ Queue & Outbox Live Telemetry</h3>
        <pre className="mt-2 overflow-x-auto rounded bg-slate-50 p-3 text-xs">
          {JSON.stringify(queueStats, null, 2)}
        </pre>
      </section>
    </div>
  );
}
