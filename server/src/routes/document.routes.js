import { Router } from "express";
import { authenticate } from "../middleware/auth.middleware.js";
import { uploadSingleDocument } from "../middleware/upload.middleware.js";
import {
  uploadDocument,
  authorizeDocumentEditor,
  updateDocument,
  getDashboardData,
  getMyActivity,
  getDocuments,
  previewDocument,
  downloadDocument,
  deleteDocument,
} from "../controllers/document.controller.js";
import { asyncHandler } from "../middleware/error.middleware.js";

const router = Router();

// All document routes require authentication
router.use(authenticate);

// POST /api/documents - Upload and encrypt a document
router.post("/", uploadSingleDocument, asyncHandler(uploadDocument));

// GET /api/documents/dashboard - Live dashboard metrics, recent files & activities
router.get("/dashboard", asyncHandler(getDashboardData));

// GET /api/documents/activity - Authenticated user's own audit activity
router.get("/activity", asyncHandler(getMyActivity));

// GET /api/documents - List documents for the user (with search, filtering & pagination)
router.get("/", asyncHandler(getDocuments));

// GET /api/documents/:id/preview - Secure in-app preview (Owner or active READ permission)
router.get("/:id/preview", asyncHandler(previewDocument));

// GET /api/documents/:id/download - Secure download and decryption (Owner or active DOWNLOAD permission)
router.get("/:id/download", asyncHandler(downloadDocument));

// PUT /api/documents/:id - Replace/update encrypted document (Owner or active EDITOR)
router.put(
  "/:id",
  asyncHandler(authorizeDocumentEditor),
  uploadSingleDocument,
  asyncHandler(updateDocument)
);

// DELETE /api/documents/:id - Secure document deletion
router.delete("/:id", asyncHandler(deleteDocument));

export default router;
