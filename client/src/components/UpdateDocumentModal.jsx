import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import {
  CloudUpload,
  X,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ShieldCheck,
  Lock,
  Trash2,
  AlertTriangle,
} from "lucide-react";
import { secureFetch } from "../utils/api.js";
import { getFileIcon, formatBytes } from "./UploadModal.jsx";
import "./UploadModal.css";

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB
const ALLOWED_EXTENSIONS = [
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".txt", ".csv", ".png", ".jpg", ".jpeg", ".zip",
];

export default function UpdateDocumentModal({ documentItem, onClose, onUpdateSuccess }) {
  const [selectedFile, setSelectedFile] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const fileInputRef = useRef(null);

  useEffect(() => {
    if (!documentItem) return;

    const handleKeyDown = (e) => {
      if (e.key === "Escape" && !isUploading) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [documentItem, isUploading, onClose]);

  if (!documentItem) return null;

  const validateFile = (file) => {
    if (!file) return "Please select a replacement file.";
    if (file.size === 0) return "File is empty (0 bytes). Empty files cannot be uploaded.";
    if (file.size > MAX_FILE_SIZE) {
      return `File exceeds maximum allowed size of 25 MB (${formatBytes(file.size)}).`;
    }

    const ext = "." + file.name.split(".").pop()?.toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return `Unsupported file format "${ext}". Allowed: PDF, DOC, DOCX, XLS, XLSX, PPT, PPTX, TXT, CSV, PNG, JPG, ZIP.`;
    }
    return null;
  };

  const handleFileChange = (file) => {
    setError("");
    setSuccess("");
    setIsConfirming(false);
    const validationError = validateFile(file);
    if (validationError) {
      setError(validationError);
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!selectedFile) {
      setError("Please select a replacement document.");
      return;
    }

    const validationError = validateFile(selectedFile);
    if (validationError) {
      setError(validationError);
      return;
    }

    // Require explicit confirmation before replacing the document
    if (!isConfirming) {
      setIsConfirming(true);
      return;
    }

    try {
      setIsUploading(true);
      setError("");

      const formData = new FormData();
      formData.append("file", selectedFile);

      const res = await secureFetch(`/api/documents/${documentItem.id}`, {
        method: "PUT",
        body: formData,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || "Failed to update document.");
      }

      setSuccess("Replacement document encrypted with AES-256-GCM and updated!");
      setSelectedFile(null);
      setIsConfirming(false);

      if (onUpdateSuccess) {
        onUpdateSuccess(data.document);
      }

      setTimeout(() => {
        onClose();
      }, 1000);
    } catch (err) {
      setError(err.message || "An unexpected error occurred during update.");
      setIsConfirming(false);
    } finally {
      setIsUploading(false);
    }
  };

  const SelectedIcon = selectedFile
    ? getFileIcon(selectedFile.type, selectedFile.name)
    : getFileIcon(documentItem.mimeType, documentItem.originalName);

  const modalContent = (
    <div
      className="sv-upload-modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isUploading) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sv-update-title"
    >
      <div className="sv-upload-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="sv-upload-header">
          <div className="sv-upload-header-left">
            <div className="sv-upload-header-badge">
              <CloudUpload size={22} />
            </div>
            <div>
              <h2 id="sv-update-title" className="sv-upload-title">
                Update / Replace Document
              </h2>
              <p className="sv-upload-subtitle">
                Replacing: <strong>{documentItem.originalName}</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            className="sv-modal-close-btn"
            onClick={onClose}
            disabled={isUploading}
            aria-label="Close dialog"
          >
            <X size={18} />
          </button>
        </div>

        {error && (
          <div className="sv-upload-alert error" role="alert">
            <AlertCircle size={18} className="sv-alert-icon" />
            <div className="sv-alert-content">
              <strong>Update failed</strong>
              <span>{error}</span>
            </div>
          </div>
        )}

        {success && (
          <div className="sv-upload-alert success" role="status">
            <CheckCircle2 size={18} className="sv-alert-icon" />
            <div className="sv-alert-content">
              <strong>Updated</strong>
              <span>{success}</span>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="sv-upload-form">
          <input
            type="file"
            ref={fileInputRef}
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files && e.target.files[0]) {
                handleFileChange(e.target.files[0]);
              }
            }}
            disabled={isUploading}
            accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.png,.jpg,.jpeg,.zip"
          />

          {!selectedFile ? (
            <div
              className={`sv-dropzone ${isDragging ? "dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDragging(false);
                if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                  handleFileChange(e.dataTransfer.files[0]);
                }
              }}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  fileInputRef.current?.click();
                }
              }}
            >
              <div className="sv-dropzone-icon-ring">
                <CloudUpload size={32} className="sv-dropzone-icon" />
              </div>
              <div className="sv-dropzone-text">
                <h3 className="sv-dropzone-title">
                  Select or drop replacement file
                </h3>
                <p className="sv-dropzone-sub">
                  or <span className="sv-browse-link">browse files</span> from your computer
                </p>
              </div>
              <div className="sv-format-tags">
                <span className="sv-format-tag">PDF</span>
                <span className="sv-format-tag">DOCX</span>
                <span className="sv-format-tag">XLSX</span>
                <span className="sv-format-tag">PPTX</span>
                <span className="sv-format-tag">IMAGES</span>
                <span className="sv-format-tag">ZIP</span>
                <span className="sv-format-tag-limit">Max 25 MB</span>
              </div>
            </div>
          ) : (
            <div className="sv-file-selected-box">
              <div className="sv-file-preview-icon">
                <SelectedIcon size={26} />
              </div>
              <div className="sv-file-preview-details">
                <span className="sv-file-preview-name" title={selectedFile.name}>
                  {selectedFile.name}
                </span>
                <span className="sv-file-preview-meta">
                  {formatBytes(selectedFile.size)} &bull; Ready to encrypt &amp; replace
                </span>
              </div>
              <button
                type="button"
                className="sv-file-remove-btn"
                onClick={() => {
                  setSelectedFile(null);
                  setIsConfirming(false);
                }}
                disabled={isUploading}
                title="Remove selected file"
                aria-label="Remove selected file"
              >
                <Trash2 size={16} />
              </button>
            </div>
          )}

          {isConfirming && selectedFile ? (
            <div className="sv-upload-alert error" role="alert" style={{ borderColor: "#f59e0b", background: "rgba(245, 158, 11, 0.12)", color: "inherit" }}>
              <AlertTriangle size={18} className="sv-alert-icon" style={{ color: "#f59e0b" }} />
              <div className="sv-alert-content">
                <strong>Confirm document replacement</strong>
                <span>
                  This will replace "{documentItem.originalName}" with "{selectedFile.name}" using a fresh AES-256-GCM IV and SHA-256 seal. Original owner and sharing permissions remain unchanged.
                </span>
              </div>
            </div>
          ) : (
            <div className="sv-security-banner">
              <div className="sv-security-icon-wrap">
                <Lock size={15} />
              </div>
              <div className="sv-security-copy">
                <strong>Fresh AES-256-GCM Re-Encryption</strong>
                <p>
                  Replacement content is encrypted with a fresh 96-bit IV and updated SHA-256 integrity hash. Ownership and permissions stay intact.
                </p>
              </div>
            </div>
          )}

          <div className="sv-upload-actions">
            <button
              type="button"
              className="sv-btn-cancel"
              onClick={() => {
                if (isConfirming) setIsConfirming(false);
                else onClose();
              }}
              disabled={isUploading}
            >
              {isConfirming ? "Back" : "Cancel"}
            </button>

            <button
              type="submit"
              className="sv-btn-submit"
              disabled={!selectedFile || isUploading}
            >
              {isUploading ? (
                <>
                  <Loader2 size={18} className="sv-spinner" />
                  <span>Encrypting &amp; Replacing...</span>
                </>
              ) : isConfirming ? (
                <>
                  <ShieldCheck size={18} />
                  <span>Confirm &amp; Replace</span>
                </>
              ) : (
                <>
                  <ShieldCheck size={18} />
                  <span>Replace Document</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
