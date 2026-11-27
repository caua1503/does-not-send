import { buildApp, type AppContext } from "../src/app.js";
import type { FastifyInstance } from "fastify";
import type { Config } from "../src/utils/config.js";
import { DEFAULT_TIMING_CONFIG } from "../src/session/timing.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Writable } from "node:stream";

export function createMultipartPayload(
  files: Array<{ name: string; content: Buffer; filename: string; contentType?: string }>,
  fields: Array<{ name: string; value: string }> = [],
): { body: Buffer; contentType: string } {
  const boundary = "----TestBoundary" + Date.now();
  const parts: Buffer[] = [];

  // Fields first: the server streams file parts and reads them before the bytes.
  for (const field of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`,
      ),
    );
  }

  for (const file of files) {
    const ct = file.contentType ?? "application/octet-stream";
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${ct}\r\n\r\n`,
      ),
    );
    parts.push(file.content);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

import type { Clock } from "../src/session/clock.js";

export interface TestContext {
  app: FastifyInstance;
  config: Config;
  tempDir: string;
}

export async function createTestApp(
  overrides?: Partial<Config>,
  options?: { clock?: Clock; startSweeper?: boolean; loggerStream?: Writable },
): Promise<TestContext> {
  const tempDir = await mkdtemp(join(tmpdir(), "dns-test-"));

  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    tempDir,
    maxFileSize: 10 * 1024 * 1024, // 10MB for tests
    maxFilesPerSession: 5,
    allowedOrigins: ["*"],
    publicBaseUrl: "http://localhost:3000",
    heartbeatTimeoutMs: DEFAULT_TIMING_CONFIG.heartbeatTimeoutMs,
    wsAuthTimeoutMs: 5_000,
    cleanupMaxAttempts: 5,
    cleanupInitialDelayMs: 100,
    ...overrides,
  };

  const app = await buildApp(config, {
    clock: options?.clock,
    startSweeper: options?.startSweeper ?? (options?.clock ? false : true),
    loggerStream: options?.loggerStream,
  });

  return { app, config, tempDir };
}

export function getAppContext(app: FastifyInstance): AppContext {
  return (app as unknown as { ctx: AppContext }).ctx;
}

export async function cleanupTestApp(ctx: TestContext): Promise<void> {
  // onClose já roda sessionStore.shutdown() e recorder.close(); fechar o app drena a fila antes do sweeper parar.
  await ctx.app.close();
  try {
    await rm(ctx.tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export interface SessionTokens {
  id: string;
  ownerToken: string;
  computerToken?: string;
  uploadToken: string;
  qrToken?: string;
  visualId?: string;
}

export async function createSession(app: FastifyInstance, autoPair = true): Promise<SessionTokens> {
  const res = await app.inject({
    method: "POST",
    url: "/api/sessions",
  });
  const data = res.json() as SessionTokens;

  if (autoPair && data.qrToken) {
    const pairRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${data.id}/pair`,
      payload: { qrToken: data.qrToken },
    });
    if (pairRes.statusCode === 200) {
      const pairJson = pairRes.json() as { phoneCredential: string };
      data.uploadToken = pairJson.phoneCredential;
      delete data.qrToken;
    }
  }

  return data;
}

/** Upload a single file via multipart, returns parsed JSON result */
export async function uploadFile(
  app: FastifyInstance,
  session: SessionTokens,
  content: string | Buffer,
  filename: string,
  contentType = "application/octet-stream",
): Promise<{ id: string; originalName: string; size: number }> {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const { body, contentType: ct } = createMultipartPayload([
    { name: "file", content: buf, filename, contentType },
  ]);
  const res = await app.inject({
    method: "POST",
    url: `/api/sessions/${session.id}/files`,
    headers: { authorization: `Bearer ${session.uploadToken}`, "content-type": ct },
    body,
  });
  const json = res.json() as { files: Array<{ id: string; originalName: string; size: number }> };
  return json.files[0]!;
}
