import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X, Loader2, AlertCircle, FileWarning, Download, FileUp, Eye, Presentation, FileSpreadsheet, FolderArchive } from "lucide-react";
import mammoth from "mammoth/mammoth.browser.js";
import * as XLSX from "xlsx";
import JSZip from "jszip";
import DOMPurify from "dompurify";
import { secureFetch } from "../utils/api.js";
import "./Sharing.css";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const XLS_MIME = "application/vnd.ms-excel";
const CSV_MIME = "text/csv";
const ZIP_MIMES = new Set(["application/zip", "application/x-zip-compressed"]);

const parsePptxSlides = async (arrayBuffer) => {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const slideEntries = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return numA - numB;
    });

  const parser = new DOMParser();
  const slides = [];

  for (let i = 0; i < slideEntries.length; i += 1) {
    const xmlText = await zip.files[slideEntries[i]].async("string");
    const xmlDoc = parser.parseFromString(xmlText, "application/xml");
    const paragraphs = Array.from(xmlDoc.getElementsByTagName("a:p"));
    const lines = [];
    for (const p of paragraphs) {
      const textRuns = Array.from(p.getElementsByTagName("a:t"))
        .map((node) => node.textContent || "")
        .join("")
        .trim();
      if (textRuns) lines.push(textRuns);
    }
    slides.push({
      number: i + 1,
      title: lines[0] || `Slide ${i + 1}`,
      lines: lines.slice(1),
    });
  }

  return slides;
};

