import mongoose from "mongoose";
import Document from "../models/document.model.js";
import DocumentPermission, { DOCUMENT_PERMISSIONS } from "../models/documentPermission.model.js";
import User from "../models/user.model.js";
import { AppError } from "../middleware/error.middleware.js";
import { logAuditEvent, getRequestAuditContext } from "../utils/audit.utils.js";

const validPermissions = new Set(DOCUMENT_PERMISSIONS);

/**
 * Resolves effective permissions for both new granular records and legacy VIEWER/EDITOR records.
 * Legacy mapping preserves original capabilities without granting extra permissions:
 * - VIEWER -> ["READ", "DOWNLOAD"]
 * - EDITOR -> ["READ", "UPDATE"]
 */
export const resolveStoredPermissions = (grant) => {
  if (!grant) return [];
  if (Array.isArray(grant.permissions) && grant.permissions.length > 0) {
    return DOCUMENT_PERMISSIONS.filter((p) => grant.permissions.includes(p));
  }
  if (grant.permission === "VIEWER") return ["READ", "DOWNLOAD"];
  if (grant.permission === "EDITOR") return ["READ", "UPDATE"];
  return [];
};

/**
 * Validates and normalizes an array of independent permissions (READ, DOWNLOAD, UPDATE).
 * Never auto-enables one permission when another is selected.
 */
export const normalizePermissionsInput = (input) => {
  if (!Array.isArray(input)) {
    throw new AppError("Permissions must be provided as an array of READ, DOWNLOAD, or UPDATE.", 400);
  }
  const unique = [];
  for (const item of input) {
    if (typeof item !== "string" || !validPermissions.has(item)) {
      throw new AppError("Invalid permission. Allowed values are READ, DOWNLOAD, and UPDATE.", 400);
    }
    if (!unique.includes(item)) unique.push(item);
  }
  if (unique.length === 0) {
    throw new AppError("Select at least one permission (READ, DOWNLOAD, or UPDATE).", 400);
  }
  return DOCUMENT_PERMISSIONS.filter((p) => unique.includes(p));
};

export const validateExpiration = (expiresAt, { allowNull = true } = {}) => {
  if (expiresAt === undefined) return undefined;
  if (expiresAt === null) {
    if (!allowNull) throw new AppError("Expiration cannot be null.", 400);
    return null;
  }
  if (typeof expiresAt !== "string" && !(expiresAt instanceof Date)) {
    throw new AppError("expiresAt must be a valid ISO 8601 timestamp.", 400);
  }
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) throw new AppError("expiresAt must be a valid timestamp.", 400);
  if (date.getTime() <= Date.now()) throw new AppError("expiresAt must be a future timestamp.", 400);
  return date;
};

