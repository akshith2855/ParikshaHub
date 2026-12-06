import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';

export function getS3Bucket(): string {
  return process.env.S3_BUCKET ?? 'parikshahub-artifacts';
}

export function createS3Client(): S3Client {
  return new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
    region: process.env.S3_REGION ?? 'ap-south-1',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? 'parikshaadmin',
      secretAccessKey: process.env.S3_SECRET_KEY ?? 'parikshaadminsecret',
    },
  });
}

export async function ensureBucket(client: S3Client, bucket = getS3Bucket()): Promise<void> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch {
      // Bucket may have been created concurrently
    }
  }
}

export async function uploadObject(
  client: S3Client,
  key: string,
  body: Buffer,
  contentType: string,
  bucket = getS3Bucket(),
): Promise<void> {
  await ensureBucket(client, bucket);
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function downloadObject(
  client: S3Client,
  key: string,
  bucket = getS3Bucket(),
): Promise<{ body: Buffer; contentType: string }> {
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks: Uint8Array[] = [];
  if (res.Body) {
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }
  }
  return {
    body: Buffer.concat(chunks),
    contentType: res.ContentType ?? 'application/octet-stream',
  };
}

export async function objectExists(
  client: S3Client,
  key: string,
  bucket = getS3Bucket(),
): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}
