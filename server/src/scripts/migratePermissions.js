import dotenv from "dotenv";
import mongoose from "mongoose";
import DocumentPermission from "../models/documentPermission.model.js";

dotenv.config({ path: new URL("../../.env", import.meta.url) });

/**
 * Safely migrates legacy combined DocumentPermission records:
 * - VIEWER -> ["READ", "DOWNLOAD"]
 * - EDITOR -> ["READ", "UPDATE"] (does not grant DOWNLOAD)
 * Idempotent: skips records that already have a non-empty permissions array.
 */
export const migrateLegacyPermissions = async () => {
  const legacyRecords = await DocumentPermission.find({
    $or: [{ permissions: { $exists: false } }, { permissions: { $size: 0 } }],
    permission: { $in: ["VIEWER", "EDITOR"] },
  });

  let migratedCount = 0;
  for (const record of legacyRecords) {
    const mapped =
      record.permission === "VIEWER"
        ? ["READ", "DOWNLOAD"]
        : ["READ", "UPDATE"];

    await DocumentPermission.updateOne(
      { _id: record._id },
      { $set: { permissions: mapped }, $unset: { permission: "" } }
    );
    migratedCount += 1;
  }
  return migratedCount;
};

if (process.argv[1] && process.argv[1].endsWith("migratePermissions.js")) {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    const count = await migrateLegacyPermissions();
    console.log(`[MIGRATION] Migrated ${count} legacy permission record(s).`);
  } finally {
    await mongoose.disconnect();
  }
}
