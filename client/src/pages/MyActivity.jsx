import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ChevronLeft, ChevronRight, Activity } from "lucide-react";
import { secureFetch } from "../utils/api.js";
import "./AuditLogs.css";

const USER_ACTIONS = [
  "LOGIN_SUCCESS",
  "LOGOUT",
  "DOCUMENT_UPLOAD",
  "DOCUMENT_DOWNLOAD",
  "DOCUMENT_DELETE",
  "DOCUMENT_SHARE",
  "PERMISSION_UPDATE",
  "PERMISSION_REVOKE",
];

const prettyDate = (value) => (value ? new Date(value).toLocaleString() : "—");

export default function MyActivity() {
  const [activities, setActivities] = useState([]);
  const [pagination, setPagination] = useState({ totalRecords: 0, currentPage: 1, totalPages: 1, limit: 20 });
  const [actionFilter, setActionFilter] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ page: String(page), limit: String(pagination.limit) });
      if (actionFilter) params.set("action", actionFilter);
      const res = await secureFetch(`/api/documents/activity?${params}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Unable to load your activity log.");
      setActivities(data.activities || []);
      setPagination((prev) => ({ ...prev, ...data.pagination }));
    } catch (err) {
      setError(err.message || "Unable to load your activity log.");
    } finally {
      setLoading(false);
    }
  }, [page, pagination.limit, actionFilter]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section className="audit-page">
      <header className="audit-heading">
        <div>
          <span className="audit-eyebrow">PERSONAL AUDIT TRAIL</span>
          <h1>My Activity</h1>
          <p>Verified security and document activity recorded for your account.</p>
        </div>
        <button className="audit-refresh" onClick={load} disabled={loading}>
          <RefreshCw size={16} /> Refresh
        </button>
      </header>

      <div className="audit-filters">
        <label>
          Filter by Action
          <select
            value={actionFilter}
            onChange={(e) => {
              setPage(1);
              setActionFilter(e.target.value);
            }}
          >
            <option value="">All actions</option>
            {USER_ACTIONS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="audit-table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Action</th>
              <th>Resource</th>
              <th>Outcome</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td className="audit-message" colSpan="5">Loading your activity...</td></tr>
            ) : error ? (
              <tr><td className="audit-message error" colSpan="5">{error}</td></tr>
            ) : activities.length === 0 ? (
              <tr>
                <td className="audit-message" colSpan="5">
                  <Activity size={18} style={{ verticalAlign: "middle", marginRight: 6 }} />
                  No activity recorded yet.
                </td>
              </tr>
            ) : (
              activities.map((item) => (
                <tr key={item.id}>
                  <td className="audit-time">{prettyDate(item.createdAt)}</td>
                  <td><span className="audit-action">{item.action}</span></td>
                  <td>
                    <span className="audit-resource">{item.resourceType}</span>
                    <small className="audit-subline audit-id">{item.resourceId || "—"}</small>
                  </td>
                  <td><span className={`audit-outcome ${item.outcome?.toLowerCase()}`}>{item.outcome}</span></td>
                  <td>
                    <small className="audit-subline">
                      {item.metadata?.originalName || item.metadata?.recipientEmail || item.metadata?.reason || "—"}
                    </small>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <footer className="audit-pagination">
        <span>{pagination.totalRecords} events</span>
        <div>
          <button disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)} aria-label="Previous page">
            <ChevronLeft size={17} />
          </button>
          <span>Page {pagination.currentPage || page} of {pagination.totalPages || 1}</span>
          <button disabled={page >= (pagination.totalPages || 1) || loading} onClick={() => setPage((p) => p + 1)} aria-label="Next page">
            <ChevronRight size={17} />
          </button>
        </div>
      </footer>
    </section>
  );
}