const parseZipEntries = async (arrayBuffer) => {
  const zip = await JSZip.loadAsync(arrayBuffer);
  return Object.values(zip.files)
    .map((entry) => ({
      name: entry.name,
      dir: entry.dir,
      size: entry._data?.uncompressedSize ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export default function PreviewModal({
  documentItem,
  canDownload = false,
  canUpdate = false,
  onDownload,
  onOpenUpdate,
  onClose,
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [unsupportedMessage, setUnsupportedMessage] = useState("");
  const [previewKind, setPreviewKind] = useState("");
  const [previewUrl, setPreviewUrl] = useState("");
  const [textContent, setTextContent] = useState("");
  const [docxHtml, setDocxHtml] = useState("");
  const [sheets, setSheets] = useState([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [slides, setSlides] = useState([]);
  const [zipEntries, setZipEntries] = useState([]);

  useEffect(() => {
    if (!documentItem) return;
    let active = true;
    let objectUrl = "";

    const loadPreview = async () => {
      setLoading(true);
      setError("");
      setUnsupportedMessage("");
      setPreviewKind("");
      setPreviewUrl("");
      setTextContent("");
      setDocxHtml("");
      setSheets([]);
      setActiveSheet(0);
      setSlides([]);
      setZipEntries([]);

      try {
        const res = await secureFetch(`/api/documents/${documentItem.id}/preview`);
        if (res.status === 415) {
          const data = await res.json().catch(() => ({}));
          if (active) {
            setUnsupportedMessage(
              data.message || "In-app preview is unavailable for this file format."
            );
          }
          return;
        }
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.message || "Unable to preview this document.");
        }

        const rawContentType = (res.headers.get("Content-Type") || documentItem.mimeType || "").toLowerCase();
        const mimeType = rawContentType.split(";")[0].trim();
        const blob = await res.blob();
        if (!active) return;

        if (mimeType === "text/plain") {
          const text = await blob.text();
          if (active) {
            setPreviewKind("text");
            setTextContent(text);
          }
        } else if (mimeType.startsWith("image/")) {
          objectUrl = URL.createObjectURL(blob);
          setPreviewKind("image");
          setPreviewUrl(objectUrl);
        } else if (mimeType === "application/pdf") {
          objectUrl = URL.createObjectURL(blob);
          setPreviewKind("pdf");
          setPreviewUrl(objectUrl);
        } else if (mimeType === DOCX_MIME) {
          const arrayBuffer = await blob.arrayBuffer();
          const result = await mammoth.convertToHtml({ arrayBuffer });
          if (active) {
            setPreviewKind("docx");
            setDocxHtml(DOMPurify.sanitize(result.value || "<p>(Empty document)</p>"));
          }
        } else if (mimeType === XLSX_MIME || mimeType === XLS_MIME || mimeType === CSV_MIME) {
          const arrayBuffer = await blob.arrayBuffer();
          const workbook = XLSX.read(arrayBuffer, { type: "array" });
          const parsedSheets = workbook.SheetNames.map((name) => ({
            name,
            rows: XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: "" }),
          }));
          if (active) {
            setPreviewKind("sheet");
            setSheets(parsedSheets);
          }
        } else if (mimeType === PPTX_MIME) {
          const arrayBuffer = await blob.arrayBuffer();
          const parsedSlides = await parsePptxSlides(arrayBuffer);
          if (active) {
            setPreviewKind("pptx");
            setSlides(parsedSlides);
          }
        } else if (ZIP_MIMES.has(mimeType)) {
          const arrayBuffer = await blob.arrayBuffer();
          const entries = await parseZipEntries(arrayBuffer);
          if (active) {
            setPreviewKind("zip");
            setZipEntries(entries);
          }
        } else {
          setUnsupportedMessage("In-app preview is unavailable for this file format.");
        }
      } catch (err) {
        if (active) setError(err.message || "Failed to load document preview.");
      } finally {
        if (active) setLoading(false);
      }
    };

    loadPreview();

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [documentItem]);

  if (!documentItem) return null;

  const currentSheet = sheets[activeSheet];

  return createPortal(
    <div
      className="sharing-modal-overlay"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="sharing-modal preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Document Preview"
      >
        <div className="sharing-modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Eye size={20} style={{ color: "#2563eb", flexShrink: 0 }} />
            <div>
              <h2>{documentItem.originalName}</h2>
              <p>{documentItem.mimeType} &bull; Encrypted In-App Preview</p>
            </div>
          </div>
          <button className="sharing-close" type="button" onClick={onClose} aria-label="Close preview">
            <X size={19} />
          </button>
        </div>

        <div className="sharing-modal-body preview-body">
          {loading ? (
            <div className="preview-state">
              <Loader2 size={28} className="docs-spinner" />
              <p>Decrypting and verifying SHA-256 integrity...</p>
            </div>
          ) : error ? (
            <div className="sharing-alert error" role="alert">
              <AlertCircle size={17} /> {error}
            </div>
          ) : unsupportedMessage ? (
            <div className="preview-unsupported">
              <FileWarning size={36} />
              <h3>In-app preview unavailable</h3>
              <p>{unsupportedMessage}</p>
            </div>
          ) : previewKind === "text" ? (
            <pre className="preview-text">{textContent}</pre>
          ) : previewKind === "image" ? (
            <div className="preview-image-wrap">
              <img src={previewUrl} alt={documentItem.originalName} className="preview-image" />
            </div>
          ) : previewKind === "pdf" ? (
            <iframe title={documentItem.originalName} src={previewUrl} className="preview-frame" />
          ) : previewKind === "docx" ? (
            <div
              className="preview-docx"
              dangerouslySetInnerHTML={{ __html: docxHtml }}
            />
          ) : previewKind === "sheet" ? (
            <div className="preview-sheet-wrap">
              <div className="preview-sheet-tabs">
                {sheets.map((s, idx) => (
                  <button
                    key={s.name}
                    type="button"
                    className={`preview-sheet-tab ${idx === activeSheet ? "active" : ""}`}
                    onClick={() => setActiveSheet(idx)}
                  >
                    <FileSpreadsheet size={14} /> {s.name}
                  </button>
                ))}
              </div>
              <div className="preview-sheet-table-wrap">
                {!currentSheet || currentSheet.rows.length === 0 ? (
                  <p className="preview-empty-note">This worksheet is empty.</p>
                ) : (
                  <table className="preview-sheet-table">
                    <tbody>
                      {currentSheet.rows.slice(0, 200).map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            rIdx === 0 ? <th key={cIdx}>{String(cell)}</th> : <td key={cIdx}>{String(cell)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          ) : previewKind === "pptx" ? (
            <div className="preview-slides">
              {slides.length === 0 ? (
                <p className="preview-empty-note">No slide text content found in this presentation.</p>
              ) : (
                slides.map((slide) => (
                  <article key={slide.number} className="preview-slide-card">
                    <div className="preview-slide-badge">
                      <Presentation size={14} /> Slide {slide.number}
                    </div>
                    <h3>{slide.title}</h3>
                    {slide.lines.length > 0 && (
                      <ul>
                        {slide.lines.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ul>
                    )}
                  </article>
                ))
              )}
            </div>
          ) : previewKind === "zip" ? (
            <div className="preview-sheet-wrap">
              <div className="preview-slide-badge" style={{ marginBottom: 10 }}>
                <FolderArchive size={14} /> Archive Contents ({zipEntries.length} items)
              </div>
              <div className="preview-sheet-table-wrap">
                <table className="preview-sheet-table">
                  <thead>
                    <tr>
                      <th>Entry Path</th>
                      <th>Type</th>
                      <th>Uncompressed Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {zipEntries.map((entry) => (
                      <tr key={entry.name}>
                        <td>{entry.name}</td>
                        <td>{entry.dir ? "Folder" : "File"}</td>
                        <td>{entry.dir || entry.size == null ? "—" : `${entry.size} B`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>

        <div className="sharing-modal-footer">
          {canDownload && onDownload && (
            <button
              type="button"
              className="sharing-button primary"
              onClick={() => onDownload(documentItem)}
            >
              <Download size={15} /> Download
            </button>
          )}
          {canUpdate && onOpenUpdate && (
            <button
              type="button"
              className="sharing-button secondary"
              onClick={() => {
                onClose();
                onOpenUpdate(documentItem);
              }}
            >
              <FileUp size={15} /> Update / Replace
            </button>
          )}
          <button type="button" className="sharing-button secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
