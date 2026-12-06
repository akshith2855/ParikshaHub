import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';

interface AppData {
  profile: {
    id: string;
    fullName: string;
    category: string;
    departmentPreference: string;
    photos: Array<{ id: string; version: number; s3Key: string }>;
  };
  application: {
    id: string;
    applicationNumber: string;
    status: string;
    feeWaiverEligible: boolean;
    feeAmountPaise: number;
    preferences: Array<{ rank: number; districtCode: string; districtName: string }>;
    accessibility: { requiresWheelchair: boolean; requiresScribe: boolean; requiresGroundFloor: boolean } | null;
  } | null;
}

export function CandidatePortal() {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [pref1, setPref1] = useState('PUNE');
  const [pref2, setPref2] = useState('MUMBAI');
  const [pref3, setPref3] = useState('NAGPUR');
  const [wheelchair, setWheelchair] = useState(false);
  const [scribe, setScribe] = useState(false);
  const [groundFloor, setGroundFloor] = useState(false);
  const [gwMode, setGwMode] = useState<'NORMAL' | 'TIMEOUT' | 'DUPLICATE_CALLBACK'>('NORMAL');

  const [objQNo, setObjQNo] = useState(1);
  const [objOption, setObjOption] = useState<'A' | 'B' | 'C' | 'D' | 'DROP'>('B');
  const [objRationale, setObjRationale] = useState('Option B matches standard reference textbook');

  const { data: appData } = useQuery({
    queryKey: ['my-app'],
    queryFn: () => apiRequest<AppData>('identity', '/api/applications/mine'),
  });

  const { data: districtsData } = useQuery({
    queryKey: ['districts'],
    queryFn: () => apiRequest<{ districts: Array<{ code: string; name: string }> }>('exam-ops', '/api/districts'),
  });

  const { data: paymentsData } = useQuery({
    queryKey: ['my-payments'],
    queryFn: () => apiRequest<{ payments: Array<Record<string, unknown>> }>('payments', '/api/payments/mine'),
  });

  const { data: allocData } = useQuery({
    queryKey: ['my-allocation'],
    queryFn: () => apiRequest<{ allocation: Record<string, unknown> | null }>('exam-ops', '/api/allocations/mine'),
  });

  const { data: admitData } = useQuery({
    queryKey: ['my-admit-card'],
    queryFn: () => apiRequest<{ admitCard: Record<string, unknown> | null }>('exam-ops', '/api/admit-cards/mine'),
  });

  const { data: resultData } = useQuery({
    queryKey: ['my-result'],
    queryFn: async () => {
      try {
        return await apiRequest<{
          result: Record<string, unknown> | null;
          revisions: Array<Record<string, unknown>>;
        }>('assessment', '/api/results/mine');
      } catch (e) {
        return { result: null, revisions: [], blockedMessage: e instanceof Error ? e.message : 'Unavailable' };
      }
    },
  });

  const { data: keysData } = useQuery({
    queryKey: ['answer-keys'],
    queryFn: () => apiRequest<{ answerKeys: Array<{ id: string; shiftCode: string; versions: Array<{ id: string; version: number }> }> }>('assessment', '/api/answer-keys'),
  });

  const { data: objData } = useQuery({
    queryKey: ['my-objections'],
    queryFn: () => apiRequest<{ objections: Array<Record<string, unknown>> }>('assessment', '/api/objections'),
  });

  const { data: notifData } = useQuery({
    queryKey: ['my-notifs'],
    queryFn: () => apiRequest<{ notifications: Array<Record<string, unknown>> }>('notifications', '/api/notifications/mine'),
  });

  const refreshAll = () => {
    void qc.invalidateQueries();
  };

  async function saveDraft() {
    setErr(null);
    setMsg(null);
    try {
      const districtMap = new Map((districtsData?.districts ?? []).map((d) => [d.code, d.name]));
      await apiRequest('identity', '/api/applications', {
        method: 'POST',
        body: JSON.stringify({
          preferences: [
            { rank: 1, districtCode: pref1, districtName: districtMap.get(pref1) ?? pref1 },
            { rank: 2, districtCode: pref2, districtName: districtMap.get(pref2) ?? pref2 },
            { rank: 3, districtCode: pref3, districtName: districtMap.get(pref3) ?? pref3 },
          ],
          accessibility: {
            requiresWheelchair: wheelchair,
            requiresScribe: scribe,
            requiresGroundFloor: groundFloor,
          },
        }),
      });
      setMsg('Draft application saved.');
      refreshAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to save draft');
    }
  }

  async function submitApplication() {
    setErr(null);
    setMsg(null);
    try {
      await apiRequest('identity', '/api/applications/submit', { method: 'POST' });
      setMsg('Application submitted and outbox event queued.');
      refreshAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to submit');
    }
  }

  async function uploadSyntheticPhoto() {
    setErr(null);
    setMsg(null);
    try {
      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      await apiRequest('identity', '/api/candidates/photo', {
        method: 'POST',
        body: JSON.stringify({ photoBase64: pngBase64, contentType: 'image/png' }),
      });
      setMsg('Candidate photo uploaded to S3 object storage.');
      refreshAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Photo upload failed');
    }
  }

  async function payExamFee() {
    if (!appData?.application) return;
    setErr(null);
    setMsg(null);
    try {
      const res = await apiRequest<{ payment: { id: string; status: string } }>('payments', '/api/payments/initiate', {
        method: 'POST',
        headers: { 'idempotency-key': `ui-exam-${appData.application.id}-${Date.now()}` },
        body: JSON.stringify({
          applicationId: appData.application.id,
          purpose: 'EXAM_FEE',
          gatewayMode: gwMode,
        }),
      });
      setMsg(`Payment initiated (${res.payment.status}).`);
      setTimeout(refreshAll, 500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Payment failed');
    }
  }

  async function reconcilePayment(paymentId: string) {
    setErr(null);
    try {
      await apiRequest('payments', `/api/payments/${paymentId}/reconcile`, { method: 'POST' });
      setMsg('Reconciled payment with gateway status.');
      refreshAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Reconcile failed');
    }
  }

  async function regenerateAdmitCard() {
    if (!appData?.application) return;
    setErr(null);
    try {
      await apiRequest('exam-ops', `/api/admit-cards/${appData.application.id}/regenerate`, { method: 'POST' });
      setMsg('Priority admit card regeneration requested.');
      setTimeout(refreshAll, 700);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Regeneration failed');
    }
  }

  async function submitObjection() {
    const keyVerId = keysData?.answerKeys?.[0]?.versions?.[0]?.id;
    if (!keyVerId || !appData?.application) return;
    setErr(null);
    try {
      const objRes = await apiRequest<{ objection: { id: string } }>('assessment', '/api/objections', {
        method: 'POST',
        body: JSON.stringify({
          answerKeyVersionId: keyVerId,
          questionNumber: Number(objQNo),
          claimedOption: objOption,
          rationale: objRationale,
        }),
      });
      await apiRequest('payments', '/api/payments/initiate', {
        method: 'POST',
        headers: { 'idempotency-key': `obj-fee-${objRes.objection.id}` },
        body: JSON.stringify({
          applicationId: appData.application.id,
          purpose: 'OBJECTION_FEE',
          referenceId: objRes.objection.id,
        }),
      });
      setMsg(`Objection Q${objQNo} submitted & ₹100 objection fee initiated.`);
      setTimeout(refreshAll, 500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Objection failed');
    }
  }

  const app = appData?.application;
  const admitCard = admitData?.admitCard as {
    id?: string;
    status?: string;
    activeVersion?: number;
    qrToken?: string;
    downloadCount?: number;
  } | null;

  return (
    <div className="space-y-6">
      {msg && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">{msg}</div>}
      {err && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{err}</div>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Application & Profile Card */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold text-slate-900">1. Application & Preferences</h3>
            {app && (
              <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700">
                {app.applicationNumber} · {app.status}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Candidate: {appData?.profile.fullName} · Category: {appData?.profile.category} · Photos uploaded: {appData?.profile.photos.length ?? 0}
          </p>

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={uploadSyntheticPhoto}
              className="rounded border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Upload Synthetic Photo (v{(appData?.profile.photos[0]?.version ?? 0) + 1})
            </button>
          </div>

          {(!app || app.status === 'DRAFT') && (
            <div className="mt-4 space-y-3 border-t border-slate-100 pt-4">
              <div className="grid grid-cols-3 gap-2">
                {[['Pref 1', pref1, setPref1], ['Pref 2', pref2, setPref2], ['Pref 3', pref3, setPref3]].map(
                  ([label, val, setter]) => (
                    <div key={label as string}>
                      <label className="block text-xs font-medium text-slate-600">{label as string}</label>
                      <select
                        value={val as string}
                        onChange={(e) => (setter as React.Dispatch<React.SetStateAction<string>>)(e.target.value)}
                        className="mt-1 w-full rounded border px-2 py-1 text-xs"
                      >
                        {(districtsData?.districts ?? []).map((d) => (
                          <option key={d.code} value={d.code}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  ),
                )}
              </div>
              <div className="flex flex-wrap gap-4 text-xs text-slate-700">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={wheelchair} onChange={(e) => setWheelchair(e.target.checked)} />
                  Wheelchair Access
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={groundFloor} onChange={(e) => setGroundFloor(e.target.checked)} />
                  Ground Floor
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={scribe} onChange={(e) => setScribe(e.target.checked)} />
                  Scribe Required
                </label>
              </div>
              <div className="flex gap-2">
                <button onClick={saveDraft} className="rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white">
                  Save Draft
                </button>
                <button onClick={submitApplication} className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white">
                  Submit Application
                </button>
              </div>
            </div>
          )}

          {app && (
            <div className="mt-4 space-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600">
              <div>
                Preferences:{' '}
                {app.preferences.map((p) => `#${p.rank} ${p.districtCode}`).join(' → ')}
              </div>
              <div>Fee Waiver Eligible: {app.feeWaiverEligible ? 'Yes (₹0)' : 'No (₹500)'}</div>
            </div>
          )}
        </section>

        {/* Payment Card */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">2. Examination Fee Payment (₹500)</h3>
          {app && !app.feeWaiverEligible && app.status === 'PAYMENT_PENDING' && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <select
                value={gwMode}
                onChange={(e) => setGwMode(e.target.value as typeof gwMode)}
                className="rounded border px-2 py-1.5 text-xs"
              >
                <option value="NORMAL">Gateway: Normal Success</option>
                <option value="TIMEOUT">Gateway: Simulate Timeout</option>
                <option value="DUPLICATE_CALLBACK">Gateway: Duplicate Callbacks</option>
              </select>
              <button onClick={payExamFee} className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">
                Pay ₹500
              </button>
            </div>
          )}
          <div className="mt-3 space-y-2">
            {(paymentsData?.payments ?? []).map((p) => (
              <div key={String(p.id)} className="flex items-center justify-between rounded border border-slate-100 bg-slate-50 px-3 py-2 text-xs">
                <div>
                  <span className="font-semibold">{String(p.purpose)}</span> · ₹{Number(p.amountPaise) / 100} ·{' '}
                  <span className="font-medium text-indigo-700">{String(p.status)}</span>
                </div>
                {p.status === 'TIMED_OUT' && (
                  <button
                    onClick={() => reconcilePayment(String(p.id))}
                    className="rounded bg-amber-600 px-2 py-1 text-white"
                  >
                    Reconcile
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>

        {/* Centre Allocation & Admit Card */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">3. Seat Allocation & Admit Card</h3>
          {allocData?.allocation ? (
            <pre className="mt-3 overflow-x-auto rounded bg-slate-50 p-3 text-xs">
              {JSON.stringify(allocData.allocation, null, 2)}
            </pre>
          ) : (
            <p className="mt-2 text-xs text-slate-500">No active seat allocation yet.</p>
          )}
          {admitCard && (
            <div className="mt-3 rounded-lg border border-indigo-100 bg-indigo-50 p-3 text-xs">
              <div>
                <strong>Status:</strong> {admitCard.status} · <strong>Version:</strong> v{admitCard.activeVersion} ·{' '}
                <strong>Downloads:</strong> {admitCard.downloadCount}
              </div>
              <div className="mt-1 break-all">
                <strong>QR Token:</strong> {admitCard.qrToken}
              </div>
              <div className="mt-2 flex gap-2">
                {admitCard.status === 'READY' && (
                  <a
                    href={`/svc/exam-ops/api/admit-cards/${admitCard.id}/download`}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded bg-indigo-600 px-3 py-1 font-medium text-white"
                  >
                    Download PDF
                  </a>
                )}
                <button
                  onClick={regenerateAdmitCard}
                  className="rounded border border-indigo-300 bg-white px-3 py-1 font-medium text-indigo-700"
                >
                  Priority Regenerate
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Results & Objections */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-base font-semibold text-slate-900">4. Results, Mark Breakdown & Objections</h3>
          {resultData?.result ? (
            <pre className="mt-2 overflow-x-auto rounded bg-slate-50 p-3 text-xs">
              {JSON.stringify(resultData.result, null, 2)}
            </pre>
          ) : (
            <p className="mt-2 text-xs text-slate-500">
              {(resultData as { blockedMessage?: string } | undefined)?.blockedMessage ?? 'Results not yet published.'}
            </p>
          )}

          <div className="mt-4 border-t border-slate-100 pt-3">
            <h4 className="text-xs font-semibold text-slate-700">Submit Answer-Key Objection (₹100/question)</h4>
            <div className="mt-2 flex flex-wrap gap-2">
              <input
                type="number"
                min={1}
                max={150}
                value={objQNo}
                onChange={(e) => setObjQNo(Number(e.target.value))}
                className="w-20 rounded border px-2 py-1 text-xs"
              />
              <select
                value={objOption}
                onChange={(e) => setObjOption(e.target.value as typeof objOption)}
                className="rounded border px-2 py-1 text-xs"
              >
                <option value="A">Claim A</option>
                <option value="B">Claim B</option>
                <option value="C">Claim C</option>
                <option value="D">Claim D</option>
                <option value="DROP">Request DROP</option>
              </select>
              <input
                value={objRationale}
                onChange={(e) => setObjRationale(e.target.value)}
                className="flex-1 rounded border px-2 py-1 text-xs"
              />
              <button onClick={submitObjection} className="rounded bg-slate-900 px-3 py-1 text-xs font-medium text-white">
                Submit & Pay ₹100
              </button>
            </div>
            {(objData?.objections ?? []).length > 0 && (
              <div className="mt-2 text-xs text-slate-600">
                My Objections: {(objData?.objections ?? []).map((o) => `Q${o.questionNumber} (${o.status})`).join(', ')}
              </div>
            )}
          </div>

          <div className="mt-3 border-t border-slate-100 pt-2 text-xs text-slate-500">
            Notifications received: {(notifData?.notifications ?? []).length}
          </div>
        </section>
      </div>
    </div>
  );
}
