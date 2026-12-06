import 'dotenv/config';
import { z } from 'zod';
import { createServiceApp, mulberry32, sha256Hex, TOTAL_QUESTIONS } from '@parikshahub/contracts';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'scanning-hub-sim',
  enableRateLimit: false,
});

function generateSyntheticSheetPayload(applicationNumber: string, shiftCode: string, corrupt: boolean, unreadableCount: number) {
  if (corrupt) {
    const raw = Buffer.from(`CORRUPT-IMAGE-BYTES-${applicationNumber}-TRUNCATED`, 'utf8');
    return {
      applicationNumber,
      shiftCode,
      isCorrupt: true,
      contentBase64: raw.toString('base64'),
      sha256: sha256Hex(raw),
      responses: null,
    };
  }

  const rng = mulberry32(`${applicationNumber}:${shiftCode}`);
  const opts = ['A', 'B', 'C', 'D'];
  const responses: string[] = [];
  for (let i = 0; i < TOTAL_QUESTIONS; i++) {
    if (i < unreadableCount) {
      responses.push('UNREADABLE');
    } else {
      const r = rng();
      if (r < 0.08) responses.push('BLANK');
      else if (r < 0.1) responses.push('MULTI');
      else responses.push(opts[Math.floor(rng() * 4)]);
    }
  }

  // Deterministic valid PNG-like synthetic OMR payload wrapping JSON metadata
  const payloadObj = {
    magic: 'PARIKSHAHUB_OMR_V1',
    applicationNumber,
    shiftCode,
    responses,
  };
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const raw = Buffer.concat([pngHeader, Buffer.from(JSON.stringify(payloadObj), 'utf8')]);

  return {
    applicationNumber,
    shiftCode,
    isCorrupt: false,
    contentBase64: raw.toString('base64'),
    sha256: sha256Hex(raw),
    responses,
  };
}

app.post('/generate-batch', (req, res) => {
  const schema = z.object({
    shiftCode: z.string().default('SHIFT_MORNING'),
    sheets: z.array(
      z.object({
        applicationNumber: z.string(),
        corrupt: z.boolean().default(false),
        unreadableCount: z.number().int().min(0).max(150).default(0),
      }),
    ),
  });
  const input = schema.parse(req.body);
  const generated = input.sheets.map((s) =>
    generateSyntheticSheetPayload(s.applicationNumber, input.shiftCode, s.corrupt, s.unreadableCount),
  );
  res.json({ count: generated.length, sheets: generated });
});

finalizeErrorHandlers();

const port = Number(process.env.SCANNING_HUB_SIM_PORT ?? 4102);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'Scanning hub simulator listening');
});
