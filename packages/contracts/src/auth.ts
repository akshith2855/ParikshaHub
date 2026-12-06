import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { unauthorized, forbidden } from './errors.js';
import type { Role } from './roles.js';

export interface AuthUser {
  userId: string;
  email: string;
  role: Role;
  departmentCode?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      correlationId?: string;
      isInternalService?: boolean;
    }
  }
}

function getJwtSecret(): string {
  return process.env.JWT_SECRET ?? 'parikshahub-local-dev-jwt-secret-change-in-prod-2026';
}

export function signJwt(payload: AuthUser, expiresIn: string = '12h'): string {
  return jwt.sign(payload, getJwtSecret(), { expiresIn } as jwt.SignOptions);
}

export function verifyJwt(token: string): AuthUser {
  return jwt.verify(token, getJwtSecret()) as AuthUser;
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const internalHeader = req.header('x-internal-service-token');
  const expectedInternal = process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';
  if (internalHeader && internalHeader === expectedInternal) {
    req.isInternalService = true;
    return next();
  }

  const header = req.header('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return next(unauthorized('Missing or invalid Authorization header'));
  }

  const token = header.slice('Bearer '.length).trim();
  try {
    req.user = verifyJwt(token);
    next();
  } catch {
    next(unauthorized('Invalid or expired JWT token'));
  }
}

export function requireRole(...allowedRoles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (req.isInternalService) {
      return next();
    }
    if (!req.user) {
      return next(unauthorized());
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(forbidden(`Role ${req.user.role} is not permitted for this operation`));
    }
    next();
  };
}
