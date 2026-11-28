import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Request, Response, Router } from "express";

/**
 * Mimic 编译产物缓存。
 *
 * 内核模块只能加载到与编译时完全一致的内核上，所以每种内核都要有一台主机
 * 编译一次。这里把编译结果按「mimic 版本 + 内核 + 架构 + 变体」存在面板上，
 * 同内核的其他主机安装时直接下载，不再装头文件和编译器。
 *
 * 产物会以 root 加载进内核，因此只接受持有有效 Agent Token 的请求；Agent
 * Token 只能由管理员签发，上传方和下载方属于同一信任域。请求不携带 Token
 * 本身，只带它的 SHA-256 和对产物描述、内容摘要的 HMAC，面板走 HTTP 时
 * Token 也不会明文出现在链路上。
 *
 * 本地规则（2026-11-28 决定 4、10）：上传只进入「待批准」，管理员在面板核对
 * 来源 Token、内核、架构、大小和 SHA-256 后批准，其他主机才能下载；已有条目
 * 不可覆盖，管理员可删除。
 */

export const MIMIC_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;
const MIMIC_CACHE_MAX_ENTRIES = 300;
const SIGNATURE_CONTEXT = "forwardx-mimic-cache-v1";
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 120;

export type MimicArtifactDescriptor = {
  kind: "kmod" | "cli";
  version: string;
  arch: string;
  hack: "kfunc" | "kprobe";
  kernelRelease: string;
  kernelBuild: string;
  libc: string;
};

type HeaderSource = Record<string, unknown>;

function header(headers: HeaderSource, name: string) {
  const value = headers[name];
  return String(Array.isArray(value) ? value[0] ?? "" : value ?? "").trim();
}

export function parseMimicArtifactDescriptor(headers: HeaderSource): MimicArtifactDescriptor | null {
  const kind = header(headers, "x-mimic-kind");
  const version = header(headers, "x-mimic-version");
  const arch = header(headers, "x-mimic-arch");
  const hack = header(headers, "x-mimic-hack");
  const kernelRelease = header(headers, "x-mimic-kernel-release");
  const kernelBuild = header(headers, "x-mimic-kernel-build").toLowerCase();
  const libc = header(headers, "x-mimic-libc");
  if (kind !== "kmod" && kind !== "cli") return null;
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return null;
  if (!/^[a-z0-9_]{2,16}$/.test(arch)) return null;
  if (hack !== "kfunc" && hack !== "kprobe") return null;
  if (kind === "kmod") {
    if (!/^[A-Za-z0-9][A-Za-z0-9._+~-]{2,127}$/.test(kernelRelease)) return null;
    if (!/^[a-f0-9]{64}$/.test(kernelBuild)) return null;
    if (libc) return null;
    return { kind, version, arch, hack, kernelRelease, kernelBuild, libc: "" };
  }
  if (kernelRelease || kernelBuild) return null;
  if (libc !== "glibc" && libc !== "musl") return null;
  return { kind, version, arch, hack, kernelRelease: "", kernelBuild: "", libc };
}

function canonical(descriptor: MimicArtifactDescriptor) {
  return [
    descriptor.kind,
    descriptor.version,
    descriptor.arch,
    descriptor.hack,
    descriptor.kernelRelease,
    descriptor.kernelBuild,
    descriptor.libc,
  ].join("\n");
}

export function mimicArtifactId(descriptor: MimicArtifactDescriptor) {
  return crypto.createHash("sha256").update(canonical(descriptor)).digest("hex");
}

