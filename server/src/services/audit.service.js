import crypto from "node:crypto";
import AuditLog, { AUDIT_ACTIONS } from "../models/auditLog.model.js";

const SECRET_KEY = /(password|token|key|secret|auth|hash|jwt|credential|cookie)/i;
const MAX_DEPTH = 5;
const sanitizeText = (value) => value.slice(0, 2000)
  .replace(/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g, "[REDACTED_JWT]")
  .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
  .replace(/(password|token|secret|authorization|apiKey|access_token|refresh_token)\s*[:=]\s*["']?([^"',\s&]+)["']?/gi, "$1=[REDACTED]")
  .replace(/(mongodb(?:\+srv)?:\/\/)[^\s@]+@/gi, "$1[REDACTED]@");

/** Keep audit metadata small, serializable, and free of credential-like fields. */
export const sanitizeAuditMetadata = (value, depth = 0) => {
  if (value == null) return null;
  if (typeof value === "string") return sanitizeText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object" || depth > MAX_DEPTH) return null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value._bsontype === "ObjectId") return value.toString();
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeAuditMetadata(item, depth + 1));
  }

  const safe = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || typeof item === "function") continue;
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) continue;
    if (item && typeof item === "object") {
      safe[key] = sanitizeAuditMetadata(item, depth + 1);
    } else if (typeof item === "string") {
      safe[key] = sanitizeText(item);
    } else if (typeof item === "number" || typeof item === "boolean" || item == null) {
      safe[key] = item;
    }
  }
  return safe;
};

/**
 * Recursively canonicalizes values (sorted keys, ISO dates, string ObjectIds)
 * so SHA-256 hash verification is deterministic across MongoDB round-trips.
 */
const canonicalizeValue = (value) => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (value._bsontype === "ObjectId") return value.toString();
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
};

/**
 * Computes deterministic SHA-256 hash for an audit log entry chained to prevHash.
 */
export const computeAuditEntryHash = ({
  prevHash = "GENESIS",
  actor = null,
  action,
  resourceType,
  resourceId = null,
  outcome,
  ipAddress = null,
  userAgent = null,
  metadata = null,
  createdAt,
}) => {
  const payload = JSON.stringify(
    canonicalizeValue({
      prevHash: prevHash || "GENESIS",
      actor: actor ? String(actor) : null,
      action,
      resourceType,
      resourceId: resourceId == null ? null : String(resourceId),
      outcome,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      metadata: metadata ?? null,
      createdAt: new Date(createdAt).toISOString(),
    })
  );
  return crypto.createHash("sha256").update(payload).digest("hex");
};

// Serialize chain writes in-process so concurrent events form a strict sequential chain
let chainWriteQueue = Promise.resolve();

/**
 * Central audit writer with cryptographic hash chaining (prevHash -> entryHash).
 * Failures are deliberately swallowed so an audit storage outage does not turn
 * a successful business operation into a failed request.
 */
export const logAuditEvent = async ({
  actor = null,
  action,
  resourceType = "SYSTEM",
  resourceId = null,
  outcome = "SUCCESS",
  ipAddress = null,
  userAgent = null,
  metadata = null,
} = {}) => {
  if (!AUDIT_ACTIONS.includes(action)) throw new TypeError("Invalid audit action");
  if (!["USER", "DOCUMENT", "SYSTEM"].includes(resourceType)) throw new TypeError("Invalid audit resource type");
  if (!["SUCCESS", "FAILURE", "DENIED"].includes(outcome)) throw new TypeError("Invalid audit outcome");

  const runWrite = async () => {
    try {
      const normalizedResourceId = resourceId == null ? null : String(resourceId).slice(0, 500);
      const normalizedIp = typeof ipAddress === "string" ? ipAddress.slice(0, 128) : null;
      const normalizedUa = typeof userAgent === "string" ? userAgent.slice(0, 1000) : null;
      const sanitizedMetadata = sanitizeAuditMetadata(metadata);
      const createdAt = new Date();

      const lastChained = await AuditLog.findOne({ entryHash: { $ne: null } })
        .sort({ createdAt: -1, _id: -1 })
        .select("entryHash")
        .lean();

      const prevHash = lastChained?.entryHash || "GENESIS";
      const entryHash = computeAuditEntryHash({
        prevHash,
        actor: actor || null,
        action,
        resourceType,
        resourceId: normalizedResourceId,
        outcome,
        ipAddress: normalizedIp,
        userAgent: normalizedUa,
        metadata: sanitizedMetadata,
        createdAt,
      });

      return await AuditLog.create({
        actor: actor || null,
        action,
        resourceType,
        resourceId: normalizedResourceId,
        outcome,
        ipAddress: normalizedIp,
        userAgent: normalizedUa,
        metadata: sanitizedMetadata,
        prevHash,
        entryHash,
        createdAt,
        updatedAt: createdAt,
      });
    } catch (error) {
      console.error(`[AUDIT_LOG_ERROR] Failed to record audit event: ${sanitizeText(error.message || "unknown error")}`);
      return null;
    }
  };

  const resultPromise = chainWriteQueue.then(runWrite, runWrite);
  chainWriteQueue = resultPromise.catch(() => {});
  return resultPromise;
};

/**
 * Verifies the cryptographic SHA-256 hash chain across all chained audit records.
 * Detects direct database modifications, deletions, or reordering.
 */
export const verifyAuditChain = async (recordsOverride = null) => {
  const [legacyUnchainedCount, chainedRecords] = recordsOverride
    ? [0, recordsOverride]
    : await Promise.all([
        AuditLog.countDocuments({ entryHash: null }),
        AuditLog.find({ entryHash: { $ne: null } })
          .sort({ createdAt: 1, _id: 1 })
          .lean(),
      ]);

  const tamperedEntries = [];
  let expectedPrevHash = "GENESIS";

  for (const record of chainedRecords) {
    const linkBroken = record.prevHash !== expectedPrevHash;
    const recomputedHash = computeAuditEntryHash({
      prevHash: record.prevHash,
      actor: record.actor,
      action: record.action,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      outcome: record.outcome,
      ipAddress: record.ipAddress,
      userAgent: record.userAgent,
      metadata: record.metadata,
      createdAt: record.createdAt,
    });
    const hashMismatch = recomputedHash !== record.entryHash;

    if (linkBroken || hashMismatch) {
      tamperedEntries.push({
        id: String(record._id),
        action: record.action,
        createdAt: record.createdAt,
        reason: hashMismatch ? "ENTRY_HASH_MISMATCH" : "BROKEN_PREV_HASH_LINK",
      });
    }

    expectedPrevHash = record.entryHash;
  }

  return {
    verified: tamperedEntries.length === 0,
    totalChecked: chainedRecords.length,
    legacyUnchainedCount,
    tamperedCount: tamperedEntries.length,
    tamperedEntries: tamperedEntries.slice(0, 20),
  };
};

export const getRequestAuditContext = (req) => ({
  ipAddress: req.ip,
  userAgent: req.get?.("user-agent") || req.headers?.["user-agent"] || null,
});
