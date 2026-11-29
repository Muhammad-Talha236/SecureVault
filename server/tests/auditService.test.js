import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  logAuditEvent,
  sanitizeAuditMetadata,
  computeAuditEntryHash,
  verifyAuditChain,
} from "../src/services/audit.service.js";

describe("Audit metadata protection", () => {
  it("rejects invalid actions before attempting a database write", async () => {
    await assert.rejects(() => logAuditEvent({ action: "PASSWORD_EXFILTRATION" }), /Invalid audit action/);
  });

  it("strips credential-like keys recursively and leaves safe context", () => {
    const safe = sanitizeAuditMetadata({
      reason: "Invalid credentials",
      user: { email: "person@example.test", accessToken: "jwt-value", password: "guess" },
      apiKey: "secret-key",
      ciphertext: Buffer.from("private bytes"),
      diagnostic: "Bearer abc123 password=plaintext eyJabcdefghijk.abcdefghijk.abcdefghijk",
      count: 2,
    });
    assert.deepEqual(safe, {
      reason: "Invalid credentials",
      user: { email: "person@example.test" },
      diagnostic: "Bearer [REDACTED] password=[REDACTED] [REDACTED_JWT]",
      count: 2,
    });
  });

  it("bounds metadata recursion and array size", () => {
    const values = Array.from({ length: 150 }, (_, index) => index);
    const safe = sanitizeAuditMetadata({ values });
    assert.equal(safe.values.length, 100);
    assert.equal(safe.values[0], 0);
  });
});

describe("Audit cryptographic hash chaining", () => {
  const buildEntry = ({ id, prevHash, action, outcome, createdAt, metadata = null }) => {
    const base = {
      _id: id,
      prevHash,
      actor: "650000000000000000000001",
      action,
      resourceType: "USER",
      resourceId: "650000000000000000000001",
      outcome,
      ipAddress: "127.0.0.1",
      userAgent: "test-agent",
      metadata,
      createdAt,
    };
    return { ...base, entryHash: computeAuditEntryHash(base) };
  };

  it("verifies an intact SHA-256 hash chain", async () => {
    const e1 = buildEntry({
      id: "1",
      prevHash: "GENESIS",
      action: "LOGIN_FAILURE",
      outcome: "FAILURE",
      createdAt: new Date("2026-11-29T08:00:00.000Z"),
      metadata: { reason: "Invalid credentials" },
    });
    const e2 = buildEntry({
      id: "2",
      prevHash: e1.entryHash,
      action: "LOGIN_SUCCESS",
      outcome: "SUCCESS",
      createdAt: new Date("2026-11-29T08:01:00.000Z"),
    });

    const result = await verifyAuditChain([e1, e2]);
    assert.equal(result.verified, true);
    assert.equal(result.totalChecked, 2);
    assert.equal(result.tamperedCount, 0);
  });

  it("detects direct database field modification (ENTRY_HASH_MISMATCH)", async () => {
    const e1 = buildEntry({
      id: "1",
      prevHash: "GENESIS",
      action: "LOGIN_FAILURE",
      outcome: "FAILURE",
      createdAt: new Date("2026-11-29T08:00:00.000Z"),
    });
    const e2 = buildEntry({
      id: "2",
      prevHash: e1.entryHash,
      action: "ACCESS_DENIED",
      outcome: "DENIED",
      createdAt: new Date("2026-11-29T08:01:00.000Z"),
    });

    // Simulate DBA altering outcome directly in MongoDB
    e1.outcome = "SUCCESS";

    const result = await verifyAuditChain([e1, e2]);
    assert.equal(result.verified, false);
    assert.equal(result.tamperedCount, 1);
    assert.equal(result.tamperedEntries[0].id, "1");
    assert.equal(result.tamperedEntries[0].reason, "ENTRY_HASH_MISMATCH");
  });

  it("detects direct database record deletion (BROKEN_PREV_HASH_LINK)", async () => {
    const e1 = buildEntry({
      id: "1",
      prevHash: "GENESIS",
      action: "LOGIN_FAILURE",
      outcome: "FAILURE",
      createdAt: new Date("2026-11-29T08:00:00.000Z"),
    });
    const e2 = buildEntry({
      id: "2",
      prevHash: e1.entryHash,
      action: "DOCUMENT_UPLOAD",
      outcome: "SUCCESS",
      createdAt: new Date("2026-11-29T08:01:00.000Z"),
    });
    const e3 = buildEntry({
      id: "3",
      prevHash: e2.entryHash,
      action: "DOCUMENT_DELETE",
      outcome: "SUCCESS",
      createdAt: new Date("2026-11-29T08:02:00.000Z"),
    });

    // Simulate DBA deleting e2 directly from MongoDB
    const result = await verifyAuditChain([e1, e3]);
    assert.equal(result.verified, false);
    assert.equal(result.tamperedCount, 1);
    assert.equal(result.tamperedEntries[0].id, "3");
    assert.equal(result.tamperedEntries[0].reason, "BROKEN_PREV_HASH_LINK");
  });
});
