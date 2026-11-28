import path from "node:path";
import crypto from "node:crypto";
import mongoose from "mongoose";
import Document from "../models/document.model.js";
import DocumentPermission from "../models/documentPermission.model.js";
import AuditLog from "../models/auditLog.model.js";
import User from "../models/user.model.js";
import { encryptBuffer, decryptBuffer, computeSha256 } from "../utils/encryption.utils.js";
import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { logAuditEvent } from "../utils/audit.utils.js";
import { sanitizeAuditMetadata } from "../services/audit.service.js";
import { AppError } from "../middleware/error.middleware.js";
import { verifyUserAccess } from "../services/sharing.service.js";

/**
 * Format bytes into human-readable strings (e.g. 2.4 MB)
 */
export const formatBytes = (bytes) => {
  if (!bytes || bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
};

/**
 * Uploads, encrypts with AES-256-GCM, stores ciphertext in Supabase,
 * and persists document metadata in MongoDB.
 *
 * POST /api/documents
 */
export const uploadDocument = async (req, res, next) => {
  const file = req.file;

  if (!file) {
    throw new AppError("No file uploaded. Please select a document.", 400);
  }

  const userId = req.user._id;
  let uploadedStorageKey = null;

  try {
    // 1. Calculate SHA-256 integrity hash of original plaintext before encryption
    const integrityHash = computeSha256(file.buffer);

    // 2. Encrypt original file Buffer using AES-256-GCM
    const encryptionResult = encryptBuffer(file.buffer);

    // 3. Generate server-side unpredictable, collision-resistant storage key
    const uniqueFileId = crypto.randomUUID();
    const storageKey = `${userId}/${uniqueFileId}.enc`;
    uploadedStorageKey = storageKey;

    // 4. Upload ONLY the ciphertext buffer to private Supabase bucket
    const { error: uploadError } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(storageKey, encryptionResult.ciphertext, {
        contentType: "application/octet-stream",
        upsert: false,
      });

    if (uploadError) {
      throw new AppError(
        `Failed to store encrypted document: ${uploadError.message}`,
        502
      );
    }

    // 5. Persist document metadata in MongoDB (owner strictly from req.user._id)
    let savedDocument;
    try {
      savedDocument = await Document.create({
        owner: userId,
        originalName: file.originalname.trim(),
        storageKey,
        mimeType: file.mimetype.toLowerCase(),
        sizeBytes: file.size,
        encryption: {
          algorithm: encryptionResult.algorithm,
          iv: encryptionResult.iv,
          authTag: encryptionResult.authTag,
          keyVersion: encryptionResult.keyVersion,
        },
        integrity: {
          algorithm: "SHA-256",
          hash: integrityHash,
        },
        status: "ACTIVE",
      });
    } catch (mongoError) {
      // 6. Rollback / cleanup ciphertext from Supabase if MongoDB persistence fails
      console.error(
        `[UPLOAD_ROLLBACK] MongoDB persistence failed for storageKey: ${storageKey}. Attempting cleanup...`
      );
      try {
        const { error: cleanupError } = await supabase.storage
          .from(SUPABASE_BUCKET)
          .remove([storageKey]);
        if (cleanupError) {
          console.error(
            `[CLEANUP_FAILURE] Could not remove orphaned file "${storageKey}": ${cleanupError.message}`
          );
        }
      } catch (cleanupEx) {
        console.error(
          `[CLEANUP_FAILURE] Exception removing orphaned file "${storageKey}": ${cleanupEx.message}`
        );
      }
      throw mongoError;
    }

    // 7. Record successful audit log
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_UPLOAD",
      resourceType: "DOCUMENT",
      resourceId: savedDocument._id,
      outcome: "SUCCESS",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        originalName: savedDocument.originalName,
        sizeBytes: savedDocument.sizeBytes,
        mimeType: savedDocument.mimeType,
        keyVersion: encryptionResult.keyVersion,
      },
    });

    // 8. Return safe response without leaking encryption keys or ciphertext
    return res.status(201).json({
      success: true,
      message: "Document uploaded, encrypted, and saved successfully.",
      document: {
        id: savedDocument._id,
        originalName: savedDocument.originalName,
        mimeType: savedDocument.mimeType,
        sizeBytes: savedDocument.sizeBytes,
        formattedSize: formatBytes(savedDocument.sizeBytes),
        createdAt: savedDocument.createdAt,
      },
    });
  } catch (err) {
    // Record audit failure
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_UPLOAD",
      resourceType: "DOCUMENT",
      resourceId: null,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        originalName: file?.originalname,
        sizeBytes: file?.size,
        errorMessage: err.message,
      },
    });

    next(err);
  }
};

