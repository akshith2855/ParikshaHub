import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { apiRequest, type AuthSession } from '../lib/api';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().min(2),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(10),
  category: z.enum(['GENERAL', 'OBC', 'SC', 'ST', 'EWS']),
  address: z.string().min(4),
  departmentPreference: z.enum(['DEPT_REVENUE', 'DEPT_EDUCATION', 'DEPT_HEALTH']),
});

const DEMO_ACCOUNTS = [
  { label: 'Candidate 1 (Paid)', email: 'candidate1@parikshahub.demo' },
  { label: 'Candidate 2 (Waiver + Wheelchair)', email: 'candidate2@parikshahub.demo' },
  { label: 'Board Admin', email: 'admin@parikshahub.demo' },
  { label: 'Exam Officer', email: 'exam.officer@parikshahub.demo' },
  { label: 'Finance Officer', email: 'finance.officer@parikshahub.demo' },
  { label: 'Dept: Revenue', email: 'dept.revenue@parikshahub.demo' },
];

export function AuthGate({ onSuccess }: { onSuccess: (session: AuthSession) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [error, setError] = useState<string | null>(null);

  const loginForm = useForm<z.infer<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: 'candidate1@parikshahub.demo', password: 'Pariksha@2026' },
  });

  const regForm = useForm<z.infer<typeof registerSchema>>({
    resolver: zodResolver(registerSchema),
    defaultValues: {
      category: 'GENERAL',
      departmentPreference: 'DEPT_REVENUE',
      dateOfBirth: '1999-05-15',
    },
  });

  const handleLogin = loginForm.handleSubmit(async (values) => {
    setError(null);
    try {
      const session = await apiRequest<AuthSession>('identity', '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(values),
      });
      onSuccess(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    }
  });

  const handleRegister = regForm.handleSubmit(async (values) => {
    setError(null);
    try {
      const session = await apiRequest<AuthSession>('identity', '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(values),
      });
      onSuccess(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    }
  });

  return (
    <div className="mx-auto max-w-2xl rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">
            {mode === 'login' ? 'Sign in to ParikshaHub' : 'Candidate Registration'}
          </h2>
          <p className="text-xs text-slate-500">Synthetic demo environment — password: Pariksha@2026</p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setMode('login')}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              mode === 'login' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'
            }`}
          >
            Login
          </button>
          <button
            type="button"
            onClick={() => setMode('register')}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              mode === 'register' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'
            }`}
          >
            Register
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </div>
      )}

      {mode === 'login' ? (
        <>
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700">Email</label>
              <input
                type="email"
                {...loginForm.register('email')}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700">Password</label>
              <input
                type="password"
                {...loginForm.register('password')}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <button
              type="submit"
              className="w-full rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
            >
              Sign In
            </button>
          </form>

          <div className="mt-5 border-t border-slate-100 pt-4">
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-500">
              Quick Fill Synthetic Demo Accounts
            </p>
            <div className="flex flex-wrap gap-2">
              {DEMO_ACCOUNTS.map((acc) => (
                <button
                  key={acc.email}
                  type="button"
                  onClick={() => {
                    loginForm.setValue('email', acc.email);
                    loginForm.setValue('password', 'Pariksha@2026');
                  }}
                  className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100"
                >
                  {acc.label}
                </button>
              ))}
            </div>
          </div>
        </>
      ) : (
        <form onSubmit={handleRegister} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-slate-700">Full Name</label>
            <input {...regForm.register('fullName')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Email</label>
            <input type="email" {...regForm.register('email')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Password (min 8 chars)</label>
            <input type="password" {...regForm.register('password')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Date of Birth</label>
            <input type="date" {...regForm.register('dateOfBirth')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Phone</label>
            <input {...regForm.register('phone')} placeholder="+919800000099" className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Category</label>
            <select {...regForm.register('category')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm">
              <option value="GENERAL">GENERAL</option>
              <option value="OBC">OBC</option>
              <option value="SC">SC (Fee Waiver)</option>
              <option value="ST">ST (Fee Waiver)</option>
              <option value="EWS">EWS (Fee Waiver)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Department Preference</label>
            <select {...regForm.register('departmentPreference')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm">
              <option value="DEPT_REVENUE">Revenue Department</option>
              <option value="DEPT_EDUCATION">Education Department</option>
              <option value="DEPT_HEALTH">Health Department</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Address</label>
            <input {...regForm.register('address')} className="mt-1 w-full rounded border px-3 py-1.5 text-sm" />
          </div>
          <div className="sm:col-span-2">
            <button
              type="submit"
              className="mt-2 w-full rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
            >
              Register Synthetic Candidate
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
