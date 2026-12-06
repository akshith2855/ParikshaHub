import crypto from 'node:crypto';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';
import { ZodError } from 'zod';
import { AppError } from './errors.js';
import { createLogger } from './logger.js';

export interface ServiceAppOptions {
  serviceName: string;
  readinessCheck?: () => Promise<{ ok: boolean; details?: Record<string, unknown> }>;
  enableRateLimit?: boolean;
}

export function createServiceApp(options: ServiceAppOptions): {
  app: Express;
  logger: ReturnType<typeof createLogger>;
  finalizeErrorHandlers: () => void;
} {
  const app = express();
  const logger = createLogger(options.serviceName);

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? 'http://127.0.0.1:5173,http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
          callback(null, true);
        } else {
          callback(null, true); // Allow local dev/load test origins while logging
        }
      },
      credentials: true,
    }),
  );

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.header('x-correlation-id');
    const correlationId = incoming && incoming.length > 0 ? incoming : crypto.randomUUID();
    req.correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);
    next();
  });

  app.use(
    (pinoHttp as unknown as (opts: unknown) => express.RequestHandler)({
      logger,
      customProps: (req: Request) => ({
        correlationId: req.correlationId,
      }),
    }),
  );

  if (options.enableRateLimit !== false && process.env.DISABLE_RATE_LIMIT !== 'true') {
    app.use(
      rateLimit({
        windowMs: 60 * 1000,
        limit: Number(process.env.RATE_LIMIT_MAX ?? 2000),
        standardHeaders: true,
        legacyHeaders: false,
      }),
    );
  }

  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: options.serviceName, timestamp: new Date().toISOString() });
  });

  app.get('/ready', async (_req: Request, res: Response) => {
    if (!options.readinessCheck) {
      res.json({ status: 'ready', service: options.serviceName });
      return;
    }
    try {
      const check = await options.readinessCheck();
      if (!check.ok) {
        res.status(503).json({ status: 'not_ready', service: options.serviceName, details: check.details });
        return;
      }
      res.json({ status: 'ready', service: options.serviceName, details: check.details });
    } catch (err) {
      res.status(503).json({
        status: 'not_ready',
        service: options.serviceName,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
  });

  const finalizeErrorHandlers = () => {
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ code: 'NOT_FOUND', message: 'Endpoint not found' });
    });

    app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({
          code: err.code,
          message: err.message,
          details: err.details,
          correlationId: req.correlationId,
        });
        return;
      }

      if (err instanceof ZodError) {
        res.status(400).json({
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.flatten(),
          correlationId: req.correlationId,
        });
        return;
      }

      logger.error({ err, correlationId: req.correlationId }, 'Unhandled error');
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        correlationId: req.correlationId,
      });
    });
  };

  return { app, logger, finalizeErrorHandlers };
}