export function mimicTokenId(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function signMimicArtifactRequest(token: string, method: string, descriptor: MimicArtifactDescriptor, bodySha256 = "") {
  const message = [SIGNATURE_CONTEXT, method.toUpperCase(), canonical(descriptor), bodySha256].join("\n");
  return crypto.createHmac("sha256", token).update(message).digest("hex");
}

export function verifyMimicArtifactRequest(input: {
  tokens: readonly string[];
  tokenId: string;
  signature: string;
  method: string;
  descriptor: MimicArtifactDescriptor;
  bodySha256?: string;
}) {
  const tokenId = input.tokenId.toLowerCase();
  const signature = input.signature.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(tokenId) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  for (const token of input.tokens) {
    if (!token || mimicTokenId(token) !== tokenId) continue;
    const expected = signMimicArtifactRequest(token, input.method, input.descriptor, input.bodySha256 || "");
    return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
  }
  return false;
}

/** 上传内容必须是 ELF；内核模块还要确实是为所声明的内核编译的 mimic 模块。 */
export function validateMimicArtifact(descriptor: MimicArtifactDescriptor, body: Buffer) {
  if (body.length < 64 || body.length > MIMIC_ARTIFACT_MAX_BYTES) return "size";
  if (body[0] !== 0x7f || body[1] !== 0x45 || body[2] !== 0x4c || body[3] !== 0x46) return "not-elf";
  if (descriptor.kind === "kmod") {
    if (!body.includes(Buffer.from(`vermagic=${descriptor.kernelRelease} `))) return "vermagic";
    if (!body.includes(Buffer.from("name=mimic\0"))) return "module-name";
  }
  return "";
}

export function mimicBuildCacheDir() {
  const configured = String(process.env.FORWARDX_MIMIC_CACHE_DIR || "").trim();
  return configured || path.resolve(process.cwd(), "data", "mimic-build-cache");
}

const MIMIC_ARTIFACT_ID_PATTERN = /^[a-f0-9]{64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export function isMimicArtifactId(value: unknown): value is string {
  return typeof value === "string" && MIMIC_ARTIFACT_ID_PATTERN.test(value);
}

function binPath(id: string) {
  return path.join(mimicBuildCacheDir(), `${id}.bin`);
}

function metaPath(id: string) {
  return path.join(mimicBuildCacheDir(), `${id}.json`);
}

function sha256Hex(body: Buffer) {
  return crypto.createHash("sha256").update(body).digest("hex");
}

/**
 * 缓存条目的元数据。产物会以 root 加载进内核，所以上传只进入「待批准」，
 * 管理员核对来源后批准；批准绑定当时的 SHA-256，文件内容一旦变化即失效。
 * `sourceTokenId` 是面板按签名核实过的 Token SHA-256，不采信客户端自报的主机。
 */
export type MimicArtifactMetadata = MimicArtifactDescriptor & {
  sha256: string;
  size: number;
  uploadedAt: string;
  sourceTokenId: string;
  approved: boolean;
  approvedSha256: string;
  approvedAt: string;
};

function parseMetadata(raw: string): MimicArtifactMetadata | null {
  let value: any;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const descriptor = parseMimicArtifactDescriptor({
    "x-mimic-kind": value.kind,
    "x-mimic-version": value.version,
    "x-mimic-arch": value.arch,
    "x-mimic-hack": value.hack,
    "x-mimic-kernel-release": value.kernelRelease,
    "x-mimic-kernel-build": value.kernelBuild,
    "x-mimic-libc": value.libc,
  });
  if (!descriptor) return null;
  const sha256 = String(value.sha256 || "").toLowerCase();
  const sourceTokenId = String(value.sourceTokenId || "").toLowerCase();
  const approvedSha256 = String(value.approvedSha256 || "").toLowerCase();
  const size = Number(value.size);
  if (!SHA256_PATTERN.test(sha256) || !SHA256_PATTERN.test(sourceTokenId)) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof value.approved !== "boolean") return null;
  if (value.approved && !SHA256_PATTERN.test(approvedSha256)) return null;
  return {
    ...descriptor,
    sha256,
    size,
    uploadedAt: String(value.uploadedAt || ""),
    sourceTokenId,
    approved: value.approved,
    approvedSha256: value.approved ? approvedSha256 : "",
    approvedAt: value.approved ? String(value.approvedAt || "") : "",
  };
}

async function readMetadata(id: string) {
  try {
    return parseMetadata(await fs.promises.readFile(metaPath(id), "utf8"));
  } catch {
    return null;
  }
}

async function writeMetadata(id: string, metadata: MimicArtifactMetadata) {
  const target = metaPath(id);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(temp, JSON.stringify(metadata, null, 2), { mode: 0o600 });
    await fs.promises.rename(temp, target);
  } catch (error) {
    await fs.promises.rm(temp, { force: true });
    throw error;
  }
}

/** 只返回已批准、且文件实际 SHA-256 与批准时一致的产物；元数据缺失或损坏一律不可下载。 */
export async function readMimicArtifact(descriptor: MimicArtifactDescriptor) {
  try {
    const id = mimicArtifactId(descriptor);
    const metadata = await readMetadata(id);
    if (!metadata || !metadata.approved || mimicArtifactId(metadata) !== id) return null;
    const body = await fs.promises.readFile(binPath(id));
    const sha256 = sha256Hex(body);
    if (sha256 !== metadata.approvedSha256) return null;
    if (validateMimicArtifact(descriptor, body)) return null;
    return { body, sha256 };
  } catch {
    return null;
  }
}

async function listCacheIds(dir: string) {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  const ids = new Set<string>();
  for (const name of names) {
    const match = /^([a-f0-9]{64})\.(bin|json)$/.exec(name);
    if (match) ids.add(match[1]);
  }
  return Array.from(ids);
}

