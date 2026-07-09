import React, { useState, useRef, useCallback } from "react";

/* ============================================================
   Sanitas Trösch Offerten-Tool
   Swiss Industrial: Navy / Brass / Off-white, Archivo + Inter
   ============================================================ */

const FONT_LINK_ID = "st-offerten-fonts";
function ensureFonts() {
  if (typeof document === "undefined") return;
  if (document.getElementById(FONT_LINK_ID)) return;
  const link = document.createElement("link");
  link.id = FONT_LINK_ID;
  link.rel = "stylesheet";
  link.href =
    "https://fonts.googleapis.com/css2?family=Archivo:wght@500;600;700;800&family=Archivo+Expanded:wght@700;800&family=Inter:wght@400;500;600&display=swap";
  document.head.appendChild(link);
}

const COLORS = {
  navy: "#101F2B",
  navyDeep: "#0A151E",
  brass: "#B98A4E",
  brassLight: "#D4AB76",
  off: "#F4F1EA",
  offDeep: "#E9E4D8",
  line: "#D8D2C2",
  ok: "#3E6B4F",
  warn: "#A1432A",
};

const MWST = 0.081;

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function chf(n) {
  const v = Number(n) || 0;
  return v.toLocaleString("de-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function emptyRow() {
  return {
    id: uid(),
    stNr: "",
    sgvsbNr: "",
    bezeichnung: "",
    menge: 1,
    preis: 0,
    konkurrenzPreis: "",
    bildUrl: "",
  };
}

/* ---------------- CDN script loader (pdf.js + jsPDF) ---------------- */
const scriptCache = {};
function loadScript(src) {
  if (scriptCache[src]) return scriptCache[src];
  scriptCache[src] = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Konnte Skript nicht laden: " + src));
    document.body.appendChild(s);
  });
  return scriptCache[src];
}

async function ensurePdfJs() {
  await loadScript("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.0.379/pdf.min.js");
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.0.379/pdf.worker.min.js";
  }
  return window.pdfjsLib;
}

async function ensureJsPdf() {
  await loadScript("https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js");
  return window.jspdf;
}

