/**
 * Office-format artifacts (#82): Excel workbooks and PowerPoint decks built in the host,
 * where the libraries live, from JSON the model writes. `exec` has no npm imports, so these
 * are tools rather than code the model writes.
 */
import type { Workspace } from "@cloudflare/computer";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import PptxGenJS from "pptxgenjs";
import * as XLSX from "xlsx";

type Cell = string | number | boolean | null;

function inWorkspace(path: string, ext: string): string {
  if (!path.startsWith("/workspace/") || path.includes("..")) throw new Error("path must be under /workspace/");
  if (!path.toLowerCase().endsWith(ext)) throw new Error(`path must end with ${ext}`);
  return path;
}

async function ensureDir(workspace: Workspace, path: string) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  if (dir) await workspace.fs.mkdir(dir, { recursive: true });
}

export function createOfficeTools(workspace: Workspace): ToolRegistration[] {
  const writeXlsx: ToolRegistration = {
    name: "write_xlsx",
    description:
      "Write an Excel workbook (.xlsx) to /workspace. Each sheet is a header row plus data rows. Use it for tables people will " +
      "open in Excel; also write a CSV when the data should be machine-readable. Add a 'Sources' sheet citing provenance call_ids.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "e.g. /workspace/users_by_ic.xlsx" },
        sheets: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Sheet name, at most 31 characters" },
              header: { type: "array", items: { type: "string" } },
              rows: { type: "array", items: { type: "array", items: {} } },
              column_widths: { type: "array", items: { type: "number" }, description: "Optional widths in characters" }
            },
            required: ["name", "header", "rows"]
          }
        }
      },
      required: ["path", "sheets"]
    } as never,
    replay: "safe",
    async execute(args) {
      const { path, sheets } = args as {
        path: string;
        sheets: { name: string; header: string[]; rows: Cell[][]; column_widths?: number[] }[];
      };
      const target = inWorkspace(path, ".xlsx");
      const wb = XLSX.utils.book_new();
      for (const sheet of sheets) {
        const ws = XLSX.utils.aoa_to_sheet([sheet.header, ...sheet.rows]);
        ws["!cols"] = (sheet.column_widths ?? sheet.header.map((h) => Math.min(Math.max(h.length + 2, 10), 60))).map(
          (wch) => ({ wch })
        );
        ws["!freeze"] = { xSplit: 0, ySplit: 1 };
        XLSX.utils.book_append_sheet(wb, ws, sheet.name.slice(0, 31));
      }
      const bytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
      await ensureDir(workspace, target);
      await workspace.fs.writeFile(target, bytes);
      const rows = sheets.reduce((n, s) => n + s.rows.length, 0);
      return { output: [{ type: "text", text: `Wrote ${target}: ${sheets.length} sheet(s), ${rows} rows, ${bytes.length} bytes.` }] };
    }
  };

  const writePptx: ToolRegistration = {
    name: "write_pptx",
    description:
      "Write a PowerPoint deck (.pptx) to /workspace. Each slide has a title and any of: bullets, a table, a chart " +
      "(bar, line or pie, editable in PowerPoint), speaker notes. Keep slides sparse: one point per slide, numbers with sources " +
      "in the notes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "e.g. /workspace/briefing.pptx" },
        title: { type: "string", description: "Deck title (title slide)" },
        subtitle: { type: "string" },
        slides: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              bullets: { type: "array", items: { type: "string" } },
              table: {
                type: "object",
                properties: {
                  header: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: {} } }
                },
                required: ["header", "rows"]
              },
              chart: {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["bar", "line", "pie"] },
                  labels: { type: "array", items: { type: "string" } },
                  series: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { name: { type: "string" }, values: { type: "array", items: { type: "number" } } },
                      required: ["name", "values"]
                    }
                  }
                },
                required: ["type", "labels", "series"]
              },
              notes: { type: "string" }
            },
            required: ["title"]
          }
        }
      },
      required: ["path", "slides"]
    } as never,
    replay: "safe",
    async execute(args) {
      const { path, title, subtitle, slides } = args as {
        path: string;
        title?: string;
        subtitle?: string;
        slides: {
          title: string;
          bullets?: string[];
          table?: { header: string[]; rows: Cell[][] };
          chart?: { type: "bar" | "line" | "pie"; labels: string[]; series: { name: string; values: number[] }[] };
          notes?: string;
        }[];
      };
      const target = inWorkspace(path, ".pptx");
      const pptx = new PptxGenJS();
      pptx.layout = "LAYOUT_WIDE";
      const font = "Arial";
      if (title) {
        const s = pptx.addSlide();
        s.addText(title, { x: 0.6, y: 2.4, w: 12, h: 1.2, fontSize: 36, bold: true, fontFace: font, color: "1F2937" });
        if (subtitle) s.addText(subtitle, { x: 0.6, y: 3.6, w: 12, h: 0.8, fontSize: 18, fontFace: font, color: "6B7280" });
      }
      for (const spec of slides) {
        const s = pptx.addSlide();
        s.addText(spec.title, { x: 0.5, y: 0.3, w: 12.3, h: 0.8, fontSize: 26, bold: true, fontFace: font, color: "1F2937" });
        let y = 1.3;
        const body = spec.table || spec.chart;
        if (spec.bullets?.length) {
          const h = body ? 1.6 : 5.5;
          s.addText(
            spec.bullets.map((text) => ({ text, options: { bullet: true } })),
            { x: 0.6, y, w: 12, h, fontSize: 18, fontFace: font, color: "374151", valign: "top" }
          );
          y += h + 0.1;
        }
        if (spec.table) {
          const rows = [
            spec.table.header.map((text) => ({ text, options: { bold: true, fill: { color: "E5E7EB" } } })),
            ...spec.table.rows.map((r) => r.map((c) => ({ text: c === null ? "" : String(c) })))
          ];
          s.addTable(rows, { x: 0.6, y, w: 12, fontSize: 12, fontFace: font, border: { type: "solid", color: "D1D5DB", pt: 0.5 }, autoPage: true });
        } else if (spec.chart) {
          s.addChart(
            spec.chart.type as PptxGenJS.CHART_NAME,
            spec.chart.series.map((sr) => ({ name: sr.name, labels: spec.chart!.labels, values: sr.values })),
            { x: 0.6, y, w: 12, h: 7.2 - y, showLegend: spec.chart.series.length > 1, legendPos: "b", catAxisLabelFontSize: 11, valAxisLabelFontSize: 11 }
          );
        }
        if (spec.notes) s.addNotes(spec.notes);
      }
      const bytes = (await pptx.write({ outputType: "uint8array" })) as Uint8Array;
      await ensureDir(workspace, target);
      await workspace.fs.writeFile(target, bytes);
      return { output: [{ type: "text", text: `Wrote ${target}: ${slides.length + (title ? 1 : 0)} slides, ${bytes.length} bytes.` }] };
    }
  };

  return [writeXlsx, writePptx];
}