/**
 * 缓存满时不自动淘汰任何条目：待批准产物及其来源记录只能由管理员删除，
 * 避免持有 Agent Token 的主机靠连续上传挤掉待审条目。满额时返回 507，
 * 安装脚本照常回退本机编译。
 */
async function hasRoomForUpload(dir: string) {
  return (await listCacheIds(dir)).length < MIMIC_CACHE_MAX_ENTRIES;
}

export class MimicArtifactExistsError extends Error {
  constructor() {
    super("Mimic artifact already exists");
    this.name = "MimicArtifactExistsError";
  }
}

export class MimicCacheFullError extends Error {
  constructor() {
    super("Mimic build cache is full");
    this.name = "MimicCacheFullError";
  }
}

/**
 * 以独占方式写入待批准条目：同 ID 已有产物（待批准或已批准）时抛出
 * MimicArtifactExistsError，并发上传只保留先写入的一份。
 */
export async function writeMimicArtifact(descriptor: MimicArtifactDescriptor, body: Buffer, sourceTokenId: string) {
  const tokenId = String(sourceTokenId || "").toLowerCase();
  if (!SHA256_PATTERN.test(tokenId)) throw new Error("Invalid source token id");
  const dir = mimicBuildCacheDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const id = mimicArtifactId(descriptor);
  const target = binPath(id);
  if (fs.existsSync(target) || fs.existsSync(metaPath(id))) throw new MimicArtifactExistsError();
  if (!(await hasRoomForUpload(dir))) throw new MimicCacheFullError();
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(temp, body, { mode: 0o600, flag: "wx" });
    // link() 在目标已存在时失败，不会覆盖并发写入的另一份产物。
    await fs.promises.link(temp, target);
  } catch (error: any) {
    if (error?.code === "EEXIST") throw new MimicArtifactExistsError();
    throw error;
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
  const sha256 = sha256Hex(body);
  // 元数据写入前该条目没有元数据，不会被下载。
  await writeMetadata(id, {
    ...descriptor,
    sha256,
    size: body.length,
    uploadedAt: new Date().toISOString(),
    sourceTokenId: tokenId,
    approved: false,
    approvedSha256: "",
    approvedAt: "",
  });
  return sha256;
}

export type MimicCacheEntryStatus = "pending" | "approved" | "changed" | "invalid";

export type MimicCacheEntry = {
  id: string;
  status: MimicCacheEntryStatus;
  metadata: MimicArtifactMetadata | null;
  /** 文件当前的 SHA-256；文件缺失时为空。 */
  actualSha256: string;
  actualSize: number;
};

async function inspectEntry(id: string): Promise<MimicCacheEntry> {
  const metadata = await readMetadata(id);
  const body = await fs.promises.readFile(binPath(id)).catch(() => null);
  const actualSha256 = body ? sha256Hex(body) : "";
  const actualSize = body ? body.length : 0;
  let status: MimicCacheEntryStatus;
  if (!metadata || !body || mimicArtifactId(metadata) !== id || validateMimicArtifact(metadata, body)) status = "invalid";
  else if (metadata.approved) status = actualSha256 === metadata.approvedSha256 ? "approved" : "changed";
  else status = actualSha256 === metadata.sha256 ? "pending" : "changed";
  return { id, status, metadata, actualSha256, actualSize };
}

export async function listMimicArtifacts() {
  const ids = await listCacheIds(mimicBuildCacheDir());
  const entries = await Promise.all(ids.map(inspectEntry));
  return entries.sort((left, right) => (
    (Date.parse(right.metadata?.uploadedAt || "") || 0) - (Date.parse(left.metadata?.uploadedAt || "") || 0)
  ));
}

/**
 * 批准记录文件当前的 SHA-256：当前内容必须仍是上传时的内容；
 * 传入 expectedSha256 时还必须与管理员在列表里看到的摘要一致。
 */
export async function approveMimicArtifact(id: string, expectedSha256?: string) {
  if (!isMimicArtifactId(id)) return { ok: false as const, reason: "not-found" as const };
  const entry = await inspectEntry(id);
  if (!entry.metadata || entry.status === "invalid") return { ok: false as const, reason: entry.actualSha256 ? "invalid" as const : "not-found" as const };
  const expected = String(expectedSha256 || "").toLowerCase();
  if (entry.actualSha256 !== entry.metadata.sha256 || (expected && entry.actualSha256 !== expected)) {
    return { ok: false as const, reason: "changed" as const };
  }
  await writeMetadata(id, {
    ...entry.metadata,
    approved: true,
    approvedSha256: entry.actualSha256,
    approvedAt: new Date().toISOString(),
  });
  return { ok: true as const, sha256: entry.actualSha256 };
}