export const shareDocument = async (documentId, actorId, recipientEmail, permissionsInput, expiresAt, req) => {
  if (!mongoose.Types.ObjectId.isValid(documentId)) throw new AppError("Invalid document identifier.", 400);
  const doc = await Document.findOne({ _id: documentId, status: "ACTIVE" });
  if (!doc) throw new AppError("Document not found.", 404);
  if (doc.owner.toString() !== actorId.toString()) {
    await logAuditEvent({
      actor: actorId, action: "ACCESS_DENIED", resourceType: "DOCUMENT", resourceId: documentId,
      outcome: "DENIED", ...getRequestAuditContext(req),
      metadata: { reason: "Only the document owner can manage sharing", recipientEmail, attemptedPermissions: permissionsInput },
    });
    throw new AppError("Access denied. Only the document owner can manage sharing.", 403);
  }

  const normalizedPermissions = normalizePermissionsInput(permissionsInput);
  const normalizedEmail = typeof recipientEmail === "string" ? recipientEmail.trim().toLowerCase() : "";
  if (!normalizedEmail) throw new AppError("Recipient email is required.", 400);
  const recipient = await User.findOne({ email: normalizedEmail });
  if (!recipient) throw new AppError("No registered user found with that email address.", 404);
  if (recipient._id.toString() === actorId.toString()) throw new AppError("The document owner cannot share the document with themselves.", 400);
  const expiration = validateExpiration(expiresAt);

  const existing = await DocumentPermission.findOne({ document: doc._id, user: recipient._id });
  let grant;
  if (existing) {
    const previousPermissions = resolveStoredPermissions(existing);
    existing.permissions = normalizedPermissions;
    existing.permission = undefined;
    existing.status = "ACTIVE";
    existing.grantedBy = actorId;
    existing.expiresAt = expiration === undefined ? null : expiration;
    if (existing.expiresAt && existing.expiresAt.getTime() <= Date.now()) {
      throw new AppError("expiresAt must be a future timestamp.", 400);
    }
    grant = await existing.save();
    await logAuditEvent({
      actor: actorId, action: "DOCUMENT_SHARE", resourceType: "DOCUMENT", resourceId: doc._id,
      outcome: "SUCCESS", ...getRequestAuditContext(req),
      metadata: { recipientId: recipient._id, recipientEmail: recipient.email, previousPermissions, permissions: normalizedPermissions, expiresAt: grant.expiresAt, reactivated: true },
    });
    await logAuditEvent({
      actor: actorId, action: "PERMISSION_UPDATE", resourceType: "DOCUMENT", resourceId: doc._id,
      outcome: "SUCCESS", ...getRequestAuditContext(req),
      metadata: { recipientId: recipient._id, recipientEmail: recipient.email, previousPermissions, permissions: normalizedPermissions, expiresAt: grant.expiresAt },
    });
  } else {
    try {
      grant = await DocumentPermission.create({
        document: doc._id, user: recipient._id, grantedBy: actorId,
        permissions: normalizedPermissions, status: "ACTIVE", expiresAt: expiration ?? null,
      });
    } catch (error) {
      if (error?.code === 11000) {
        throw new AppError("A permission record for this recipient already exists.", 409);
      }
      throw error;
    }
    await logAuditEvent({
      actor: actorId, action: "DOCUMENT_SHARE", resourceType: "DOCUMENT", resourceId: doc._id,
      outcome: "SUCCESS", ...getRequestAuditContext(req),
      metadata: { recipientId: recipient._id, recipientEmail: recipient.email, permissions: normalizedPermissions, expiresAt: grant.expiresAt },
    });
  }

  return {
    id: grant._id,
    documentId: doc._id,
    recipient: { name: recipient.name, email: recipient.email },
    permissions: normalizedPermissions,
    status: "ACTIVE",
    expiresAt: grant.expiresAt,
  };
};

export const getDocumentCollaborators = async (documentId, actorId) => {
  if (!mongoose.Types.ObjectId.isValid(documentId)) throw new AppError("Invalid document identifier.", 400);
  const doc = await Document.findOne({ _id: documentId, status: "ACTIVE" });
  if (!doc) throw new AppError("Document not found.", 404);
  if (doc.owner.toString() !== actorId.toString()) throw new AppError("Access denied. Only the document owner can view collaborators.", 403);
  const grants = await DocumentPermission.find({ document: doc._id }).populate("user", "name email").sort({ createdAt: -1 });
  const now = Date.now();
  return grants.filter((grant) => grant.user).map((grant) => ({
    id: grant._id,
    user: { id: grant.user._id, name: grant.user.name, email: grant.user.email },
    permissions: resolveStoredPermissions(grant),
    status: grant.status === "REVOKED" ? "REVOKED" : (grant.expiresAt && grant.expiresAt.getTime() <= now ? "EXPIRED" : "ACTIVE"),
    expiresAt: grant.expiresAt,
  }));
};

export const updatePermission = async (documentId, permissionId, actorId, updates, req) => {
  if (!mongoose.Types.ObjectId.isValid(documentId) || !mongoose.Types.ObjectId.isValid(permissionId)) {
    throw new AppError("Invalid document or permission identifier.", 400);
  }
  const doc = await Document.findOne({ _id: documentId, status: "ACTIVE" });
  if (!doc) throw new AppError("Document not found.", 404);
  if (doc.owner.toString() !== actorId.toString()) throw new AppError("Access denied. Only the document owner can update permissions.", 403);
  const grant = await DocumentPermission.findOne({ _id: permissionId, document: doc._id }).populate("user", "name email");
  if (!grant) throw new AppError("Permission record not found for this document.", 404);
  if (grant.status === "REVOKED") throw new AppError("Revoked permissions cannot be modified. Share the document again.", 409);

  if (updates.permissions === undefined && updates.expiresAt === undefined) {
    throw new AppError("No permission changes supplied.", 400);
  }

  const previousPermissions = resolveStoredPermissions(grant);
  const previousExpiresAt = grant.expiresAt;

  if (updates.permissions !== undefined) {
    grant.permissions = normalizePermissionsInput(updates.permissions);
    grant.permission = undefined;
  } else if (!grant.permissions || grant.permissions.length === 0) {
    grant.permissions = previousPermissions;
    grant.permission = undefined;
  }

  if (updates.expiresAt !== undefined) grant.expiresAt = validateExpiration(updates.expiresAt);
  await grant.save();

  const updatedPermissions = resolveStoredPermissions(grant);
  await logAuditEvent({
    actor: actorId, action: "PERMISSION_UPDATE", resourceType: "DOCUMENT", resourceId: doc._id,
    outcome: "SUCCESS", ...getRequestAuditContext(req),
    metadata: {
      permissionId: grant._id,
      recipientId: grant.user?._id,
      recipientEmail: grant.user?.email,
      previousPermissions,
      permissions: updatedPermissions,
      previousExpiresAt,
      expiresAt: grant.expiresAt,
    },
  });
  return {
    _id: grant._id,
    permissions: updatedPermissions,
    status: grant.status,
    expiresAt: grant.expiresAt,
  };
};