/**
 * Retrieves dashboard telemetry, recent files, and recent audit activity
 * for the authenticated user (or platform-wide for Admin).
 *
 * GET /api/documents/dashboard
 */
export const getDashboardData = async (req, res) => {
  const isAdmin = req.user.role === "ADMIN";
  const userId = req.user._id;

  // Filter documents by ownership for standard users
  const docFilter = isAdmin ? { status: "ACTIVE" } : { owner: userId, status: "ACTIVE" };

  // 1. Fetch total document count
  const totalDocuments = await Document.countDocuments(docFilter);

  // 2. Fetch aggregate storage used
  const storageAgg = await Document.aggregate([
    { $match: docFilter },
    { $group: { _id: null, totalBytes: { $sum: "$sizeBytes" } } },
  ]);
  const totalSizeBytes = storageAgg[0]?.totalBytes || 0;

  // 3. Fetch 5 most recent documents (metadata only, no encryption keys)
  const recentDocs = await Document.find(docFilter)
    .sort({ createdAt: -1 })
    .limit(5)
    .select("_id originalName mimeType sizeBytes createdAt updatedAt")
    .lean();

  const formattedRecentFiles = recentDocs.map((doc) => ({
    id: doc._id,
    name: doc.originalName,
    size: formatBytes(doc.sizeBytes),
    rawBytes: doc.sizeBytes,
    type: doc.mimeType,
    createdAt: doc.createdAt,
  }));

  // 4. Role-specific telemetry
  if (isAdmin) {
    // Admin metrics: Registered users, platform documents, storage, security events
    const [totalUsers, securityEventsCount, recentUsers, rawAuditLogs, rawSecurityEvents] = await Promise.all([
      User.countDocuments({}),
      AuditLog.countDocuments({
        $or: [
          { outcome: { $in: ["DENIED", "FAILURE"] } },
          { action: { $in: ["ACCESS_DENIED", "LOGIN_FAILURE"] } },
        ],
      }),
      User.find({})
        .sort({ createdAt: -1 })
        .limit(5)
        .select("_id name email role createdAt")
        .lean(),
      AuditLog.find({})
        .populate("actor", "name email role")
        .sort({ createdAt: -1 })
        .limit(8)
        .lean(),
      AuditLog.find({
        $or: [
          { outcome: { $in: ["DENIED", "FAILURE"] } },
          { action: { $in: ["ACCESS_DENIED", "LOGIN_FAILURE"] } },
        ],
      })
        .populate("actor", "name email role")
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
    ]);

    const formattedActivities = rawAuditLogs.map((log) => {
      let title = log.action;
      if (log.action === "DOCUMENT_UPLOAD") {
        title = `Uploaded ${log.metadata?.originalName || "document"}`;
      } else if (log.action === "LOGIN_SUCCESS") {
        title = "Signed in securely";
      } else if (log.action === "LOGIN_FAILURE") {
        title = "Failed sign-in attempt";
      } else if (log.action === "DOCUMENT_DOWNLOAD") {
        title = `Downloaded ${log.metadata?.originalName || "document"}`;
      } else if (log.action === "DOCUMENT_UPDATE") {
        title = `Updated ${log.metadata?.originalName || "document"}`;
      } else if (log.action === "DOCUMENT_DELETE") {
        title = `Deleted ${log.metadata?.originalName || "document"}`;
      } else if (log.action === "ACCESS_DENIED") {
        title = "Unauthorized access attempt blocked";
      }

      return {
        id: log._id,
        title,
        action: log.action,
        actorName: log.actor?.name || "System / Unauthenticated",
        actorEmail: log.actor?.email || null,
        actorRole: log.actor?.role || null,
        resourceType: log.resourceType,
        outcome: log.outcome,
        time: log.createdAt,
      };
    });

    const formattedSecurityEvents = rawSecurityEvents.map((log) => ({
      id: log._id,
      action: log.action,
      resourceType: log.resourceType,
      outcome: log.outcome,
      actorName: log.actor?.name || "Unauthenticated Client",
      ipAddress: log.ipAddress || "Unknown IP",
      time: log.createdAt,
    }));

    return res.status(200).json({
      success: true,
      stats: {
        totalDocuments,
        totalSizeBytes,
        formattedStorage: formatBytes(totalSizeBytes),
        totalUsers,
        securityEvents: securityEventsCount,
      },
      recentFiles: formattedRecentFiles,
      activities: formattedActivities,
      recentUsers: recentUsers.map((u) => ({
        id: u._id,
        name: u.name,
        email: u.email,
        role: u.role,
        createdAt: u.createdAt,
      })),
      securityEvents: formattedSecurityEvents,
    });
  }

  // Standard User metrics: User documents, shared files count, user storage
  const now = new Date();
  const [activeGrants, rawUserLogs] = await Promise.all([
    DocumentPermission.find({
      user: userId,
      status: "ACTIVE",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .populate({ path: "document", select: "status" })
      .lean(),
    AuditLog.find({ actor: userId })
      .sort({ createdAt: -1 })
      .limit(6)
      .lean(),
  ]);
  const sharedFilesCount = activeGrants.filter((g) => g.document && g.document.status === "ACTIVE").length;

  const formattedActivities = rawUserLogs.map((log) => {
    let title = log.action;
    if (log.action === "DOCUMENT_UPLOAD") {
      title = `Uploaded ${log.metadata?.originalName || "document"}`;
    } else if (log.action === "LOGIN_SUCCESS") {
      title = "Signed in securely";
    } else if (log.action === "DOCUMENT_DOWNLOAD") {
      title = `Downloaded ${log.metadata?.originalName || "document"}`;
    } else if (log.action === "DOCUMENT_UPDATE") {
      title = `Updated ${log.metadata?.originalName || "document"}`;
    } else if (log.action === "DOCUMENT_DELETE") {
      title = `Deleted ${log.metadata?.originalName || "document"}`;
    }

    return {
      id: log._id,
      title,
      action: log.action,
      outcome: log.outcome,
      time: log.createdAt,
    };
  });

  return res.status(200).json({
    success: true,
    stats: {
      totalDocuments,
      sharedFiles: sharedFilesCount,
      totalSizeBytes,
      formattedStorage: formatBytes(totalSizeBytes),
    },
    recentFiles: formattedRecentFiles,
    activities: formattedActivities,
  });
};

/**
 * Retrieves paginated audit activity strictly scoped to the authenticated user.
 *
 * GET /api/documents/activity
 */
export const getMyActivity = async (req, res) => {
  const userId = req.user._id;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const filter = { actor: userId };
  if (req.query.action && typeof req.query.action === "string" && req.query.action.trim()) {
    filter.action = req.query.action.trim();
  }

  const [totalRecords, logs] = await Promise.all([
    AuditLog.countDocuments(filter),
    AuditLog.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  return res.status(200).json({
    success: true,
    pagination: {
      totalRecords,
      currentPage: page,
      totalPages: Math.ceil(totalRecords / limit) || 1,
      limit,
    },
    activities: logs.map((entry) => ({
      id: String(entry._id),
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      outcome: entry.outcome,
      ipAddress: entry.ipAddress,
      metadata: sanitizeAuditMetadata(entry.metadata),
      createdAt: entry.createdAt,
    })),
  });
};

/**
 * Sanitizes a filename to prevent path traversal and control character attacks.
 *
 * @param {string} originalName - Filename from the document record.
 * @returns {string} Safe, basename filename.
 */
const sanitizeDownloadFilename = (originalName) => {
  if (!originalName || typeof originalName !== "string") {
    return "securevault-document.bin";
  }
  // Strip null bytes and ASCII control characters
  const sanitized = originalName.replace(/[\x00-\x1f\x80-\x9f]/g, "").trim();
  // Extract base name to block directory traversal sequences (../, ..\)
  const basename = path.basename(sanitized).replace(/[/\\]/g, "_");
  return basename || "securevault-document.bin";
};

/**
 * Checks whether an authenticated user is authorized to access/download a document.
 * Follows zero-trust access control:
 * - Document Owner always has full access.
 * - Active DocumentPermission holders (VIEWER/EDITOR) have access (compatible with sharing module).
 * - There is strictly NO automatic ADMIN bypass for confidential documents.
 *
 * @param {Object} document - The MongoDB document record.
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user's ObjectId.
 * @returns {Promise<{ authorized: boolean, reason?: string, role?: string }>}
 */
export const checkDocumentAccess = async (document, userId, requiredPermission = "DOWNLOAD") => {
  const result = await verifyUserAccess(document?._id, userId, requiredPermission);
  if (!result.authorized) {
    const reason =
      result.reason === "PERMISSION_EXPIRED"
        ? "Access grant has expired"
        : result.reason === "PERMISSION_REVOKED"
          ? "Access denied: permission revoked"
          : `Access denied. ${requiredPermission} permission is required for this document.`;
    return { authorized: false, reason };
  }
  return { authorized: true, role: result.permission, permissions: result.permissions };
};

/**
 * Retrieves document records for the authenticated user with search, filtering, and pagination.
 *
 * GET /api/documents
 */
export const getDocuments = async (req, res) => {
  const isAdmin = req.user.role === "ADMIN";
  const userId = req.user._id;

  // By default, strictly scope to documents owned by the authenticated user.
  // Only if an administrator explicitly requests platform-wide records with scope=all do we omit the owner filter.
  const filter = { status: "ACTIVE" };
  if (!(isAdmin && req.query.scope === "all")) {
    filter.owner = userId;
  }

  // 1. Search by document originalName (case-insensitive)
  if (req.query.search && typeof req.query.search === "string" && req.query.search.trim()) {
    const escapedSearch = req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.originalName = { $regex: escapedSearch, $options: "i" };
  }

  // 2. Filter by file type category or specific mimeType
  if (req.query.type && typeof req.query.type === "string" && req.query.type.trim() && req.query.type !== "all") {
    const type = req.query.type.toLowerCase().trim();
    if (type === "pdf") {
      filter.mimeType = "application/pdf";
    } else if (type === "image") {
      filter.mimeType = { $regex: "^image/", $options: "i" };
    } else if (type === "document" || type === "doc") {
      filter.mimeType = {
        $in: [
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ],
      };
    } else if (type === "spreadsheet" || type === "excel") {
      filter.mimeType = {
        $in: [
          "application/vnd.ms-excel",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "text/csv",
        ],
      };
    } else if (type === "presentation" || type === "powerpoint") {
      filter.mimeType = {
        $in: [
          "application/vnd.ms-powerpoint",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ],
      };
    } else if (type === "archive" || type === "zip") {
      filter.mimeType = { $in: ["application/zip", "application/x-zip-compressed"] };
    } else if (type === "text") {
      filter.mimeType = "text/plain";
    } else {
      filter.mimeType = type;
    }
  }

  // 3. Pagination support
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const total = await Document.countDocuments(filter);
  const documents = await Document.find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    // Return only necessary, safe metadata. Exclude encryption keys, IVs, authTags, storage credentials.
    .select("_id originalName mimeType sizeBytes status createdAt updatedAt")
    .lean();

  return res.status(200).json({
    success: true,
    count: documents.length,
    documents: documents.map((d) => ({
      id: d._id,
      originalName: d.originalName,
      mimeType: d.mimeType,
      sizeBytes: d.sizeBytes,
      formattedSize: formatBytes(d.sizeBytes),
      status: d.status,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    })),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    },
  });
};

const PREVIEW_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/plain",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/x-zip-compressed",
]);

/**
 * Securely streams decrypted document content for in-app preview.
 * - Requires owner or active READ permission.
 * - Verifies AES-256-GCM auth tag and SHA-256 integrity hash.
 * - Only allows supported preview formats (PDF, PNG, JPG, TXT); returns 415 for others.
 * - Sets inline Content-Disposition and X-Content-Type-Options: nosniff.
 *
 * GET /api/documents/:id/preview
 */
export const previewDocument = async (req, res) => {
  const { id } = req.params;
  const userId = req.user._id;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid document identifier format.", 400);
  }

  const document = await Document.findById(id);
  if (!document || document.status === "DELETED") {
    throw new AppError("Document not found or has been deleted.", 404);
  }

  // Enforce READ permission strictly on the backend
  const accessResult = await checkDocumentAccess(document, userId, "READ");
  if (!accessResult.authorized) {
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_VIEW",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "DENIED",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        documentId: document._id,
        reason: accessResult.reason || "Unauthorized preview attempt",
      },
    });
    if (accessResult.reason === "Access grant has expired") {
      await logAuditEvent({
        actor: userId,
        action: "ACCESS_DENIED",
        resourceType: "DOCUMENT",
        resourceId: document._id,
        outcome: "DENIED",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        metadata: {
          documentId: document._id,
          reason: "Access grant has expired",
          accessCheck: "PERMISSION_EXPIRATION",
        },
      });
    }
    throw new AppError(
      accessResult.reason || "Access denied. READ permission is required to preview this document.",
      403
    );
  }

  // Reject unsupported preview formats cleanly without downloading or leaking
  const mime = (document.mimeType || "").toLowerCase();
  if (!PREVIEW_MIME_TYPES.has(mime)) {
    return res.status(415).json({
      success: false,
      unsupportedPreview: true,
      mimeType: document.mimeType,
      originalName: document.originalName,
      message: `In-app preview is not available for "${document.mimeType}" files. Supported preview formats: PDF, PNG, JPG, TXT, CSV, DOCX, XLSX, PPTX, and ZIP.`,
    });
  }

  // Retrieve encrypted ciphertext from private Supabase bucket
  const { data: storageBlob, error: downloadError } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .download(document.storageKey);

  if (downloadError || !storageBlob) {
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_VIEW",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: { reason: `Storage object retrieval failed: ${downloadError?.message || "Object not found"}` },
    });
    throw new AppError("Encrypted document file could not be retrieved from storage.", 502);
  }

  const ciphertextBuffer = Buffer.from(await storageBlob.arrayBuffer());

  // Decrypt with AES-256-GCM
  let decryptedBuffer;
  try {
    decryptedBuffer = decryptBuffer(ciphertextBuffer, {
      iv: document.encryption.iv,
      authTag: document.encryption.authTag,
      algorithm: document.encryption.algorithm,
      keyVersion: document.encryption.keyVersion,
    });
  } catch (_decErr) {
    await logAuditEvent({
      actor: userId,
      action: "INTEGRITY_CHECK",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: { check: "AES-256-GCM authentication tag (preview)" },
    });
    throw new AppError("Document decryption failed: Authentication tag verification failed.", 500);
  }

  // Verify SHA-256 integrity
  const computedHash = computeSha256(decryptedBuffer);
  if (computedHash !== document.integrity.hash) {
    await logAuditEvent({
      actor: userId,
      action: "INTEGRITY_CHECK",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: { check: "SHA-256 document integrity (preview)" },
    });
    throw new AppError("Cryptographic integrity verification failed.", 500);
  }

  await logAuditEvent({
    actor: userId,
    action: "INTEGRITY_CHECK",
    resourceType: "DOCUMENT",
    resourceId: document._id,
    outcome: "SUCCESS",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: { checks: ["AES-256-GCM authentication tag", "SHA-256 document integrity"], mode: "preview" },
  });

  await logAuditEvent({
    actor: userId,
    action: "DOCUMENT_VIEW",
    resourceType: "DOCUMENT",
    resourceId: document._id,
    outcome: "SUCCESS",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: {
      originalName: document.originalName,
      mimeType: document.mimeType,
      accessRole: accessResult.role || "OWNER",
    },
  });

  const safeFilename = sanitizeDownloadFilename(document.originalName);
  const encodedFilename = encodeURIComponent(safeFilename);

  res.setHeader("Content-Type", mime === "text/plain" ? "text/plain; charset=utf-8" : mime);
  res.setHeader(
    "Content-Disposition",
    `inline; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`
  );
  res.setHeader("Content-Length", decryptedBuffer.length);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  return res.status(200).send(decryptedBuffer);
};

