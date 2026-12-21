// Admin page: download chat transcripts for a date range as an Excel file (or CSV). The rows come from
// /livechat-transcripts one archive page at a time; the file is built here in the browser and nothing is stored.

// ---- file writers (no DOM; also loaded by the tests) ----
globalThis.TranscriptFiles = (() => {
  const SHEET_ROWS = 1_000_000; // Excel allows 1,048,576 rows on a sheet
  const CELL_CHARS = 32_767; // and this many characters in a cell
  const encoder = new TextEncoder();

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  function crcUpdate(crc, bytes) {
    for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return crc;
  }

  // Characters XML 1.0 does not allow (control characters, lone surrogates) are dropped: Excel refuses the file otherwise.
  const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
  const xml = (value) => String(value ?? "").slice(0, CELL_CHARS).replace(INVALID_XML, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const attr = (value) => xml(value).replace(/"/g, "&quot;");
  const rowXml = (cells) => `<row>${cells.map((cell) => (cell === "" || cell == null ? "<c/>" : `<c t="inlineStr"><is><t xml:space="preserve">${xml(cell)}</t></is></c>`)).join("")}</row>`;

  // Text pieces -> { crc, size, data (deflated) } without holding the whole sheet as one string.
  async function deflate(pieces) {
    const stream = new CompressionStream("deflate-raw");
    const done = new Response(stream.readable).arrayBuffer();
    const writer = stream.writable.getWriter();
    let crc = 0xffffffff;
    let size = 0;
    for (const piece of pieces) {
      const bytes = encoder.encode(piece);
      crc = crcUpdate(crc, bytes);
      size += bytes.length;
      await writer.write(bytes);
    }
    await writer.close();
    return { crc: (crc ^ 0xffffffff) >>> 0, size, data: new Uint8Array(await done) };
  }

  function* sheetPieces(head, rows) {
    yield `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`;
    yield rowXml(head);
    for (let i = 0; i < rows.length; i += 2000) yield rows.slice(i, i + 2000).map(rowXml).join("");
    yield "</sheetData></worksheet>";
  }

  // A sheet that is too long for Excel continues on the next one: "License 1", "License 1 (2)", ...
  function splitSheets(sheets, limit = SHEET_ROWS) {
    const out = [];
    for (const sheet of sheets) {
      const parts = Math.max(1, Math.ceil(sheet.rows.length / limit));
      for (let part = 0; part < parts; part += 1) {
        out.push({ name: (part ? `${sheet.name} (${part + 1})` : sheet.name).replace(/[\\/?*[\]:]/g, " ").slice(0, 31), head: sheet.head, rows: sheet.rows.slice(part * limit, (part + 1) * limit) });
      }
    }
    return out;
  }

  // sheets: [{ name, head: [..], rows: [[..], ..] }] -> Blob of an .xlsx workbook (text cells only).
  async function xlsx(sheets, { sheetRows = SHEET_ROWS } = {}) {
    const list = splitSheets(sheets, sheetRows);
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const pkg = "http://schemas.openxmlformats.org/package/2006";
    const head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
    const files = [
      ["[Content_Types].xml", [`${head}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`]],
      ["_rels/.rels", [`${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`]],
      ["xl/workbook.xml", [`${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${list.map((sheet, i) => `<sheet name="${attr(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`]],
      ["xl/_rels/workbook.xml.rels", [`${head}<Relationships xmlns="${pkg}/relationships">${list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`]],
      ...list.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetPieces(sheet.head, sheet.rows)]),
    ];

    const parts = [];
    const central = [];
    let offset = 0;
    for (const [name, pieces] of files) {
      const nameBytes = encoder.encode(name);
      const { crc, size, data } = await deflate(pieces);
      const fields = (view, at) => { // the part both headers share: flags (UTF-8 names), deflate, a fixed date, crc, sizes
        view.setUint16(at, 0x0800, true); view.setUint16(at + 2, 8, true); view.setUint16(at + 4, 0, true); view.setUint16(at + 6, 0x21, true);
        view.setUint32(at + 8, crc, true); view.setUint32(at + 12, data.length, true); view.setUint32(at + 16, size, true); view.setUint16(at + 20, nameBytes.length, true);
      };
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); fields(local, 6);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); fields(entry, 8); entry.setUint32(42, offset, true);
      parts.push(local.buffer, nameBytes, data);
      central.push(entry.buffer, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }
    const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
    if (offset + centralSize > 0xffffffff) throw new Error("The file would be larger than 4 GB: choose a shorter date range.");
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  // Customers type the text: a cell that starts like a formula is written as plain text so a spreadsheet does not run it.
  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
  function csv(head, rows) {
    const line = (cells) => cells.map(csvCell).join(",") + "\r\n";
    const parts = ["\ufeff" + line(head)];
    for (let i = 0; i < rows.length; i += 2000) parts.push(rows.slice(i, i + 2000).map(line).join(""));
    return new Blob(parts, { type: "text/csv;charset=utf-8" });
  }

  return { xlsx, csv, splitSheets };
})();

// ---- the admin page section ----
if (typeof document !== "undefined") (() => {
  const $ = (id) => document.getElementById(id);
  const LICENSE_LABEL = { lc1: "License 1", lc2: "License 2" };
  const RETRY_WAITS = [3000, 8000, 15000];
  const DAY_MS = 86_400_000;
  const num = (value) => Number(value || 0).toLocaleString("en-US");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let stopRequested = false;
  let busy = false;
  let pulled = null; // { from, last, head, runs: [{ accountKey, rows, chats, done }] }

  function setStatus(text, kind = "") { $("trStatus").textContent = text; $("trStatus").className = `bonus-admin-status ${kind}`; }
  const dayAfter = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

  async function api(body) {
    const response = await fetch("/livechat-transcripts", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-scan-key": $("trKey").value.trim() },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!data) throw Object.assign(new Error(`The server answered HTTP ${response.status}.`), { status: response.status });
    if (!data.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status });
    return data;
  }

  async function apiWithRetry(body, note) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await api(body); }
      catch (err) {
        if ([400, 401, 404, 405].includes(err.status) || attempt >= RETRY_WAITS.length) throw err;
        note(`LiveChat is busy (${err.message}). Trying again in ${RETRY_WAITS[attempt] / 1000}s…`);
        await sleep(RETRY_WAITS[attempt]);
      }
    }
  }

  async function pullLicense(run, from, to) {
    const label = LICENSE_LABEL[run.accountKey];
    let pageId = "";
    let found = null;
    do {
      const progress = `${label}: ${num(run.chats)} chats${found ? ` of about ${num(found)}` : ""}, ${num(run.rows.length)} messages so far…`;
      const data = await apiWithRetry({ accountKey: run.accountKey, from, to, pageId }, setStatus);
      run.head = data.head;
      run.chats += data.chats;
      for (const row of data.rows) run.rows.push(row);
      // Conversations the archive listed without their messages are read one at a time.
      for (const item of data.pending || []) {
        if (stopRequested) break;
        try { for (const row of (await apiWithRetry({ accountKey: run.accountKey, step: "chat", ...item }, setStatus)).rows) run.rows.push(row); }
        catch (err) { if ([401, 404].includes(err.status)) throw err; run.missing.push(item.chatId); }
      }
      found = data.found;
      pageId = data.nextPageId;
      setStatus(progress);
    } while (pageId && !stopRequested);
    run.done = !pageId && !stopRequested;
  }

  function showResult() {
    const runs = pulled?.runs || [];
    const any = runs.some((run) => run.rows.length);
    $("trSave").hidden = !any;
    $("trResults").innerHTML = runs.map((run) => `<p class="${run.done && !run.missing.length ? "bonus-admin-help" : "tc-warn"}">${LICENSE_LABEL[run.accountKey]}: ${num(run.chats)} chats, ${num(run.rows.length)} messages.${run.done ? "" : " Incomplete: stopped before the end of the dates."}${run.missing.length ? ` ${num(run.missing.length)} chat(s) could not be read and have no messages in the file.` : ""}</p>`).join("");
  }

  async function pull() {
    if (busy) return;
    const from = $("trFrom").value;
    const last = $("trTo").value;
    const accounts = ["lc1", "lc2"].filter((key) => $(`tr_${key}`).checked);
    if (!$("trKey").value.trim()) return setStatus("Enter the admin key first.", "error");
    if (!from || !last || last < from) return setStatus("Choose a first day and a last day that is not earlier.", "error");
    if (!accounts.length) return setStatus("Choose at least one license.", "error");
    busy = true; stopRequested = false;
    $("trRun").disabled = true; $("trStop").disabled = false;
    pulled = { from, last, runs: [] };
    showResult();
    try {
      for (const accountKey of accounts) {
        if (stopRequested) break;
        const run = { accountKey, rows: [], chats: 0, missing: [], done: false, head: null };
        pulled.runs.push(run);
        await pullLicense(run, from, dayAfter(last));
        showResult();
      }
      const complete = pulled.runs.length === accounts.length && pulled.runs.every((run) => run.done);
      setStatus(complete ? "Finished. Save the file below." : "Stopped. The file below would hold only the part read so far.", complete ? "success" : "error");
    } catch (err) {
      showResult();
      setStatus(err.status === 401 ? "The admin key was not accepted." : err.status === 404 ? "This feature is not switched on (SCAN_KEY is not set in Cloudflare)." : `Stopped: ${err.message} The file below would hold only the part read so far.`, "error");
    } finally {
      busy = false; $("trRun").disabled = false; $("trStop").disabled = true;
    }
  }

  function download(blob, extension) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `livechat-transcripts-${pulled.from}_${pulled.last}.${extension}`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }

  async function save(kind) {
    const runs = (pulled?.runs || []).filter((run) => run.rows.length);
    if (!runs.length || busy) return;
    const head = runs[0].head;
    try {
      setStatus("Building the file…");
      if (kind === "csv") download(globalThis.TranscriptFiles.csv(head, runs.flatMap((run) => run.rows)), "csv");
      else download(await globalThis.TranscriptFiles.xlsx(runs.map((run) => ({ name: LICENSE_LABEL[run.accountKey], head, rows: run.rows }))), "xlsx");
      setStatus("File saved to your downloads folder. It holds customer conversations: keep it off shared drives.", "success");
    } catch (err) {
      setStatus(`The file could not be built: ${err.message}`, "error");
    }
  }

  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  $("trFrom").value = today;
  $("trTo").value = today;
  $("trRun").addEventListener("click", pull);
  $("trStop").addEventListener("click", () => { stopRequested = true; setStatus("Stopping after the current page…"); });
  $("trSaveXlsx").addEventListener("click", () => save("xlsx"));
  $("trSaveCsv").addEventListener("click", () => save("csv"));
})();
