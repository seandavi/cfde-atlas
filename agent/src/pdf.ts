/**
 * render_pdf (#82): print a workspace HTML report to PDF with Cloudflare Browser Rendering.
 * The page renders with network access blocked (`setOfflineMode`), like the sandboxed preview.
 */
import type { Workspace } from "@cloudflare/computer";
import puppeteer from "@cloudflare/puppeteer";
import type { ToolRegistration } from "@earendil-works/pi-durable";

export function createPdfTool(workspace: Workspace, browser: Fetcher): ToolRegistration {
  return {
    name: "render_pdf",
    description:
      "Print an HTML report in /workspace to PDF (Letter, backgrounds on) for people who need a document to file or email. " +
      "Write the HTML first; use CSS @media print and page-break-inside: avoid on tables and charts.",
    parameters: {
      type: "object",
      properties: {
        html_path: { type: "string", description: "e.g. /workspace/report.html" },
        pdf_path: { type: "string", description: "e.g. /workspace/report.pdf" },
        landscape: { type: "boolean", description: "Default false" }
      },
      required: ["html_path", "pdf_path"]
    } as never,
    replay: "safe",
    async execute(args) {
      const { html_path, pdf_path, landscape = false } = args as { html_path: string; pdf_path: string; landscape?: boolean };
      for (const p of [html_path, pdf_path])
        if (!p.startsWith("/workspace/") || p.includes("..")) throw new Error("paths must be under /workspace/");
      if (!pdf_path.toLowerCase().endsWith(".pdf")) throw new Error("pdf_path must end with .pdf");
      const html = await workspace.fs.readFile(html_path, "utf8");
      const b = await puppeteer.launch(browser);
      try {
        const page = await b.newPage();
        await page.setOfflineMode(true);
        await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
        const pdf = await page.pdf({
          format: "letter",
          landscape,
          printBackground: true,
          margin: { top: "0.6in", bottom: "0.6in", left: "0.6in", right: "0.6in" }
        });
        const dir = pdf_path.slice(0, pdf_path.lastIndexOf("/"));
        if (dir) await workspace.fs.mkdir(dir, { recursive: true });
        await workspace.fs.writeFile(pdf_path, new Uint8Array(pdf));
        return { output: [{ type: "text", text: `Wrote ${pdf_path} (${pdf.byteLength} bytes) from ${html_path}.` }] };
      } finally {
        await b.close();
      }
    }
  };
}