/**
 * Securely downloads and decrypts an encrypted document attachment.
 * - Authenticates every download request.
 * - Enforces zero-trust ownership / permission check (no automatic admin bypass).
 * - Downloads ciphertext from private Supabase Storage.
 * - Verifies AES-256-GCM authentication tag before releasing plaintext.
 * - Recalculates SHA-256 integrity hash against stored seal.
 * - Sets nosniff security headers and safe attachment disposition.
 *
 * GET /api/documents/:id/download
 */
export const downloadDocument = async (req, res) => {
  const { id } = req.params;
  const userId = req.user._id;

  // 1. Validate ObjectId
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid document identifier format.", 400);
  }

  // 2. Fetch document record from MongoDB
  const document = await Document.findById(id);
  if (!document || document.status === "DELETED") {
    throw new AppError("Document not found or has been deleted.", 404);
  }

  // 3. Authorization check (Owner or active DOWNLOAD DocumentPermission)
  const accessResult = await checkDocumentAccess(document, userId, "DOWNLOAD");
  if (!accessResult.authorized) {
    // Record audit event for unauthorized download attempt
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DOWNLOAD",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "DENIED",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        documentId: document._id,
        reason: accessResult.reason || "Unauthorized download attempt",
      },
    });
    if (accessResult.reason === "Access grant has expired") {
      await logAuditEvent({
        actor: userId,
        action: "ACCESS_DENIED",
        resourceType: "DOCUMENT",
        resourceId: document._id,
        outcome: "DENIED",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        metadata: {
          documentId: document._id,
          reason: "Access grant has expired",
          accessCheck: "PERMISSION_EXPIRATION",
        },
      });
    }

    throw new AppError(
      accessResult.reason || "Access denied. You do not have permission to download this document.",
      403
    );
  }

  // 4. Retrieve ciphertext from private Supabase Storage bucket
  const { data: storageBlob, error: downloadError } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .download(document.storageKey);

  if (downloadError || !storageBlob) {
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DOWNLOAD",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        reason: `Storage object retrieval failed: ${downloadError?.message || "Object not found"}`,
      },
    });

    throw new AppError("Encrypted document file could not be retrieved from storage.", 502);
  }

  const ciphertextBuffer = Buffer.from(await storageBlob.arrayBuffer());

  // 5. Decrypt ciphertext using existing AES-256-GCM utility
  let decryptedBuffer;
  try {
    decryptedBuffer = decryptBuffer(ciphertextBuffer, {
      iv: document.encryption.iv,
      authTag: document.encryption.authTag,
      algorithm: document.encryption.algorithm,
      keyVersion: document.encryption.keyVersion,
    });
  } catch (_decErr) {
    // GCM authentication tag mismatch or corrupted ciphertext
    await logAuditEvent({
      actor: userId,
      action: "INTEGRITY_CHECK",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: { check: "AES-256-GCM authentication tag" },
    });
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DOWNLOAD",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        reason: "GCM Authentication Tag verification failure or ciphertext corruption",
      },
    });

    throw new AppError(
      "Document decryption failed: Authentication tag verification failed. The ciphertext may have been corrupted or tampered with.",
      500
    );
  }

  // 6. Recalculate SHA-256 on the decrypted content and compare with stored integrity hash
  const computedHash = computeSha256(decryptedBuffer);
  if (computedHash !== document.integrity.hash) {
    await logAuditEvent({
      actor: userId,
      action: "INTEGRITY_CHECK",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: { check: "SHA-256 document integrity" },
    });
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DOWNLOAD",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        reason: "SHA-256 cryptographic integrity hash mismatch",
      },
    });

    throw new AppError(
      "Cryptographic integrity verification failed. The document content does not match the stored integrity seal.",
      500
    );
  }

  await logAuditEvent({
    actor: userId,
    action: "INTEGRITY_CHECK",
    resourceType: "DOCUMENT",
    resourceId: document._id,
    outcome: "SUCCESS",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: { checks: ["AES-256-GCM authentication tag", "SHA-256 document integrity"] },
  });

  // 7. Record successful audit event
  await logAuditEvent({
    actor: userId,
    action: "DOCUMENT_DOWNLOAD",
    resourceType: "DOCUMENT",
    resourceId: document._id,
    outcome: "SUCCESS",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: {
      originalName: document.originalName,
      sizeBytes: document.sizeBytes,
      accessRole: accessResult.role || "OWNER",
    },
  });

  // 8. Sanitize filename and set secure response headers
  const safeFilename = sanitizeDownloadFilename(document.originalName);
  const encodedFilename = encodeURIComponent(safeFilename);

  res.setHeader("Content-Type", document.mimeType || "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`
  );
  res.setHeader("Content-Length", decryptedBuffer.length);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  // 9. Send authenticated, verified decrypted content
  return res.status(200).send(decryptedBuffer);
};