export async function deleteMimicArtifact(id: string) {
  if (!isMimicArtifactId(id)) return false;
  const existed = fs.existsSync(binPath(id)) || fs.existsSync(metaPath(id));
  await fs.promises.rm(binPath(id), { force: true });
  await fs.promises.rm(metaPath(id), { force: true });
  return existed;
}

function readBoundedBody(req: Request, limit: number) {
  return new Promise<Buffer | null>((resolve) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > limit) { resolve(null); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", () => finish(null));
    req.on("aborted", () => finish(null));
  });
}

const requestWindows = new Map<string, { start: number; count: number }>();

function rateLimited(req: Request) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let entry = requestWindows.get(ip);
  if (!entry || now - entry.start >= RATE_WINDOW_MS) entry = { start: now, count: 0 };
  entry.count += 1;
  if (requestWindows.size > 4096) requestWindows.clear();
  requestWindows.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

type CacheRouteOptions = {
  /** 测试用：替换有效 Agent Token 的来源。 */
  loadTokens?: () => Promise<readonly string[]>;
  log?: (message: string) => void;
};

export function registerMimicBuildCacheRoutes(router: Router, options: CacheRouteOptions = {}) {
  // 延迟加载数据库模块，缓存逻辑和测试不必带起整个数据层。
  const loadTokens = options.loadTokens
    ?? (async () => (await import("./db")).getAgentAuthTokenCandidates());
  const log = options.log ?? ((message: string) => console.info(message));

  const authorize = async (req: Request, res: Response, bodySha256 = "") => {
    if (rateLimited(req)) {
      res.status(429).json({ error: "Too many requests" });
      return null;
    }
    const descriptor = parseMimicArtifactDescriptor(req.headers as HeaderSource);
    if (!descriptor) {
      res.status(400).json({ error: "Invalid artifact description" });
      return null;
    }
    const authorized = verifyMimicArtifactRequest({
      tokens: await loadTokens(),
      tokenId: header(req.headers as HeaderSource, "x-forwardx-token-id"),
      signature: header(req.headers as HeaderSource, "x-forwardx-signature"),
      method: req.method,
      descriptor,
      bodySha256,
    });
    if (!authorized) {
      res.status(401).json({ error: "Unauthorized" });
      return null;
    }
    return { descriptor, tokenId: header(req.headers as HeaderSource, "x-forwardx-token-id").toLowerCase() };
  };

  router.get("/api/agent/mimic-cache", async (req: Request, res: Response) => {
    try {
      const authorized = await authorize(req, res);
      if (!authorized) return;
      const artifact = await readMimicArtifact(authorized.descriptor);
      // 未批准、元数据缺失或损坏、内容与批准时不一致都按未缓存处理，安装脚本会回退本机编译。
      if (!artifact) {
        res.status(404).json({ error: "Not cached" });
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Mimic-Sha256", artifact.sha256);
      res.send(artifact.body);
    } catch (error) {
      console.warn(`[MimicCache] read failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    }
  });

  router.put("/api/agent/mimic-cache", async (req: Request, res: Response) => {
    try {
      const body = await readBoundedBody(req, MIMIC_ARTIFACT_MAX_BYTES);
      if (!body) {
        if (!res.headersSent) res.status(413).json({ error: "Artifact too large" });
        return;
      }
      const bodySha256 = crypto.createHash("sha256").update(body).digest("hex");
      if (header(req.headers as HeaderSource, "x-mimic-sha256").toLowerCase() !== bodySha256) {
        res.status(400).json({ error: "Checksum mismatch" });
        return;
      }
      const authorized = await authorize(req, res, bodySha256);
      if (!authorized) return;
      const { descriptor } = authorized;
      const invalid = validateMimicArtifact(descriptor, body);
      if (invalid) {
        res.status(422).json({ error: "Artifact rejected", reason: invalid });
        return;
      }
      try {
        await writeMimicArtifact(descriptor, body, authorized.tokenId);
      } catch (error) {
        if (error instanceof MimicArtifactExistsError) {
          res.status(409).json({ error: "Artifact already exists" });
          return;
        }
        if (error instanceof MimicCacheFullError) {
          res.status(507).json({ error: "Cache is full" });
          return;
        }
        throw error;
      }
      log(`[MimicCache] stored pending ${descriptor.kind} v${descriptor.version} ${descriptor.arch} ${descriptor.hack}`
        + (descriptor.kind === "kmod" ? ` kernel=${descriptor.kernelRelease}` : ` libc=${descriptor.libc}`)
        + ` size=${body.length}`);
      res.json({ ok: true, sha256: bodySha256 });
    } catch (error) {
      console.warn(`[MimicCache] write failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    }
  });
}
