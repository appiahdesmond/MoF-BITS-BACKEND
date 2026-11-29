// Annual Work Plan report in the Ministry's template layout (Excel and A3-landscape PDF),
// generated from the Work Plan records: Adopted Objective | Main Outputs / Key Deliverables |
// Means of Verification | Annual Activities | Quarterly Activities Q1–Q4 | Budget by funding
// source and Total. Objective, output and means of verification span their activity rows.
import ExcelJS from "exceljs";
import { finalBasis, isFinal } from "../utils/workPlanStatus.js";
import PDFDocument from "pdfkit";

const STATUS = { Draft: "Draft", PendingReview: "Pending Review", UnderReview: "Under Review", PendingApproval: "Pending Approval", SubmittedToPCMED: "Submitted to PCMED", UnderVerification: "Under Verification", Returned: "Returned for Revision", Verified: "Verified", ReceivedByPCMED: "Received by PCMED", ResubmittedToPCMED: "Resubmitted to PCMED", PCMEDPendingReview: "Pending PCMED Review", PCMEDUnderReview: "Under PCMED Review", PendingUnitHeadDecision: "Pending Unit Head Decision", ReturnedForFurtherReview: "Returned for Further Review", PendingDirectorReview: "Pending Director Review", PendingFinalApproval: "Pending Final Approval", Approved: "Approved" };
const money = (c) => (c ? (c / 100).toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "–");

/** One row per annual activity (an output without activities still gets one row). */
export function templateRows(outputs, objectives, configured) {
  // Costing without a funding source (incomplete drafts) gets its own column so totals reconcile.
  const unassigned = outputs.some((o) => o.activities.some((a) => a.quarters.some((q) => q.items.some((i) => !i.fundingSource))));
  const funds = unassigned ? [...configured, { code: "", label: "Not assigned" }] : configured;
  const groups = [];
  const byObjective = new Map();
  for (const o of outputs) {
    const k = o.objectiveId ?? 0;
    if (!byObjective.has(k)) {
      const obj = objectives.get(o.objectiveId);
      const g = { objective: obj ? `${obj.code} · ${obj.objective}` : "Objective not selected", outputs: [] };
      byObjective.set(k, g);
      groups.push(g);
    }
    const rows = (o.activities.length ? o.activities : [null]).map((a) => {
      const amounts = Object.fromEntries(funds.map((f) => [f.code, 0]));
      const quarters = [1, 2, 3, 4].map(() => []);
      if (a)
        for (const q of a.quarters) {
          const cost = q.items.reduce((s, i) => s + i.amountCents, 0);
          const note = !q.items.length ? (q.noCost ? " (no additional cost)" : " (not costed)") : "";
          quarters[q.quarter - 1].push(`${q.description || "Description required"}${note}`);
          for (const i of q.items) if ((i.fundingSource ?? "") in amounts) amounts[i.fundingSource ?? ""] += i.amountCents;
          void cost;
        }
      return { activity: a ? a.description || "Description required" : "", quarters, amounts, total: Object.values(amounts).reduce((s, v) => s + v, 0) };
    });
    byObjective.get(k).outputs.push({ output: o.output, mov: o.meansOfVerification || "", rows });
  }
  const grand = Object.fromEntries(funds.map((f) => [f.code, 0]));
  for (const g of groups) for (const o of g.outputs) for (const r of o.rows) for (const f of funds) grand[f.code] += r.amounts[f.code];
  return { groups, grand, funds, grandTotal: Object.values(grand).reduce((s, v) => s + v, 0) };
}

const heading = (plan, stageLabel) => `${plan.organization} · Annual Work Plan FY ${plan.year} · ${stageLabel} · ${STATUS[plan.status]}${isFinal(plan.status) ? ` · ${finalBasis(plan.status)}` : " · DRAFT – NOT FINALLY APPROVED"}`;