/**
 * Permanently deletes an encrypted document:
 * - Authentication is strictly required.
 * - Only the document owner can delete the document (No automatic admin bypass).
 * - Validates document ID and ensures document status is ACTIVE.
 * - Removes ciphertext from private Supabase bucket.
 * - Updates document status to DELETED and revokes active DocumentPermissions.
 * - Audits the deletion event.
 *
 * DELETE /api/documents/:id
 */
export const deleteDocument = async (req, res) => {
  const { id } = req.params;
  const userId = req.user._id;

  // 1. Validate ObjectId format
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid document identifier format.", 400);
  }

  // 2. Locate active document record
  const document = await Document.findById(id);
  if (!document || document.status === "DELETED") {
    throw new AppError("Document not found or has already been deleted.", 404);
  }

  // 3. Enforce strict ownership check (No admin bypass)
  if (document.owner.toString() !== userId.toString()) {
    // Record audit denial
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DELETE",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "DENIED",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        documentId: document._id,
        reason: "Access denied: Only the document owner can delete this document",
      },
    });

    throw new AppError("Access denied. Only the document owner can delete this document.", 403);
  }

  // 4. Secure Storage Cleanup: Delete ciphertext from private Supabase bucket
  const { error: storageError } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .remove([document.storageKey]);

  if (storageError) {
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_DELETE",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        reason: `Supabase storage deletion failure: ${storageError.message}`,
      },
    });

    throw new AppError("Failed to delete encrypted document from storage. Deletion aborted.", 502);
  }

  // 5. Update MongoDB metadata status to DELETED with retry handling
  try {
    document.status = "DELETED";
    await document.save();

    // Revoke any active shared DocumentPermission records
    await DocumentPermission.updateMany(
      { document: document._id, status: "ACTIVE" },
      { status: "REVOKED" }
    );
  } catch (_dbError) {
    try {
      await Document.findByIdAndUpdate(document._id, { status: "DELETED" });
      await DocumentPermission.updateMany(
        { document: document._id, status: "ACTIVE" },
        { status: "REVOKED" }
      );
    } catch (retryError) {
      console.error(
        `[CRITICAL_DB_SYNC] Storage purged but database update failed for doc ${document._id}: ${retryError.message}`
      );
      await logAuditEvent({
        actor: userId,
        action: "DOCUMENT_DELETE",
        resourceType: "DOCUMENT",
        resourceId: document._id,
        outcome: "FAILURE",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        metadata: {
          criticalInconsistency: true,
          error: retryError.message,
        },
      });
      throw new AppError("Storage object deleted but database status sync encountered an error.", 500);
    }
  }

  // 6. Record successful audit event
  await logAuditEvent({
    actor: userId,
    action: "DOCUMENT_DELETE",
    resourceType: "DOCUMENT",
    resourceId: document._id,
    outcome: "SUCCESS",
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: {
      originalName: document.originalName,
      sizeBytes: document.sizeBytes,
      mimeType: document.mimeType,
      storagePurged: true,
    },
  });

  // 7. Return safe 200 response
  return res.status(200).json({
    success: true,
    message: "Document and encrypted storage object deleted successfully.",
    documentId: document._id,
  });
};