export const revokePermission = async (documentId, permissionId, actorId, req) => {
  if (!mongoose.Types.ObjectId.isValid(documentId) || !mongoose.Types.ObjectId.isValid(permissionId)) {
    throw new AppError("Invalid document or permission identifier.", 400);
  }
  const doc = await Document.findOne({ _id: documentId, status: "ACTIVE" });
  if (!doc) throw new AppError("Document not found.", 404);
  if (doc.owner.toString() !== actorId.toString()) throw new AppError("Access denied. Only the document owner can revoke permissions.", 403);
  const grant = await DocumentPermission.findOne({ _id: permissionId, document: doc._id }).populate("user", "name email");
  if (!grant) throw new AppError("Permission record not found for this document.", 404);
  if (grant.status !== "REVOKED") {
    grant.status = "REVOKED";
    await grant.save();
  }
  await logAuditEvent({
    actor: actorId, action: "PERMISSION_REVOKE", resourceType: "DOCUMENT", resourceId: doc._id,
    outcome: "SUCCESS", ...getRequestAuditContext(req),
    metadata: { permissionId: grant._id, revokedUserId: grant.user?._id, revokedEmail: grant.user?.email },
  });
  return grant;
};

export const getSharedWithMe = async (userId) => {
  const now = new Date();
  const grants = await DocumentPermission.find({
    user: userId, status: "ACTIVE",
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  }).populate({
    path: "document",
    populate: { path: "owner", select: "name email" },
  });

  return grants
    .filter((grant) => grant.document && grant.document.status === "ACTIVE" && grant.document.owner)
    .map((grant) => ({
      id: grant.document._id,
      originalName: grant.document.originalName,
      sizeBytes: grant.document.sizeBytes,
      mimeType: grant.document.mimeType,
      owner: { name: grant.document.owner.name, email: grant.document.owner.email },
      permissions: resolveStoredPermissions(grant),
      status: "ACTIVE",
      expiresAt: grant.expiresAt,
    }));
};

export const verifyUserAccess = async (documentId, userId, requiredPermission = "READ") => {
  if (!mongoose.Types.ObjectId.isValid(documentId) || !mongoose.Types.ObjectId.isValid(userId)) {
    return { authorized: false, reason: "INVALID_REFERENCE", permissions: [] };
  }
  if (!validPermissions.has(requiredPermission)) {
    return { authorized: false, reason: "INVALID_REQUIRED_LEVEL", permissions: [] };
  }
  const doc = await Document.findById(documentId).select("_id owner status");
  if (!doc || doc.status === "DELETED") return { authorized: false, reason: "DOCUMENT_NOT_FOUND", permissions: [] };
  if (doc.owner.toString() === userId.toString()) {
    return { authorized: true, reason: "OWNER", permission: "OWNER", permissions: [...DOCUMENT_PERMISSIONS] };
  }

  const grant = await DocumentPermission.findOne({ document: doc._id, user: userId });
  if (!grant) return { authorized: false, reason: "NO_PERMISSION", permissions: [] };
  const effectivePermissions = resolveStoredPermissions(grant);
  if (grant.status === "REVOKED") return { authorized: false, reason: "PERMISSION_REVOKED", permissions: effectivePermissions };
  if (grant.expiresAt && grant.expiresAt.getTime() <= Date.now()) {
    return { authorized: false, reason: "PERMISSION_EXPIRED", permissions: effectivePermissions };
  }
  if (!effectivePermissions.includes(requiredPermission)) {
    return { authorized: false, reason: "INSUFFICIENT_PRIVILEGE", permissions: effectivePermissions };
  }
  return { authorized: true, reason: "PERMISSION", permission: effectivePermissions.join(","), permissions: effectivePermissions };
};
