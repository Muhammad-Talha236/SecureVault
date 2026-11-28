import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import app from "../src/app.js";
import User from "../src/models/user.model.js";
import Document from "../src/models/document.model.js";
import DocumentPermission from "../src/models/documentPermission.model.js";
import AuditLog from "../src/models/auditLog.model.js";
import { signAccessToken } from "../src/utils/token.utils.js";
import { supabase, SUPABASE_BUCKET } from "../src/config/supabase.js";
import { encryptBuffer, decryptBuffer, computeSha256 } from "../src/utils/encryption.utils.js";

const buildFileForm = (filename, contentBuffer, mimeType = "text/plain") => {
  const formData = new FormData();
  const blob = new Blob([contentBuffer], { type: mimeType });
  formData.append("file", blob, filename);
  return formData;
};

describe("Document Update (EDITOR & Owner) Security Suite", () => {
  let server;
  let baseUrl;
  let ownerUser, ownerToken;
  let editorUser, editorToken;
  let viewerUser, viewerToken;
  let outsiderUser, outsiderToken;

  let testDoc;
  const createdStorageKeys = [];
  const createdUserIds = [];
  const createdDocIds = [];

  const initialContent = Buffer.from("Original confidential v1 payload", "utf-8");

  before(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI);
    }

    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    const unique = Date.now();

    ownerUser = await User.create({
      name: "Update Owner",
      email: `update_owner_${unique}@securevault.test`,
      passwordHash: "$2b$12$eXampleHashForTestingPurposesOnly12345678901234567890",
      role: "USER",
    });
    editorUser = await User.create({
      name: "Update Editor",
      email: `update_editor_${unique}@securevault.test`,
      passwordHash: "$2b$12$eXampleHashForTestingPurposesOnly12345678901234567890",
      role: "USER",
    });
    viewerUser = await User.create({
      name: "Update Viewer",
      email: `update_viewer_${unique}@securevault.test`,
      passwordHash: "$2b$12$eXampleHashForTestingPurposesOnly12345678901234567890",
      role: "USER",
    });
    outsiderUser = await User.create({
      name: "Update Outsider",
      email: `update_outsider_${unique}@securevault.test`,
      passwordHash: "$2b$12$eXampleHashForTestingPurposesOnly12345678901234567890",
      role: "USER",
    });

    createdUserIds.push(ownerUser._id, editorUser._id, viewerUser._id, outsiderUser._id);
    ownerToken = signAccessToken({ id: ownerUser._id.toString(), role: "USER" });
    editorToken = signAccessToken({ id: editorUser._id.toString(), role: "USER" });
    viewerToken = signAccessToken({ id: viewerUser._id.toString(), role: "USER" });
    outsiderToken = signAccessToken({ id: outsiderUser._id.toString(), role: "USER" });

    // Upload initial encrypted document to Supabase
    const enc = encryptBuffer(initialContent);
    const initialKey = `${ownerUser._id}/initial-${unique}.enc`;
    const { error: upErr } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(initialKey, enc.ciphertext, { contentType: "application/octet-stream", upsert: false });
    if (upErr) throw upErr;
    createdStorageKeys.push(initialKey);

    testDoc = await Document.create({
      owner: ownerUser._id,
      originalName: "contract-v1.txt",
      storageKey: initialKey,
      mimeType: "text/plain",
      sizeBytes: initialContent.length,
      encryption: {
        algorithm: enc.algorithm,
        iv: enc.iv,
        authTag: enc.authTag,
        keyVersion: enc.keyVersion,
      },
      integrity: {
        algorithm: "SHA-256",
        hash: enc.integrityHash,
      },
      status: "ACTIVE",
    });
    createdDocIds.push(testDoc._id);

    // Grant UPDATE to editorUser and READ only to viewerUser
    await DocumentPermission.create([
      {
        document: testDoc._id,
        user: editorUser._id,
        grantedBy: ownerUser._id,
        permissions: ["UPDATE"],
        status: "ACTIVE",
        expiresAt: null,
      },
      {
        document: testDoc._id,
        user: viewerUser._id,
        grantedBy: ownerUser._id,
        permissions: ["READ"],
        status: "ACTIVE",
        expiresAt: null,
      },
    ]);
  });

  after(async () => {
    const latestDocs = await Document.find({ _id: { $in: createdDocIds } }).lean();
    for (const d of latestDocs) {
      if (d.storageKey && !createdStorageKeys.includes(d.storageKey)) {
        createdStorageKeys.push(d.storageKey);
      }
    }
    if (createdStorageKeys.length > 0) {
      await supabase.storage.from(SUPABASE_BUCKET).remove(createdStorageKeys).catch(() => {});
    }
    await DocumentPermission.deleteMany({ document: { $in: createdDocIds } });
    await Document.deleteMany({ _id: { $in: createdDocIds } });
    await AuditLog.collection.deleteMany({ actor: { $in: createdUserIds } });
    await User.deleteMany({ _id: { $in: createdUserIds } });

    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it("1. Owner can update their document", async () => {
    const v2Content = Buffer.from("Owner updated confidential v2 payload", "utf-8");
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: buildFileForm("contract-v2.txt", v2Content, "text/plain"),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.document.originalName, "contract-v2.txt");

    const updatedInDb = await Document.findById(testDoc._id);
    assert.equal(updatedInDb.owner.toString(), ownerUser._id.toString());
    createdStorageKeys.push(updatedInDb.storageKey);
  });

  it("2. Authorized EDITOR can update a shared document without taking ownership", async () => {
    const v3Content = Buffer.from("Editor updated confidential v3 payload", "utf-8");
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("contract-v3-editor.txt", v3Content, "text/plain"),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.document.originalName, "contract-v3-editor.txt");

    const updatedInDb = await Document.findById(testDoc._id);
    assert.equal(updatedInDb.owner.toString(), ownerUser._id.toString(), "Owner must remain unchanged");
    createdStorageKeys.push(updatedInDb.storageKey);
  });

  it("3. VIEWER cannot update (403 Forbidden)", async () => {
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${viewerToken}` },
      body: buildFileForm("viewer-attempt.txt", Buffer.from("viewer attack"), "text/plain"),
    });
    assert.equal(res.status, 403);
  });

  it("4. Unrelated user cannot update (403 Forbidden)", async () => {
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${outsiderToken}` },
      body: buildFileForm("outsider-attempt.txt", Buffer.from("outsider attack"), "text/plain"),
    });
    assert.equal(res.status, 403);
  });

  it("5. Revoked EDITOR cannot update (403 Forbidden)", async () => {
    await DocumentPermission.updateOne(
      { document: testDoc._id, user: editorUser._id },
      { $set: { status: "REVOKED" } }
    );

    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("revoked-attempt.txt", Buffer.from("revoked editor"), "text/plain"),
    });
    assert.equal(res.status, 403);

    // Restore ACTIVE for subsequent tests
    await DocumentPermission.updateOne(
      { document: testDoc._id, user: editorUser._id },
      { $set: { status: "ACTIVE", expiresAt: null } }
    );
  });

  it("6. Expired EDITOR cannot update (403 Forbidden)", async () => {
    await DocumentPermission.updateOne(
      { document: testDoc._id, user: editorUser._id },
      { $set: { status: "ACTIVE", expiresAt: new Date(Date.now() - 5000) } }
    );

    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("expired-attempt.txt", Buffer.from("expired editor"), "text/plain"),
    });
    assert.equal(res.status, 403);

    // Restore active non-expired permission
    await DocumentPermission.updateOne(
      { document: testDoc._id, user: editorUser._id },
      { $set: { status: "ACTIVE", expiresAt: null } }
    );
  });

  it("7. Invalid file types are rejected (400 Bad Request)", async () => {
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("malware.exe", Buffer.from("MZ-fake-exe"), "application/x-msdownload"),
    });
    assert.equal(res.status, 400);
  });

  it("8. Oversized files (>25 MB) are rejected (413 Payload Too Large)", async () => {
    const oversized = Buffer.alloc(25 * 1024 * 1024 + 1024, "A");
    const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("huge-file.txt", oversized, "text/plain"),
    });
    assert.equal(res.status, 413);
  });

  it("9 & 10. Updated file decrypts correctly and SHA-256 hash matches plaintext", async () => {
    const expectedPlaintext = Buffer.from("Verified AES-256-GCM + SHA-256 replacement v4", "utf-8");
    const updateRes = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${editorToken}` },
      body: buildFileForm("verified-v4.txt", expectedPlaintext, "text/plain"),
    });
    assert.equal(updateRes.status, 200);

    const docRecord = await Document.findById(testDoc._id);
    createdStorageKeys.push(docRecord.storageKey);

    assert.equal(docRecord.integrity.hash, computeSha256(expectedPlaintext));

    // Verify stored ciphertext in Supabase decrypts back to expectedPlaintext
    const { data: blob, error: dlErr } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .download(docRecord.storageKey);
    assert.equal(dlErr, null);
    const cipherBuf = Buffer.from(await blob.arrayBuffer());
    assert.notEqual(cipherBuf.toString("utf-8"), expectedPlaintext.toString("utf-8"));

    const decrypted = decryptBuffer(cipherBuf, {
      iv: docRecord.encryption.iv,
      authTag: docRecord.encryption.authTag,
      algorithm: docRecord.encryption.algorithm,
      keyVersion: docRecord.encryption.keyVersion,
    });
    assert.deepEqual(decrypted, expectedPlaintext);
  });

  it("11. Failed update preserves the old valid document", async () => {
    const beforeDoc = await Document.findById(testDoc._id).lean();
    const originalFromMethod = supabase.storage.from.bind(supabase.storage);

    // Simulate Supabase storage failure during upload
    supabase.storage.from = (bucket) => {
      const bucketApi = originalFromMethod(bucket);
      return {
        ...bucketApi,
        upload: async () => ({ data: null, error: { message: "Simulated storage outage" } }),
      };
    };

    try {
      const res = await fetch(`${baseUrl}/api/documents/${testDoc._id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${editorToken}` },
        body: buildFileForm("failed-update.txt", Buffer.from("should not persist"), "text/plain"),
      });
      assert.equal(res.status, 502);
    } finally {
      supabase.storage.from = originalFromMethod;
    }

    const afterDoc = await Document.findById(testDoc._id).lean();
    assert.equal(afterDoc.storageKey, beforeDoc.storageKey);
    assert.equal(afterDoc.integrity.hash, beforeDoc.integrity.hash);
    assert.equal(afterDoc.originalName, beforeDoc.originalName);
  });

  it("12. DOCUMENT_UPDATE audit event is recorded", async () => {
    const auditEvent = await AuditLog.findOne({
      actor: editorUser._id,
      action: "DOCUMENT_UPDATE",
      resourceId: testDoc._id.toString(),
      outcome: "SUCCESS",
    }).lean();

    assert.ok(auditEvent, "DOCUMENT_UPDATE audit record must exist");
    assert.equal(auditEvent.resourceType, "DOCUMENT");
  });

  it("13. Enforces READ vs DOWNLOAD vs UPDATE isolation & preview integrity", async () => {
    // viewerUser has READ only -> preview succeeds, download and update return 403
    const previewRes = await fetch(`${baseUrl}/api/documents/${testDoc._id}/preview`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("x-content-type-options"), "nosniff");
    const previewText = await previewRes.text();
    assert.equal(previewText, "Verified AES-256-GCM + SHA-256 replacement v4");

    const dlDeniedRes = await fetch(`${baseUrl}/api/documents/${testDoc._id}/download`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(dlDeniedRes.status, 403);

    // editorUser has UPDATE only -> download and preview return 403
    const editorDlDenied = await fetch(`${baseUrl}/api/documents/${testDoc._id}/download`, {
      headers: { Authorization: `Bearer ${editorToken}` },
    });
    assert.equal(editorDlDenied.status, 403);

    const editorPreviewDenied = await fetch(`${baseUrl}/api/documents/${testDoc._id}/preview`, {
      headers: { Authorization: `Bearer ${editorToken}` },
    });
    assert.equal(editorPreviewDenied.status, 403);

    // Grant DOWNLOAD only to outsiderUser -> download succeeds, preview returns 403
    await DocumentPermission.create({
      document: testDoc._id,
      user: outsiderUser._id,
      grantedBy: ownerUser._id,
      permissions: ["DOWNLOAD"],
      status: "ACTIVE",
      expiresAt: null,
    });
    const dlOk = await fetch(`${baseUrl}/api/documents/${testDoc._id}/download`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.equal(dlOk.status, 200);

    const previewDenied = await fetch(`${baseUrl}/api/documents/${testDoc._id}/preview`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.equal(previewDenied.status, 403);

    // Unsupported preview format (.doc legacy binary) returns 415 without leaking file
    const docLegacy = await Document.create({
      owner: ownerUser._id,
      originalName: "legacy.doc",
      storageKey: `${ownerUser._id}/fake-${Date.now()}.enc`,
      mimeType: "application/msword",
      sizeBytes: 128,
      encryption: { algorithm: "AES-256-GCM", iv: "00".repeat(12), authTag: "00".repeat(16), keyVersion: "v1" },
      integrity: { algorithm: "SHA-256", hash: "00".repeat(32) },
      status: "ACTIVE",
    });
    createdDocIds.push(docLegacy._id);

    const unsupportedRes = await fetch(`${baseUrl}/api/documents/${docLegacy._id}/preview`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(unsupportedRes.status, 415);
    const unsupportedJson = await unsupportedRes.json();
    assert.equal(unsupportedJson.unsupportedPreview, true);

    // Verify DOCUMENT_VIEW audit event was recorded
    const viewAudit = await AuditLog.findOne({
      actor: viewerUser._id,
      action: "DOCUMENT_VIEW",
      resourceId: testDoc._id.toString(),
      outcome: "SUCCESS",
    }).lean();
    assert.ok(viewAudit, "DOCUMENT_VIEW audit record must exist");
  });
});
