import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { createLogger, sha256Hex } from '@parikshahub/contracts';

const logger = createLogger('s3-local');
const app = express();
const dataDir = path.resolve(process.env.S3_LOCAL_DIR ?? path.join(process.cwd(), '.local-data/s3'));
const port = Number(process.env.S3_LOCAL_PORT ?? 9000);

app.use(express.raw({ type: '*/*', limit: '50mb' }));

function resolveSafePath(bucket: string, key = ''): string {
  const cleanBucket = bucket.replace(/[^a-zA-Z0-9._-]/g, '_');
  const cleanKey = key.replace(/\.\./g, '_').replace(/^\/+/, '');
  return path.join(dataDir, cleanBucket, cleanKey);
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 's3-local', dataDir });
});

app.head('/:bucket', async (req, res) => {
  const dir = resolveSafePath(req.params.bucket);
  try {
    await fs.access(dir);
    res.status(200).end();
  } catch {
    res.status(404).end();
  }
});

app.put('/:bucket', async (req, res) => {
  const dir = resolveSafePath(req.params.bucket);
  await fs.mkdir(dir, { recursive: true });
  res.status(200).end();
});

app.head('/:bucket/*', async (req, res) => {
  const key = (req.params as Record<string, string>)[0] ?? '';
  const filePath = resolveSafePath(req.params.bucket, key);
  try {
    const stat = await fs.stat(filePath);
    res.setHeader('Content-Length', String(stat.size));
    res.status(200).end();
  } catch {
    res.status(404).end();
  }
});

app.put('/:bucket/*', async (req, res) => {
  const key = (req.params as Record<string, string>)[0] ?? '';
  const filePath = resolveSafePath(req.params.bucket, key);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? '');
  await fs.writeFile(filePath, buf);
  const contentType = req.header('content-type') ?? 'application/octet-stream';
  await fs.writeFile(`${filePath}.meta.json`, JSON.stringify({ contentType, size: buf.length }));
  res.setHeader('ETag', `"${sha256Hex(buf)}"`);
  res.status(200).end();
});

app.get('/:bucket/*', async (req, res) => {
  const key = (req.params as Record<string, string>)[0] ?? '';
  const filePath = resolveSafePath(req.params.bucket, key);
  try {
    const buf = await fs.readFile(filePath);
    let contentType = 'application/octet-stream';
    try {
      const meta = JSON.parse(await fs.readFile(`${filePath}.meta.json`, 'utf8')) as { contentType?: string };
      if (meta.contentType) contentType = meta.contentType;
    } catch {
      // ignore missing meta
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(buf.length));
    res.status(200).send(buf);
  } catch {
    res.status(404).send('<Error><Code>NoSuchKey</Code></Error>');
  }
});

app.delete('/:bucket/*', async (req, res) => {
  const key = (req.params as Record<string, string>)[0] ?? '';
  const filePath = resolveSafePath(req.params.bucket, key);
  await fs.rm(filePath, { force: true });
  await fs.rm(`${filePath}.meta.json`, { force: true });
  res.status(204).end();
});

await fs.mkdir(dataDir, { recursive: true });
app.listen(port, '127.0.0.1', () => {
  logger.info({ port, dataDir }, 'Local S3-compatible object store listening');
});