/**
 * Middleware: verifies the authenticated user is the document owner or an active EDITOR
 * before buffering any replacement file upload.
 */
export const authorizeDocumentEditor = async (req, _res, next) => {
  const { id } = req.params;
  const userId = req.user._id;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid document identifier format.", 400);
  }

  const document = await Document.findById(id);
  if (!document || document.status === "DELETED") {
    throw new AppError("Document not found or has been deleted.", 404);
  }

  const accessResult = await verifyUserAccess(document._id, userId, "UPDATE");
  if (!accessResult.authorized) {
    const reasonMap = {
      PERMISSION_REVOKED: "Access denied: permission revoked.",
      PERMISSION_EXPIRED: "Access grant has expired.",
      INSUFFICIENT_PRIVILEGE: "Access denied. UPDATE permission is required to update this document.",
    };
    const message =
      reasonMap[accessResult.reason] ||
      "Access denied. You do not have permission to update this document.";

    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_UPDATE",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "DENIED",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        documentId: document._id,
        reason: accessResult.reason || "Unauthorized update attempt",
      },
    });
    await logAuditEvent({
      actor: userId,
      action: "ACCESS_DENIED",
      resourceType: "DOCUMENT",
      resourceId: document._id,
      outcome: "DENIED",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        documentId: document._id,
        reason: message,
        requiredLevel: "UPDATE",
      },
    });

    throw new AppError(message, 403);
  }

  req.targetDocument = document;
  req.editorAccessRole = accessResult.permission;
  next();
};