/* ---------------- CSV helpers ---------------- */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else {
      if (c === '"') inQuotes = true;
      else if (c === "," || c === ";") {
        row.push(field);
        field = "";
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (c === "\r") {
        // skip
      } else {
        field += c;
      }
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function detectDelimiterAndSplit(text) {
  // crude delimiter sniff: prefer ; if more semicolons than commas in first line
  const firstLine = text.split("\n")[0] || "";
  const semi = (firstLine.match(/;/g) || []).length;
  const comma = (firstLine.match(/,/g) || []).length;
  return parseCsv(text);
}

function toCsv(rows, headers) {
  const esc = (v) => {
    const s = String(v ?? "");
    if (/[",;\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = [headers.join(";")];
  rows.forEach((r) => lines.push(r.map(esc).join(";")));
  return lines.join("\n");
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ---------------- Parsing of competitor text (PDF/CSV) into rows ---------------- */
/* Sabag/Richner-style block, e.g.:
   99
   Kaldewei
   Eckduschenwanne Arrondo
   Artikel-Nr.: 141320
   Ausführung: 183
   ...
   ab CHF 1'170.00
   inkl. MWST CHF 1'264.75
*/
function parseCompetitorText(text) {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const rows = [];
  let current = null;

  const pushCurrent = () => {
    if (current && (current.sgvsbNr || current.bezeichnung)) {
      rows.push(current);
    }
    current = null;
  };

  const priceRe = /CHF\s*([\d'.,]+)/i;
  const artRe = /Artikel-?Nr\.?:?\s*([A-Za-z0-9.\-\/]+)/i;
  const mengeRe = /^(\d+)\s*(St(ü|u)ck|Stk|x)?$/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const artMatch = line.match(artRe);
    if (artMatch) {
      // starting a new article record; backfill brand/title from preceding lines if available
      pushCurrent();
      current = {
        id: uid(),
        sgvsbNr: artMatch[1],
        stNr: "",
        bezeichnung: "",
        menge: 1,
        konkurrenzPreis: "",
        preis: 0,
        bildUrl: "",
      };
      // look back up to 3 lines for brand + product name (skip pure numbers / qty lines)
      const context = [];
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        const l = lines[j];
        if (mengeRe.test(l)) continue;
        if (/^Artikel-?Nr/i.test(l)) continue;
        context.unshift(l);
      }
      current.bezeichnung = context.join(" ").trim();
      continue;
    }

    if (!current) continue;

    if (/^Ausführung:/i.test(line)) {
      current.bezeichnung += (current.bezeichnung ? " – " : "") + line;
      continue;
    }

    const priceMatch = line.match(priceRe);
    if (priceMatch && /inkl\.?\s*MWST/i.test(line)) {
      // prefer this as the gross price; keep as competitor price reference
      current.konkurrenzPreis = priceMatch[1].replace(/'/g, "").replace(",", ".");
      continue;
    }
    if (priceMatch && !current.konkurrenzPreis) {
      current.konkurrenzPreis = priceMatch[1].replace(/'/g, "").replace(",", ".");
      continue;
    }

    const mengeMatch = line.match(mengeRe);
    if (mengeMatch) {
      current.menge = Number(mengeMatch[1]) || 1;
      continue;
    }
  }
  pushCurrent();
  return rows;
}

/* ---------------- Main Component ---------------- */
export default function App() {
  ensureFonts();

  const [rows, setRows] = useState([emptyRow()]);
  const [mapping, setMapping] = useState({}); // sgvsbNr -> stNr
  const [mappingCount, setMappingCount] = useState(0);
  const [mappingName, setMappingName] = useState("");
  const [kunde, setKunde] = useState({ firma: "", ansprechpartner: "", adresse: "", offerteNr: "" });
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const mappingInputRef = useRef(null);
  const competitorPdfInputRef = useRef(null);
  const competitorCsvInputRef = useRef(null);
  const imageInputRefs = useRef({});

  const setStatusTemp = (msg, ms = 4000) => {
    setStatus(msg);
    if (ms) window.setTimeout(() => setStatus((s) => (s === msg ? "" : s)), ms);
  };

  /* ---------- row operations ---------- */
  const addRow = () => setRows((r) => [...r, emptyRow()]);

  const removeRow = (id) =>
    setRows((r) => (r.length > 1 ? r.filter((row) => row.id !== id) : r));

  const updateRow = (id, field, value) =>
    setRows((r) => r.map((row) => (row.id === id ? { ...row, [field]: value } : row)));

  const applyMappingToRow = (row) => {
    if (row.sgvsbNr && mapping[row.sgvsbNr]) {
      return { ...row, stNr: mapping[row.sgvsbNr] };
    }
    return row;
  };

  const reapplyMappingAll = () => {
    setRows((r) => r.map(applyMappingToRow));
    setStatusTemp("Mapping auf alle Zeilen angewendet.");
  };

  /* ---------- Mapping CSV upload ---------- */
  const handleMappingUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const text = await file.text();
      const table = detectDelimiterAndSplit(text);
      if (!table.length) throw new Error("Leere Datei");

      const header = table[0].map((h) => h.trim().toLowerCase());
      let sgvsbIdx = header.findIndex((h) => h.includes("sgvsb"));
      let stIdx = header.findIndex((h) => h.includes("st") || h.includes("trösch") || h.includes("troesch"));

      let dataRows = table.slice(1);
      if (sgvsbIdx === -1 || stIdx === -1) {
        // no recognizable header — assume col0=SGVSB, col1=ST-Nr
        sgvsbIdx = 0;
        stIdx = 1;
        dataRows = table;
      }

      const newMapping = {};
      let count = 0;
      dataRows.forEach((r) => {
        const sg = (r[sgvsbIdx] || "").trim();
        const st = (r[stIdx] || "").trim();
        if (sg && st) {
          newMapping[sg] = st;
          count++;
        }
      });

      setMapping(newMapping);
      setMappingCount(count);
      setMappingName(file.name);
      setRows((r) => r.map((row) => applyMappingToRowWith(row, newMapping)));
      setStatusTemp(`Mapping geladen: ${count} Zuordnungen aus "${file.name}".`);
    } catch (err) {
      setStatusTemp("Fehler beim Lesen der Mapping-Datei: " + err.message);
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  function applyMappingToRowWith(row, map) {
    if (row.sgvsbNr && map[row.sgvsbNr]) {
      return { ...row, stNr: map[row.sgvsbNr] };
    }
    return row;
  }

  /* ---------- Competitor import: CSV ---------- */
  const handleCompetitorCsv = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const text = await file.text();
      const table = detectDelimiterAndSplit(text);
      if (!table.length) throw new Error("Leere Datei");

      const header = table[0].map((h) => h.trim().toLowerCase());
      const idx = {
        sgvsb: header.findIndex((h) => h.includes("sgvsb") || h.includes("artikel")),
        bez: header.findIndex((h) => h.includes("bezeichnung") || h.includes("beschreibung") || h.includes("artikel-text")),
        menge: header.findIndex((h) => h.includes("menge") || h.includes("anzahl") || h.includes("stk")),
        preis: header.findIndex((h) => h.includes("preis") || h.includes("chf")),
      };

      const hasHeader = idx.sgvsb !== -1;
      const dataRows = hasHeader ? table.slice(1) : table;

      const imported = dataRows
        .map((r) => {
          const sgvsbNr = hasHeader ? (r[idx.sgvsb] || "").trim() : (r[0] || "").trim();
          const bezeichnung = hasHeader ? (r[idx.bez] || "").trim() : (r[1] || "").trim();
          const mengeRaw = hasHeader ? r[idx.menge] : r[2];
          const preisRaw = hasHeader ? r[idx.preis] : r[3];
          if (!sgvsbNr && !bezeichnung) return null;
          const row = {
            ...emptyRow(),
            sgvsbNr,
            bezeichnung,
            menge: Number(String(mengeRaw || "1").replace(",", ".")) || 1,
            konkurrenzPreis: String(preisRaw || "").replace(/'/g, "").replace(",", "."),
          };
          return applyMappingToRowWith(row, mapping);
        })
        .filter(Boolean);

      if (!imported.length) throw new Error("Keine verwertbaren Zeilen gefunden.");

      setRows((r) => {
        const base = r.length === 1 && !r[0].sgvsbNr && !r[0].bezeichnung ? [] : r;
        return [...base, ...imported];
      });
      setStatusTemp(`${imported.length} Positionen aus "${file.name}" importiert.`);
    } catch (err) {
      setStatusTemp("Fehler beim CSV-Import: " + err.message);
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  /* ---------- Competitor import: PDF ---------- */
  const handleCompetitorPdf = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      setStatusTemp("PDF wird gelesen…", 0);
      const pdfjsLib = await ensurePdfJs();
      const buf = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buf }).promise;

      let fullText = "";
      for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        // reconstruct rough line breaks using y-position
        let lastY = null;
        let lineBuf = [];
        const lines = [];
        content.items.forEach((item) => {
          const y = item.transform[5];
          if (lastY !== null && Math.abs(y - lastY) > 2) {
            lines.push(lineBuf.join(" "));
            lineBuf = [];
          }
          lineBuf.push(item.str);
          lastY = y;
        });
        if (lineBuf.length) lines.push(lineBuf.join(" "));
        fullText += lines.join("\n") + "\n";
      }

      const imported = parseCompetitorText(fullText).map((row) =>
        applyMappingToRowWith(row, mapping)
      );

      if (!imported.length) {
        throw new Error(
          "Keine Positionen erkannt. Prüfe, ob das PDF Text enthält (kein gescanntes Bild)."
        );
      }

      setRows((r) => {
        const base = r.length === 1 && !r[0].sgvsbNr && !r[0].bezeichnung ? [] : r;
        return [...base, ...imported];
      });
      setStatusTemp(`${imported.length} Positionen aus "${file.name}" importiert.`);
    } catch (err) {
      setStatusTemp("Fehler beim PDF-Import: " + err.message, 6000);
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  /* ---------- Image upload per row ---------- */
  const handleImageUpload = (id, e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => updateRow(id, "bildUrl", reader.result);
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  /* ---------- Totals ---------- */
  const totals = rows.reduce(
    (acc, r) => {
      const sum = (Number(r.menge) || 0) * (Number(r.preis) || 0);
      acc.netto += sum;
      const konk = r.konkurrenzPreis !== "" ? (Number(r.menge) || 0) * (Number(r.konkurrenzPreis) || 0) : null;
      if (konk !== null) acc.konkurrenz += konk;
      return acc;
    },
    { netto: 0, konkurrenz: 0 }
  );
  const mwstBetrag = totals.netto * MWST;
  const totalBrutto = totals.netto + mwstBetrag;
  const differenz = totals.konkurrenz - totals.netto;

  /* ---------- Export CSV ---------- */
  const exportCsv = () => {
    const headers = [
      "ST-Nr.",
      "SGVSB-Nr.",
      "Bezeichnung",
      "Menge",
      "Preis CHF",
      "Konkurrenzpreis CHF",
      "Summe CHF",
    ];
    const dataRows = rows.map((r) => [
      r.stNr,
      r.sgvsbNr,
      r.bezeichnung,
      r.menge,
      chf(r.preis),
      r.konkurrenzPreis !== "" ? chf(r.konkurrenzPreis) : "",
      chf((Number(r.menge) || 0) * (Number(r.preis) || 0)),
    ]);
    const csv = toCsv(dataRows, headers);
    const fname = `Offerte_${kunde.offerteNr || "Entwurf"}.csv`;
    downloadBlob(csv, fname, "text/csv;charset=utf-8");
    setStatusTemp("CSV exportiert.");
  };

  /* ---------- Export PDF ---------- */
  const exportPdf = async () => {
    setBusy(true);
    try {
      const { jsPDF } = await ensureJsPdf();
      const doc = new jsPDF({ unit: "mm", format: "a4" });
      const navy = [16, 31, 43];
      const brass = [185, 138, 78];
      const pageWidth = 210;
      let y = 20;

      doc.setFillColor(...navy);
      doc.rect(0, 0, pageWidth, 28, "F");
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(18);
      doc.text("Sanitas Trösch — Offerte", 14, 17);
      doc.setDrawColor(...brass);
      doc.setLineWidth(1);
      doc.line(14, 22, pageWidth - 14, 22);

      y = 38;
      doc.setTextColor(20, 20, 20);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      if (kunde.offerteNr) {
        doc.text(`Offerte-Nr.: ${kunde.offerteNr}`, 14, y);
        y += 6;
      }
      if (kunde.firma) {
        doc.text(`Firma: ${kunde.firma}`, 14, y);
        y += 6;
      }
      if (kunde.ansprechpartner) {
        doc.text(`Ansprechpartner: ${kunde.ansprechpartner}`, 14, y);
        y += 6;
      }
      if (kunde.adresse) {
        doc.text(`Adresse: ${kunde.adresse}`, 14, y);
        y += 6;
      }
      doc.text(`Datum: ${new Date().toLocaleDateString("de-CH")}`, 14, y);
      y += 10;

      // table header
      const colX = { st: 14, sgvsb: 44, bez: 74, menge: 132, preis: 148, sum: 172 };
      doc.setFillColor(...navy);
      doc.rect(14, y - 5, pageWidth - 28, 7, "F");
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(8);
      doc.text("ST-Nr.", colX.st, y);
      doc.text("SGVSB-Nr.", colX.sgvsb, y);
      doc.text("Bezeichnung", colX.bez, y);
      doc.text("Menge", colX.menge, y);
      doc.text("Preis", colX.preis, y);
      doc.text("Summe", colX.sum, y);
      y += 7;

      doc.setTextColor(20, 20, 20);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8);

      rows.forEach((r, i) => {
        if (y > 270) {
          doc.addPage();
          y = 20;
        }
        if (i % 2 === 0) {
          doc.setFillColor(244, 241, 234);
          doc.rect(14, y - 4.5, pageWidth - 28, 6.5, "F");
        }
        const bezLines = doc.splitTextToSize(r.bezeichnung || "", 56);
        doc.text(r.stNr || "-", colX.st, y);
        doc.text(r.sgvsbNr || "-", colX.sgvsb, y);
        doc.text(bezLines[0] || "-", colX.bez, y);
        doc.text(String(r.menge), colX.menge, y);
        doc.text(chf(r.preis), colX.preis, y);
        doc.text(chf((Number(r.menge) || 0) * (Number(r.preis) || 0)), colX.sum, y);
        y += 6.5;
        if (bezLines.length > 1) {
          doc.text(bezLines.slice(1).join(" "), colX.bez, y);
          y += 5;
        }
      });

      y += 6;
      doc.setDrawColor(...brass);
      doc.setLineWidth(0.5);
      doc.line(120, y - 4, pageWidth - 14, y - 4);

      doc.setFont("helvetica", "normal");
      doc.text("Netto CHF", 120, y);
      doc.text(chf(totals.netto), 172, y);
      y += 6;
      doc.text(`MWST ${(MWST * 100).toFixed(1)}% CHF`, 120, y);
      doc.text(chf(mwstBetrag), 172, y);
      y += 6;
      doc.setFont("helvetica", "bold");
      doc.text("Total CHF", 120, y);
      doc.text(chf(totalBrutto), 172, y);

      const fname = `Offerte_${kunde.offerteNr || "Entwurf"}.pdf`;
      doc.save(fname);
      setStatusTemp("PDF exportiert.");
    } catch (err) {
      setStatusTemp("Fehler beim PDF-Export: " + err.message);
    } finally {
      setBusy(false);
    }
  };

  /* ================= RENDER ================= */
  return (
    <div
      style={{
        fontFamily: "'Inter', sans-serif",
        background: COLORS.off,
        minHeight: "100vh",
        color: COLORS.navy,
      }}
    >
      <style>{`
        * { box-sizing: border-box; }
        input, select {
          font-family: 'Inter', sans-serif;
          background: #fff;
          border: 1px solid ${COLORS.line};
          border-radius: 3px;
          padding: 6px 8px;
          font-size: 13px;
          color: ${COLORS.navy};
          width: 100%;
        }
        input:focus, select:focus {
          outline: 2px solid ${COLORS.brass};
          outline-offset: 1px;
          border-color: ${COLORS.brass};
        }
        button { font-family: 'Inter', sans-serif; cursor: pointer; }
        button:focus-visible { outline: 2px solid ${COLORS.brass}; outline-offset: 2px; }
        table { border-collapse: collapse; width: 100%; }
        th { text-align: left; }
        .btn {
          border: none;
          border-radius: 3px;
          padding: 9px 16px;
          font-weight: 600;
          font-size: 13px;
          letter-spacing: 0.02em;
          transition: filter 0.15s;
        }
        .btn:hover { filter: brightness(1.08); }
        .btn-brass { background: ${COLORS.brass}; color: ${COLORS.navyDeep}; }
        .btn-navy { background: ${COLORS.navy}; color: ${COLORS.off}; }
        .btn-ghost {
          background: transparent;
          color: ${COLORS.navy};
          border: 1px solid ${COLORS.line};
        }
        .btn-ghost:hover { background: ${COLORS.offDeep}; }
      `}</style>

      {/* Header */}
      <div
        style={{
          background: COLORS.navy,
          padding: "20px 28px",
          borderBottom: `3px solid ${COLORS.brass}`,
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: 12 }}>
          <span
            style={{
              fontFamily: "'Archivo Expanded', sans-serif",
              fontWeight: 800,
              fontSize: 22,
              color: COLORS.off,
              letterSpacing: "0.01em",
            }}
          >
            SANITAS TRÖSCH
          </span>
          <span style={{ color: COLORS.brass, fontFamily: "'Archivo', sans-serif", fontWeight: 600, fontSize: 14 }}>
            Offerten-Tool
          </span>
        </div>
      </div>

      <div style={{ maxWidth: 1180, margin: "0 auto", padding: "24px 20px 60px" }}>
        {/* Status bar */}
        {status && (
          <div
            style={{
              background: "#fff",
              border: `1px solid ${COLORS.brass}`,
              borderLeft: `4px solid ${COLORS.brass}`,
              padding: "10px 14px",
              fontSize: 13,
              marginBottom: 16,
              borderRadius: 3,
            }}
          >
            {status}
          </div>
        )}

        {/* Kunde / Offerte info */}
        <section
          style={{
            background: "#fff",
            border: `1px solid ${COLORS.line}`,
            borderRadius: 4,
            padding: 20,
            marginBottom: 20,
          }}
        >
          <h2 style={sectionTitleStyle()}>Offerte</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}>
            <Field label="Offerte-Nr.">
              <input value={kunde.offerteNr} onChange={(e) => setKunde({ ...kunde, offerteNr: e.target.value })} placeholder="z.B. 2026-0142" />
            </Field>
            <Field label="Firma">
              <input value={kunde.firma} onChange={(e) => setKunde({ ...kunde, firma: e.target.value })} />
            </Field>
            <Field label="Ansprechpartner">
              <input value={kunde.ansprechpartner} onChange={(e) => setKunde({ ...kunde, ansprechpartner: e.target.value })} />
            </Field>
            <Field label="Adresse">
              <input value={kunde.adresse} onChange={(e) => setKunde({ ...kunde, adresse: e.target.value })} />
            </Field>
          </div>
        </section>

        {/* Mapping upload */}
        <section
          style={{
            background: "#fff",
            border: `1px solid ${COLORS.line}`,
            borderRadius: 4,
            padding: 20,
            marginBottom: 20,
          }}
        >
          <h2 style={sectionTitleStyle()}>SGVSB → ST-Nr. Mapping</h2>
          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            <button className="btn btn-navy" onClick={() => mappingInputRef.current?.click()} disabled={busy}>
              Mapping-CSV hochladen
            </button>
            <input
              ref={mappingInputRef}
              type="file"
              accept=".csv,.txt"
              style={{ display: "none" }}
              onChange={handleMappingUpload}
            />
            {mappingCount > 0 && (
              <span style={{ fontSize: 13, color: COLORS.ok }}>
                ✓ {mappingCount} Zuordnungen aus "{mappingName}"
              </span>
            )}
            {mappingCount === 0 && (
              <span style={{ fontSize: 12, color: "#7a7466" }}>
                Erwartetes Format: Spalten "SGVSB-Nr." und "ST-Nr." (Semikolon- oder Komma-getrennt)
              </span>
            )}
            {mappingCount > 0 && (
              <button className="btn btn-ghost" onClick={reapplyMappingAll} disabled={busy}>
                Erneut auf alle Zeilen anwenden
              </button>
            )}
          </div>
        </section>

        {/* Competitor import */}
        <section
          style={{
            background: "#fff",
            border: `1px solid ${COLORS.line}`,
            borderRadius: 4,
            padding: 20,
            marginBottom: 20,
          }}
        >
          <h2 style={sectionTitleStyle()}>Konkurrenz-Offerte importieren</h2>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <button className="btn btn-brass" onClick={() => competitorPdfInputRef.current?.click()} disabled={busy}>
              Sabag / Richner PDF importieren
            </button>
            <input
              ref={competitorPdfInputRef}
              type="file"
              accept="application/pdf"
              style={{ display: "none" }}
              onChange={handleCompetitorPdf}
            />
            <button className="btn btn-ghost" onClick={() => competitorCsvInputRef.current?.click()} disabled={busy}>
              Konkurrenz-CSV importieren
            </button>
            <input
              ref={competitorCsvInputRef}
              type="file"
              accept=".csv,.txt"
              style={{ display: "none" }}
              onChange={handleCompetitorCsv}
            />
          </div>
          <p style={{ fontSize: 12, color: "#7a7466", marginTop: 10, marginBottom: 0 }}>
            Die "Artikel-Nr." aus Sabag/Richner-Offerten wird als SGVSB-Nummer übernommen. Wenn ein Mapping geladen ist, wird die ST-Nr. automatisch zugeordnet.
          </p>
        </section>

        {/* Rows table */}
        <section
          style={{
            background: "#fff",
            border: `1px solid ${COLORS.line}`,
            borderRadius: 4,
            padding: 20,
            marginBottom: 20,
            overflowX: "auto",
          }}
        >
          <h2 style={sectionTitleStyle()}>Positionen</h2>
          <table>
            <thead>
              <tr style={{ borderBottom: `2px solid ${COLORS.navy}` }}>
                <Th>Bild</Th>
                <Th>ST-Nr.</Th>
                <Th>SGVSB-Nr.</Th>
                <Th style={{ minWidth: 220 }}>Bezeichnung</Th>
                <Th style={{ width: 70 }}>Menge</Th>
                <Th style={{ width: 110 }}>Preis CHF</Th>
                <Th style={{ width: 130 }}>Konkurrenz CHF</Th>
                <Th style={{ width: 110 }}>Summe CHF</Th>
                <Th style={{ width: 36 }}></Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => {
                const summe = (Number(row.menge) || 0) * (Number(row.preis) || 0);
                const konkSumme =
                  row.konkurrenzPreis !== "" ? (Number(row.menge) || 0) * (Number(row.konkurrenzPreis) || 0) : null;
                const diff = konkSumme !== null ? konkSumme - summe : null;
                return (
                  <tr key={row.id} style={{ borderBottom: `1px solid ${COLORS.line}`, background: idx % 2 ? COLORS.off : "#fff" }}>
                    <Td>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        {row.bildUrl ? (
                          <img
                            src={row.bildUrl}
                            alt=""
                            style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 3, border: `1px solid ${COLORS.line}` }}
                          />
                        ) : (
                          <div
                            style={{
                              width: 36,
                              height: 36,
                              borderRadius: 3,
                              border: `1px dashed ${COLORS.line}`,
                              background: COLORS.off,
                            }}
                          />
                        )}
                        <button
                          className="btn-ghost"
                          style={{ fontSize: 11, padding: "4px 6px", border: `1px solid ${COLORS.line}`, borderRadius: 3, background: "#fff" }}
                          onClick={() => imageInputRefs.current[row.id]?.click()}
                        >
                          ⤴
                        </button>
                        <input
                          ref={(el) => (imageInputRefs.current[row.id] = el)}
                          type="file"
                          accept="image/*"
                          style={{ display: "none" }}
                          onChange={(e) => handleImageUpload(row.id, e)}
                        />
                      </div>
                    </Td>
                    <Td>
                      <input value={row.stNr} onChange={(e) => updateRow(row.id, "stNr", e.target.value)} placeholder="1111693.100" />
                    </Td>
                    <Td>
                      <input
                        value={row.sgvsbNr}
                        onChange={(e) => {
                          const v = e.target.value;
                          setRows((rs) =>
                            rs.map((r) => {
                              if (r.id !== row.id) return r;
                              const updated = { ...r, sgvsbNr: v };
                              return mapping[v] ? { ...updated, stNr: mapping[v] } : updated;
                            })
                          );
                        }}
                        placeholder="111111"
                      />
                    </Td>
                    <Td>
                      <input value={row.bezeichnung} onChange={(e) => updateRow(row.id, "bezeichnung", e.target.value)} />
                    </Td>
                    <Td>
                      <input type="number" min="0" value={row.menge} onChange={(e) => updateRow(row.id, "menge", e.target.value)} />
                    </Td>
                    <Td>
                      <input type="number" min="0" step="0.05" value={row.preis} onChange={(e) => updateRow(row.id, "preis", e.target.value)} />
                    </Td>
                    <Td>
                      <input
                        type="number"
                        min="0"
                        step="0.05"
                        value={row.konkurrenzPreis}
                        onChange={(e) => updateRow(row.id, "konkurrenzPreis", e.target.value)}
                        placeholder="optional"
                      />
                    </Td>
                    <Td>
                      <div style={{ fontSize: 13 }}>
                        CHF {chf(summe)}
                        {diff !== null && (
                          <div style={{ fontSize: 11, color: diff >= 0 ? COLORS.ok : COLORS.warn }}>
                            {diff >= 0 ? "−" : "+"} CHF {chf(Math.abs(diff))}
                          </div>
                        )}
                      </div>
                    </Td>
                    <Td>
                      <button
                        onClick={() => removeRow(row.id)}
                        style={{
                          background: "none",
                          border: "none",
                          color: COLORS.warn,
                          fontSize: 16,
                          padding: 0,
                        }}
                        aria-label="Zeile entfernen"
                      >
                        ×
                      </button>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <button className="btn btn-ghost" style={{ marginTop: 14 }} onClick={addRow}>
            + Position hinzufügen
          </button>
        </section>

        {/* Totals */}
        <section
          style={{
            background: COLORS.navy,
            color: COLORS.off,
            borderRadius: 4,
            padding: 20,
            marginBottom: 20,
          }}
        >
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 16 }}>
            <Total label="Netto" value={`CHF ${chf(totals.netto)}`} />
            <Total label={`MWST ${(MWST * 100).toFixed(1)}%`} value={`CHF ${chf(mwstBetrag)}`} />
            <Total label="Total" value={`CHF ${chf(totalBrutto)}`} accent />
          </div>
          {totals.konkurrenz > 0 && (
            <div style={{ marginTop: 14, paddingTop: 14, borderTop: `1px solid rgba(244,241,234,0.2)`, fontSize: 13 }}>
              Konkurrenzsumme: CHF {chf(totals.konkurrenz)} · Differenz zu unserem Netto:{" "}
              <strong style={{ color: differenz >= 0 ? "#7FBF96" : "#E08B6F" }}>
                {differenz >= 0 ? "−" : "+"} CHF {chf(Math.abs(differenz))}
              </strong>
            </div>
          )}
        </section>

        {/* Export */}
        <div style={{ display: "flex", gap: 12 }}>
          <button className="btn btn-brass" onClick={exportPdf} disabled={busy}>
            Als PDF exportieren
          </button>
          <button className="btn btn-navy" onClick={exportCsv} disabled={busy}>
            Als CSV exportieren
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- small presentational helpers ---------------- */
function sectionTitleStyle() {
  return {
    fontFamily: "'Archivo', sans-serif",
    fontWeight: 700,
    fontSize: 15,
    margin: "0 0 14px",
    color: COLORS.navy,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  };
}

function Field({ label, children }) {
  return (
    <label style={{ display: "block", fontSize: 11, color: "#7a7466", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.03em" }}>
      {label}
      <div style={{ marginTop: 4 }}>{children}</div>
    </label>
  );
}

function Th({ children, style }) {
  return (
    <th style={{ padding: "8px 6px", fontSize: 11, textTransform: "uppercase", letterSpacing: "0.03em", color: COLORS.navy, ...style }}>
      {children}
    </th>
  );
}

function Td({ children }) {
  return <td style={{ padding: "6px 6px" }}>{children}</td>;
}

function Total({ label, value, accent }) {
  return (
    <div>
      <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.03em", opacity: 0.7 }}>{label}</div>
      <div
        style={{
          fontFamily: "'Archivo Expanded', sans-serif",
          fontWeight: 800,
          fontSize: 22,
          color: accent ? COLORS.brassLight : COLORS.off,
          marginTop: 2,
        }}
      >
        {value}
      </div>
    </div>
  );
}
