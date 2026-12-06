export type Role =
  | 'CANDIDATE'
  | 'BOARD_ADMIN'
  | 'EXAM_OFFICER'
  | 'FINANCE_OFFICER'
  | 'DEPARTMENT_USER';

export interface AuthSession {
  token: string;
  user: {
    id: string;
    email: string;
    role: Role;
    departmentCode?: string | null;
    candidateId?: string | null;
    fullName?: string | null;
  };
}

const SESSION_KEY = 'parikshahub_session';

export function getStoredSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as AuthSession) : null;
  } catch {
    return null;
  }
}

export function setStoredSession(session: AuthSession | null): void {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
  } else {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }
}

export type ServicePrefix = 'identity' | 'payments' | 'exam-ops' | 'assessment' | 'notifications';

export async function apiRequest<T>(
  service: ServicePrefix,
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const session = getStoredSession();
  const headers = new Headers(options.headers);
  if (!headers.has('content-type') && !(options.body instanceof FormData)) {
    headers.set('content-type', 'application/json');
  }
  if (session?.token) {
    headers.set('authorization', `Bearer ${session.token}`);
  }

  const resp = await fetch(`/svc/${service}${path}`, {
    ...options,
    headers,
  });

  const contentType = resp.headers.get('content-type') ?? '';
  if (!resp.ok) {
    let errBody: { message?: string; code?: string } = {};
    if (contentType.includes('application/json')) {
      errBody = (await resp.json()) as { message?: string; code?: string };
    }
    throw new Error(errBody.message ?? `HTTP ${resp.status} error`);
  }

  if (contentType.includes('application/json')) {
    return (await resp.json()) as T;
  }
  return (await resp.text()) as unknown as T;
}