/**
 * Replaces an existing encrypted document with a new version:
 * - Requires OWNER or active EDITOR permission (checked prior to upload).
 * - Encrypts new content with AES-256-GCM and a fresh IV.
 * - Stores ciphertext at a new storageKey before updating MongoDB (with optimistic concurrency).
 * - Removes old ciphertext only after DB update succeeds.
 * - Preserves original owner and document identity.
 * - Records DOCUMENT_UPDATE audit event.
 *
 * PUT /api/documents/:id
 */
export const updateDocument = async (req, res, next) => {
  const file = req.file;
  if (!file) {
    throw new AppError("No replacement file uploaded. Please select a document.", 400);
  }

  const userId = req.user._id;
  const existingDoc = req.targetDocument || (await Document.findById(req.params.id));
  if (!existingDoc || existingDoc.status === "DELETED") {
    throw new AppError("Document not found or has been deleted.", 404);
  }

  const oldStorageKey = existingDoc.storageKey;
  let newStorageKey = null;

  try {
    // 1. Compute SHA-256 integrity hash and encrypt replacement buffer with fresh IV
    const integrityHash = computeSha256(file.buffer);
    const encryptionResult = encryptBuffer(file.buffer);

    // 2. Upload replacement ciphertext under a new storageKey under original owner's namespace
    newStorageKey = `${existingDoc.owner}/${crypto.randomUUID()}.enc`;
    const { error: uploadError } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(newStorageKey, encryptionResult.ciphertext, {
        contentType: "application/octet-stream",
        upsert: false,
      });

    if (uploadError) {
      throw new AppError(`Failed to store encrypted replacement document: ${uploadError.message}`, 502);
    }

    // 3. Atomic update with optimistic concurrency (__v) preserving owner and document identity
    let updatedDoc;
    try {
      updatedDoc = await Document.findOneAndUpdate(
        {
          _id: existingDoc._id,
          status: "ACTIVE",
          __v: existingDoc.__v,
        },
        {
          $set: {
            originalName: file.originalname.trim(),
            storageKey: newStorageKey,
            mimeType: file.mimetype.toLowerCase(),
            sizeBytes: file.size,
            encryption: {
              algorithm: encryptionResult.algorithm,
              iv: encryptionResult.iv,
              authTag: encryptionResult.authTag,
              keyVersion: encryptionResult.keyVersion,
            },
            integrity: {
              algorithm: "SHA-256",
              hash: integrityHash,
            },
          },
          $inc: { __v: 1 },
        },
        { new: true, runValidators: true }
      );
    } catch (mongoErr) {
      // Roll back newly uploaded ciphertext if DB write fails
      await supabase.storage.from(SUPABASE_BUCKET).remove([newStorageKey]).catch(() => {});
      throw mongoErr;
    }

    if (!updatedDoc) {
      // Concurrent modification or deletion occurred; roll back new ciphertext and preserve integrity
      await supabase.storage.from(SUPABASE_BUCKET).remove([newStorageKey]).catch(() => {});
      throw new AppError(
        "Document was modified or deleted concurrently by another request. Please refresh and try again.",
        409
      );
    }

    // 4. Clean up old obsolete storage object ONLY after DB update succeeds
    if (oldStorageKey && oldStorageKey !== newStorageKey) {
      const { error: removeOldError } = await supabase.storage
        .from(SUPABASE_BUCKET)
        .remove([oldStorageKey]);
      if (removeOldError) {
        console.error(
          `[UPDATE_CLEANUP_WARN] Updated doc ${updatedDoc._id} but failed to remove old object "${oldStorageKey}": ${removeOldError.message}`
        );
      }
    }

    // 5. Record DOCUMENT_UPDATE audit event
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_UPDATE",
      resourceType: "DOCUMENT",
      resourceId: updatedDoc._id,
      outcome: "SUCCESS",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        originalName: updatedDoc.originalName,
        previousName: existingDoc.originalName,
        sizeBytes: updatedDoc.sizeBytes,
        mimeType: updatedDoc.mimeType,
        keyVersion: encryptionResult.keyVersion,
        accessRole: req.editorAccessRole || "OWNER",
      },
    });

    // 6. Return safe metadata only
    return res.status(200).json({
      success: true,
      message: "Document replaced, encrypted, and updated successfully.",
      document: {
        id: updatedDoc._id,
        originalName: updatedDoc.originalName,
        mimeType: updatedDoc.mimeType,
        sizeBytes: updatedDoc.sizeBytes,
        formattedSize: formatBytes(updatedDoc.sizeBytes),
        status: updatedDoc.status,
        createdAt: updatedDoc.createdAt,
        updatedAt: updatedDoc.updatedAt,
      },
    });
  } catch (err) {
    await logAuditEvent({
      actor: userId,
      action: "DOCUMENT_UPDATE",
      resourceType: "DOCUMENT",
      resourceId: existingDoc._id,
      outcome: "FAILURE",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      metadata: {
        originalName: file?.originalname,
        sizeBytes: file?.size,
        errorMessage: err.message,
      },
    });
    next(err);
  }
};
