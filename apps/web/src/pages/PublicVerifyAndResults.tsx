import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiRequest } from '../lib/api';

export function PublicVerifyPage() {
  const [searchParams] = useSearchParams();
  const [token, setToken] = useState(searchParams.get('token') ?? '');
  const [verifyData, setVerifyData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [appNo, setAppNo] = useState('PH2026-0001');
  const [resultData, setResultData] = useState<Record<string, unknown> | null>(null);
  const [resultErr, setResultErr] = useState<string | null>(null);

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setVerifyData(null);
    try {
      const res = await apiRequest<Record<string, unknown>>(
        'exam-ops',
        `/api/admit-cards/verify/${encodeURIComponent(token.trim())}`,
      );
      setVerifyData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    }
  }

  async function handleResultLookup(e: React.FormEvent) {
    e.preventDefault();
    setResultErr(null);
    setResultData(null);
    try {
      const res = await apiRequest<{ result: Record<string, unknown> }>(
        'assessment',
        `/api/results/lookup?applicationNumber=${encodeURIComponent(appNo.trim())}`,
      );
      setResultData(res.result);
    } catch (err) {
      setResultErr(err instanceof Error ? err.message : 'Lookup failed');
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-base font-semibold text-slate-900">Privacy-Preserving Admit Card QR Verification</h3>
        <p className="mt-1 text-xs text-slate-500">
          Verifies active card version & allocation without exposing candidate PII. Superseded cards show invalid.
        </p>
        <form onSubmit={handleVerify} className="mt-4 flex gap-2">
          <input
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Enter QR Token (e.g. QR-...)"
            className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-sm"
          />
          <button
            type="submit"
            className="rounded-md bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
          >
            Verify
          </button>
        </form>
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {verifyData && (
          <pre className="mt-3 overflow-x-auto rounded bg-slate-50 p-3 text-xs text-slate-800">
            {JSON.stringify(verifyData, null, 2)}
          </pre>
        )}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-base font-semibold text-slate-900">Public Result Lookup (Read Model + Redis Cache)</h3>
        <p className="mt-1 text-xs text-slate-500">
          Enforces announced publication time gate. Available even if scoring workers are offline.
        </p>
        <form onSubmit={handleResultLookup} className="mt-4 flex gap-2">
          <input
            value={appNo}
            onChange={(e) => setAppNo(e.target.value)}
            placeholder="Application Number (e.g. PH2026-0001)"
            className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-sm"
          />
          <button
            type="submit"
            className="rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-700"
          >
            Lookup
          </button>
        </form>
        {resultErr && <p className="mt-3 text-sm text-amber-700">{resultErr}</p>}
        {resultData && (
          <pre className="mt-3 overflow-x-auto rounded bg-slate-50 p-3 text-xs text-slate-800">
            {JSON.stringify(resultData, null, 2)}
          </pre>
        )}
      </div>
    </div>
  );
}
