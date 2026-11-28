import mongoose from "mongoose";

export const DOCUMENT_PERMISSIONS = ["READ", "DOWNLOAD", "UPDATE"];

const documentPermissionSchema = new mongoose.Schema(
  {
    document: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Document",
      required: [true, "Document reference is required"],
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User reference is required"],
    },
    grantedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Grantor reference is required"],
    },
    permissions: {
      type: [String],
      enum: {
        values: DOCUMENT_PERMISSIONS,
        message: "Permissions must be READ, DOWNLOAD, or UPDATE",
      },
      default: undefined,
    },
    // Legacy combined field retained only for safe backward compatibility with pre-migration records
    permission: {
      type: String,
      enum: {
        values: ["EDITOR", "VIEWER"],
        message: "Legacy permission must be either EDITOR or VIEWER",
      },
      required: false,
    },
    status: {
      type: String,
      enum: {
        values: ["ACTIVE", "REVOKED"],
        message: "Status must be either ACTIVE or REVOKED",
      },
      default: "ACTIVE",
      required: [true, "Permission status is required"],
    },
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Compound unique index ensuring one permission record per document-user pair
documentPermissionSchema.index({ document: 1, user: 1 }, { unique: true });

// Indexes for fast lookup of a user's active permissions and document collaborators
documentPermissionSchema.index({ user: 1, status: 1 });
documentPermissionSchema.index({ document: 1, status: 1 });

const DocumentPermission = mongoose.model("DocumentPermission", documentPermissionSchema);

export { DocumentPermission };
export default DocumentPermission;
