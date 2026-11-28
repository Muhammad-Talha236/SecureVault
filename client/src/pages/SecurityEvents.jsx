import { useCallback, useEffect, useState } from "react";
import { Search, RefreshCw, ChevronLeft, ChevronRight, X, ShieldAlert, KeyRound, FileWarning } from "lucide-react";
import { secureFetch } from "../utils/api.js";
import "./AuditLogs.css";

const SECURITY_ACTIONS = ["LOGIN_FAILURE", "ACCESS_DENIED", "INTEGRITY_CHECK"];
const prettyDate = (value) => (value ? new Date(value).toLocaleString() : "—");

const formatMetadataLabel = (key) =>
  key
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());

const formatMetadataValue = (value) => {
  if (value == null || value === "") return "—";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => `${formatMetadataLabel(k)}: ${v}`)
      .join(" · ");
  }
  return String(value);
};

export default function SecurityEvents() {
  const [events, setEvents] = useState([]);
  const [stats, setStats] = useState({ totalEventsToday: 0, failedLogins: 0, accessDenials: 0, integrityFailures: 0 });
  const [pagination, setPagination] = useState({ totalRecords: 0, currentPage: 1, totalPages: 1, limit: 25 });
  const [filters, setFilters] = useState({ action: "", search: "" });
  const [query, setQuery] = useState({ action: "", search: "" });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({
        page: String(page),
        limit: String(pagination.limit),
        securityOnly: "true",
      });
      if (query.action) params.set("action", query.action);
      if (query.search.trim()) params.set("search", query.search.trim());

      const [logsRes, statsRes] = await Promise.all([
        secureFetch(`/api/audit-logs?${params}`),
        secureFetch("/api/audit-logs/stats"),
      ]);
      if (!logsRes.ok || !statsRes.ok) {
        throw new Error("Could not load security events. Check your administrator session.");
      }
      const [data, statsData] = await Promise.all([logsRes.json(), statsRes.json()]);
      setEvents(data.logs || []);
      setPagination((prev) => ({ ...prev, ...data.pagination }));
      setStats(statsData.stats || { totalEventsToday: 0, failedLogins: 0, accessDenials: 0, integrityFailures: 0 });
    } catch (err) {
      setError(err.message || "Unable to load security events.");
    } finally {
      setLoading(false);
    }
  }, [page, pagination.limit, query]);

  useEffect(() => {
    load();
  }, [load]);

  const applyFilters = (e) => {
    e.preventDefault();
    setPage(1);
    setQuery({ ...filters });
  };

  const metadataEntries = selected?.metadata
    ? Object.entries(selected.metadata).filter(([, v]) => v !== null && v !== undefined && v !== "")
    : [];

  return (
    <section className="audit-page">
      <header className="audit-heading">
        <div>
          <span className="audit-eyebrow">THREAT &amp; ACCESS MONITORING</span>
          <h1>Security Events</h1>
          <p>Failed logins, unauthorized access attempts, and cryptographic integrity alerts.</p>
        </div>
        <button className="audit-refresh" onClick={load} disabled={loading}>
          <RefreshCw size={16} /> Refresh
        </button>
      </header>

      <div className="audit-stats">
        <article>
          <span className="audit-stat-icon red"><KeyRound size={18} /></span>
          <small>Failed logins</small>
          <strong>{stats.failedLogins}</strong>
        </article>
        <article>
          <span className="audit-stat-icon amber"><ShieldAlert size={18} /></span>
          <small>Access denials</small>
          <strong>{stats.accessDenials}</strong>
        </article>
        <article>
          <span className="audit-stat-icon violet"><FileWarning size={18} /></span>
          <small>Integrity failures</small>
          <strong>{stats.integrityFailures}</strong>
        </article>
      </div>

      <form className="audit-filters" onSubmit={applyFilters}>
        <label>
          Event Type
          <select value={filters.action} onChange={(e) => setFilters({ ...filters, action: e.target.value })}>
            <option value="">All security events</option>
            {SECURITY_ACTIONS.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label className="audit-search-label">
          Actor or resource
          <Search size={15} />
          <input
            aria-label="Search actor or resource"
            placeholder="Name, email, or resource ID"
            value={filters.search}
            onChange={(e) => setFilters({ ...filters, search: e.target.value })}
          />
        </label>
        <button className="audit-apply" type="submit">
          <Search size={15} /> Filter Events
        </button>
      </form>

      <div className="audit-table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Actor</th>
              <th>Event</th>
              <th>Resource</th>
              <th>Outcome</th>
              <th><span className="sr-only">Details</span></th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td className="audit-message" colSpan="6">Loading security events...</td></tr>
            ) : error ? (
              <tr><td className="audit-message error" colSpan="6">{error}</td></tr>
            ) : events.length === 0 ? (
              <tr><td className="audit-message" colSpan="6">No security events recorded for these filters.</td></tr>
            ) : (
              events.map((ev) => (
                <tr key={ev.id}>
                  <td className="audit-time">{prettyDate(ev.createdAt)}</td>
                  <td>
                    <strong>{ev.actor?.name || (ev.action === "LOGIN_FAILURE" ? "Anonymous" : "System")}</strong>
                    {ev.actor?.email && <small className="audit-subline">{ev.actor.email}</small>}
                  </td>
                  <td><span className="audit-action">{ev.action}</span></td>
                  <td>
                    <span className="audit-resource">{ev.resourceType}</span>
                    <small className="audit-subline audit-id">{ev.resourceId || "—"}</small>
                  </td>
                  <td><span className={`audit-outcome ${ev.outcome?.toLowerCase()}`}>{ev.outcome}</span></td>
                  <td><button className="audit-view" onClick={() => setSelected(ev)}>View details</button></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <footer className="audit-pagination">
        <span>{pagination.totalRecords} security events</span>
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

      {selected && (
        <div
          className="audit-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => e.target === e.currentTarget && setSelected(null)}
        >
          <section className="audit-modal" role="dialog" aria-modal="true" aria-labelledby="sec-detail-title">
            <header>
              <div>
                <h2 id="sec-detail-title">Security Event Details</h2>
              </div>
              <button onClick={() => setSelected(null)} aria-label="Close details">
                <X size={19} />
              </button>
            </header>

            <div className="audit-detail-sections">
              <div className="audit-detail-section">
                <h3>Event Information</h3>
                <dl className="audit-detail-grid">
                  <div>
                    <dt>Action</dt>
                    <dd><span className="audit-action">{selected.action}</span></dd>
                  </div>
                  <div>
                    <dt>Outcome</dt>
                    <dd><span className={`audit-outcome ${selected.outcome?.toLowerCase()}`}>{selected.outcome}</span></dd>
                  </div>
                  <div className="audit-detail-wide">
                    <dt>Timestamp</dt>
                    <dd>{prettyDate(selected.createdAt)}</dd>
                  </div>
                </dl>
              </div>

              <div className="audit-detail-section">
                <h3>User Information</h3>
                <dl className="audit-detail-grid">
                  <div>
                    <dt>Actor Name</dt>
                    <dd>{selected.actor?.name || (selected.action === "LOGIN_FAILURE" ? "Anonymous" : "System")}</dd>
                  </div>
                  <div>
                    <dt>Email Address</dt>
                    <dd>{selected.actor?.email || "—"}</dd>
                  </div>
                </dl>
              </div>

              <div className="audit-detail-section">
                <h3>Resource Information</h3>
                <dl className="audit-detail-grid">
                  <div>
                    <dt>Resource Type</dt>
                    <dd>{selected.resourceType}</dd>
                  </div>
                  <div>
                    <dt>Resource Identifier</dt>
                    <dd>{selected.resourceId || "—"}</dd>
                  </div>
                </dl>
              </div>

              <div className="audit-detail-section">
                <h3>Additional Details</h3>
                {metadataEntries.length === 0 ? (
                  <p className="audit-empty-meta">No additional details recorded for this event.</p>
                ) : (
                  <dl className="audit-detail-grid">
                    {metadataEntries.map(([key, value]) => (
                      <div key={key}>
                        <dt>{formatMetadataLabel(key)}</dt>
                        <dd>{formatMetadataValue(value)}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