export async function writeXlsx(res, { plan, stageLabel, outputs, objectives, funds: configured }) {
  const { groups, grand, grandTotal, funds } = templateRows(outputs, objectives, configured);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Annual Work Plan", { pageSetup: { paperSize: 8, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } }); // 8 = A3
  const nf = funds.length;
  const lastCol = 8 + nf + 1;
  ws.addRow([heading(plan, stageLabel)]).font = { bold: true, size: 13 };
  ws.addRow([`Amounts in GH₵ (exact) · generated ${new Date().toLocaleString("en-GB")}`]);
  ws.addRow([]);
  const h1 = ws.addRow(["Adopted Objective", "Main Outputs / Key Deliverables", "Means of Verification", "Annual Activities", "Quarterly Activities", "", "", "", "Budget", ...Array(nf).fill("")]);
  const h2 = ws.addRow(["", "", "", "", "Q1", "Q2", "Q3", "Q4", ...funds.map((f) => f.code || "Not assigned"), "Total"]);
  for (let c = 1; c <= 4; c++) ws.mergeCells(h1.number, c, h2.number, c);
  ws.mergeCells(h1.number, 5, h1.number, 8);
  ws.mergeCells(h1.number, 9, h1.number, lastCol);
  for (const r of [h1, h2])
    r.eachCell({ includeEmpty: true }, (cell) => {
      cell.font = { bold: true, color: { argb: "FF183653" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEDF0F4" } };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } };
    });
  for (const g of groups) {
    const gStart = ws.rowCount + 1;
    for (const o of g.outputs) {
      const oStart = ws.rowCount + 1;
      for (const r of o.rows) {
        const row = ws.addRow([g.objective, o.output, o.mov, r.activity, ...r.quarters.map((list) => list.join("\n\n") || "–"), ...funds.map((f) => r.amounts[f.code] / 100), r.total / 100]);
        row.alignment = { vertical: "top", wrapText: true };
        for (let c = 9; c <= lastCol; c++) row.getCell(c).alignment = { vertical: "top", horizontal: "right" };
        row.getCell(2).font = { bold: true };
        row.getCell(lastCol).font = { bold: true };
        row.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEEF2F7" } };
      }
      if (o.rows.length > 1) {
        ws.mergeCells(oStart, 2, ws.rowCount, 2);
        ws.mergeCells(oStart, 3, ws.rowCount, 3);
      }
    }
    if (ws.rowCount > gStart) ws.mergeCells(gStart, 1, ws.rowCount, 1);
  }
  const total = ws.addRow(["Grand Total", "", "", "", "", "", "", "", ...funds.map((f) => grand[f.code] / 100), grandTotal / 100]);
  ws.mergeCells(total.number, 1, total.number, 8);
  total.font = { bold: true };
  total.eachCell({ includeEmpty: true }, (cell) => (cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCE5EF" } }));
  [24, 30, 26, 32, 28, 28, 28, 28, ...funds.map(() => 16), 18].forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
    if (i >= 8) ws.getColumn(i + 1).numFmt = "#,##0.00;-#,##0.00;–";
  });
  ws.views = [{ state: "frozen", xSplit: 1, ySplit: h2.number }];
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename=annual_work_plan_${plan.year}_${plan.organization.replace(/[^\w-]+/g, "_")}.xlsx`);
  await wb.xlsx.write(res);
  res.end();
}

/** A3 landscape PDF with the same structure; headers repeat on each page. */
export function writePdf(res, { plan, stageLabel, outputs, objectives, funds: configured }) {
  const { groups, grand, grandTotal, funds } = templateRows(outputs, objectives, configured);
  const doc = new PDFDocument({ size: "A3", layout: "landscape", margin: 28, bufferPages: true });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename=annual_work_plan_${plan.year}_${plan.organization.replace(/[^\w-]+/g, "_")}.pdf`);
  doc.pipe(res);
  const base = [200, 240, 200, 260, 220, 220, 220, 220, ...funds.map(() => 125), 140];
  const usable = doc.page.width - 56;
  const scale = usable / base.reduce((s, w) => s + w, 0);
  const W = base.map((w) => w * scale);
  const X = W.reduce((xs, w, i) => [...xs, xs[i] + w], [28]);
  const FS = 7.5;
  const PAD = 4;
  const nf = funds.length;
  const money2 = (c) => money(c);
  const textH = (t, i, bold) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(FS);
    return t ? doc.heightOfString(String(t), { width: W[i] - 2 * PAD, lineGap: 1 }) + 2 * PAD : 2 * PAD + FS;
  };
  const navy = "#183653";
  let y = 0;
  const header = () => {
    doc.font("Helvetica-Bold").fontSize(11).fillColor(navy).text(heading(plan, stageLabel), 28, 24);
    doc.font("Helvetica").fontSize(8).fillColor("#64748B").text("Amounts in GHS (exact; the standard PDF font has no cedi sign)", 28, 40);
    const top = 56;
    const h = 16;
    doc.rect(28, top, usable, 2 * h).fill("#EDF0F4");
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(FS);
    const cellText = (t, x, w, yy, hh) => doc.text(t, x + PAD, yy + (hh - FS) / 2 - 1, { width: w - 2 * PAD, align: "center" });
    ["Adopted Objective", "Main Outputs / Key Deliverables", "Means of Verification", "Annual Activities"].forEach((t, i) => cellText(t, X[i], W[i], top, 2 * h));
    cellText("Quarterly Activities", X[4], W[4] * 4, top, h);
    cellText("Budget", X[8], W.slice(8).reduce((s, w) => s + w, 0), top, h);
    ["Q1", "Q2", "Q3", "Q4", ...funds.map((f) => f.code || "Not assigned"), "Total"].forEach((t, k) => cellText(t, X[4 + k], W[4 + k], top + h, h));
    doc.lineWidth(0.5).strokeColor("#B4C2D2");
    doc.rect(28, top, usable, 2 * h).stroke();
    doc.moveTo(X[4], top + h).lineTo(X[X.length - 1], top + h).stroke();
    for (let i = 1; i < W.length; i++) doc.moveTo(X[i], i === 5 || i === 6 || i === 7 || (i > 8 && i < W.length) ? top + h : top).lineTo(X[i], top + 2 * h).stroke();
    y = top + 2 * h;
  };
  const bottom = doc.page.height - 32;
  header();
  const drawCell = (t, i, top, h, { bold, right, fill } = {}) => {
    if (fill) doc.rect(X[i], top, W[i], h).fill(fill);
    doc.fillColor("#1E293B").font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(FS).text(String(t ?? ""), X[i] + PAD, top + PAD, { width: W[i] - 2 * PAD, align: right ? "right" : "left", lineGap: 1 });
  };
  for (const g of groups) {
    let objShownOnPage = false;
    for (const o of g.outputs) {
      let outShownOnPage = false;
      for (const r of o.rows) {
        const cells = [r.activity, ...r.quarters.map((l) => l.join("\n\n") || "–")];
        let h = Math.max(...cells.map((t, k) => textH(t, 3 + k)), 16);
        if (!outShownOnPage) h = Math.max(h, textH(o.output, 1, true), textH(o.mov, 2));
        if (!objShownOnPage) h = Math.max(h, textH(g.objective, 0));
        if (y + h > bottom) {
          doc.addPage();
          header();
          objShownOnPage = false;
          outShownOnPage = false;
          h = Math.max(h, textH(o.output, 1, true), textH(o.mov, 2), textH(g.objective, 0));
        }
        doc.rect(X[0], y, W[0], h).fill("#EEF2F7");
        if (!objShownOnPage) drawCell(g.objective, 0, y, h);
        if (!outShownOnPage) {
          drawCell(o.output, 1, y, h, { bold: true });
          drawCell(o.mov, 2, y, h);
        }
        cells.forEach((t, k) => drawCell(t, 3 + k, y, h));
        funds.forEach((f, k) => drawCell(money2(r.amounts[f.code]), 8 + k, y, h, { right: true }));
        drawCell(money2(r.total), 8 + nf, y, h, { right: true, bold: true, fill: "#F3F5F7" });
        // Lines: horizontal separators only where a merged group ends.
        doc.lineWidth(0.4).strokeColor("#DCE1E7");
        doc.moveTo(X[3], y + h).lineTo(X[X.length - 1], y + h).stroke();
        for (let i = 0; i <= W.length; i++) doc.moveTo(X[i], y).lineTo(X[i], y + h).stroke();
        objShownOnPage = true;
        outShownOnPage = true;
        y += h;
      }
      doc.lineWidth(0.4).strokeColor("#DCE1E7").moveTo(X[1], y).lineTo(X[3], y).stroke();
    }
    doc.lineWidth(0.8).strokeColor("#B4C2D2").moveTo(X[0], y).lineTo(X[X.length - 1], y).stroke();
  }
  if (y + 20 > bottom) {
    doc.addPage();
    header();
  }
  doc.rect(X[0], y, usable, 20).fill("#DCE5EF");
  doc.fillColor(navy).font("Helvetica-Bold").fontSize(FS + 0.5).text("Grand Total", X[0] + PAD, y + 6, { width: X[8] - X[0] - 2 * PAD });
  funds.forEach((f, k) => doc.text(money2(grand[f.code]), X[8 + k] + PAD, y + 6, { width: W[8 + k] - 2 * PAD, align: "right" }));
  doc.text(money2(grandTotal), X[8 + nf] + PAD, y + 6, { width: W[8 + nf] - 2 * PAD, align: "right" });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    doc.font("Helvetica").fontSize(7).fillColor("#64748B").text(`Page ${i + 1} of ${range.count}`, 28, doc.page.height - 22, { width: usable, align: "right", lineBreak: false });
  }
  doc.end();
}
