/**
 * XLSX, PPTX and CSV → Markdown converters (MarkItDown-style).
 *
 * XLSX and PPTX are zip packages of XML; they are read straight from the buffer with
 * jszip + xml2js, so there are no extra heavy dependencies and nothing touches disk.
 *  - XLSX: one `## Sheet` section per visible sheet, rendered as a Markdown table.
 *  - PPTX: one `<!-- Slide N -->` section per slide in presentation order, with the
 *    title as a heading, bullet nesting, tables, image alt text and speaker notes.
 *  - CSV: RFC 4180 parser with delimiter sniffing, rendered as a Markdown table.
 */

'use strict';

const JSZip = require('jszip');
const xml2js = require('xml2js');
const { renderTable } = require('./doc-to-markdown');

const MAX_ROWS_PER_TABLE = 1000;
const MAX_XML_CHARS = 60_000_000; // zip-bomb guard on any single decompressed part
const MAX_TOTAL_CHARS = 150_000_000; // ... and on everything read from one file
const MAX_ZIP_ENTRIES = 5000;

// ─── helpers ─────────────────────────────────────────────────────────────────

async function openZip(buffer) {
    let zip;
    try {
        zip = await JSZip.loadAsync(buffer);
    } catch (err) {
        throw new Error(`Not a valid Office Open XML file: ${err.message}`);
    }
    if (Object.keys(zip.files).length > MAX_ZIP_ENTRIES) throw new Error('Office file has too many parts to process');
    zip.__budget = { used: 0 };
    return zip;
}

/** Decompress one part as text, stopping as soon as a size limit is exceeded (not after inflating it all). */
function readPartText(zip, file, path) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        const stream = file.internalStream('string');
        stream.on('data', chunk => {
            size += chunk.length;
            if (zip.__budget) zip.__budget.used += chunk.length;
            if (size > MAX_XML_CHARS) {
                stream.pause();
                reject(new Error(`Part ${path} is too large to process`));
            } else if (zip.__budget && zip.__budget.used > MAX_TOTAL_CHARS) {
                stream.pause();
                reject(new Error('Office file expands to too much data to process'));
            } else chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => resolve(chunks.join('')));
        stream.resume();
    });
}

async function readXml(zip, path, opts) {
    const file = zip.file(path);
    if (!file) return null;
    const text = await readPartText(zip, file, path);
    return xml2js.parseStringPromise(text, opts);
}

const arr = v => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

function resolveTarget(base, target) {
    if (target.startsWith('/')) return target.slice(1);
    const parts = base.split('/').slice(0, -1);
    for (const seg of target.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg && seg !== '.') parts.push(seg);
    }
    return parts.join('/');
}

async function readRels(zip, partPath) {
    const dir = partPath.split('/').slice(0, -1).join('/');
    const name = partPath.split('/').pop();
    const relsPath = `${dir ? `${dir}/` : ''}_rels/${name}.rels`;
    const xml = await readXml(zip, relsPath);
    const map = new Map();
    for (const r of arr(xml?.Relationships?.Relationship)) {
        map.set(r.$.Id, { type: r.$.Type, target: resolveTarget(partPath, r.$.Target) });
    }
    return map;
}

function omittedNote(total, shown) {
    return total > shown ? `\n\n_… ${total - shown} more rows omitted._` : '';
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

function sniffDelimiter(text) {
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    let best = ',';
    let bestCount = 0;
    for (const d of [',', ';', '\t', '|']) {
        let inQuotes = false;
        let n = 0;
        for (const ch of firstLine) {
            if (ch === '"') inQuotes = !inQuotes;
            else if (ch === d && !inQuotes) n += 1;
        }
        if (n > bestCount) { best = d; bestCount = n; }
    }
    return best;
}

/** RFC 4180 parser: quoted fields, escaped quotes, embedded delimiters and newlines. */
function parseCsv(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
            } else field += ch;
        } else if (ch === '"' && field === '') inQuotes = true;
        else if (ch === delimiter) { row.push(field); field = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(field); field = '';
            rows.push(row); row = [];
        } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim() !== ''));
}

/**
 * @param {Buffer|string} input
 * @returns {{ markdown: string, rowCount: number, delimiter: string }}
 */
function csvToMarkdown(input) {
    const text = (Buffer.isBuffer(input) ? input.toString('utf8') : input).replace(/^﻿/, '');
    const delimiter = sniffDelimiter(text);
    const rows = parseCsv(text, delimiter);
    if (!rows.length) return { markdown: '', rowCount: 0, delimiter };
    const shown = rows.slice(0, MAX_ROWS_PER_TABLE + 1); // header + rows
    return {
        markdown: renderTable(shown) + omittedNote(rows.length - 1, shown.length - 1),
        rowCount: rows.length - 1,
        delimiter,
    };
}

// ─── XLSX ────────────────────────────────────────────────────────────────────

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function isDateFormat(code) {
    const c = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
    return /[dmyhs]/i.test(c) && !/general/i.test(c);
}

function excelSerialToString(serial, date1904) {
    const ms = Math.round((serial - (date1904 ? 24107 : 25569)) * 86_400_000);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return String(serial);
    const iso = d.toISOString();
    return Number.isInteger(serial) ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
}

function colToIndex(ref) {
    const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() || 'A';
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

function richText(si) {
    if (si.t !== undefined) return arr(si.t).map(t => (typeof t === 'string' ? t : t._ || '')).join('');
    return arr(si.r).map(r => arr(r.t).map(t => (typeof t === 'string' ? t : t._ || '')).join('')).join('');
}

function cleanNumber(raw) {
    const n = Number(raw);
    return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : raw; // hides 0.1+0.2-style float noise
}

/**
 * @param {Buffer} buffer
 * @returns {Promise<{ markdown: string, sheets: Array<{ name: string, rows: number }> }>}
 */
async function xlsxToMarkdown(buffer) {
    const zip = await openZip(buffer);
    const workbook = await readXml(zip, 'xl/workbook.xml');
    if (!workbook?.workbook) throw new Error('Not an XLSX workbook (xl/workbook.xml missing)');
    const rels = await readRels(zip, 'xl/workbook.xml');
    const date1904 = workbook.workbook.workbookPr?.[0]?.$?.date1904 === '1';

    const sharedXml = await readXml(zip, 'xl/sharedStrings.xml');
    const shared = arr(sharedXml?.sst?.si).map(richText);

    const stylesXml = await readXml(zip, 'xl/styles.xml');
    const customFmts = new Map(arr(stylesXml?.styleSheet?.numFmts?.[0]?.numFmt).map(f => [Number(f.$.numFmtId), f.$.formatCode]));
    const xfIsDate = arr(stylesXml?.styleSheet?.cellXfs?.[0]?.xf).map(xf => {
        const id = Number(xf.$.numFmtId);
        return customFmts.has(id) ? isDateFormat(customFmts.get(id)) : BUILTIN_DATE_FMT_IDS.has(id);
    });

    const sections = [];
    const summary = [];
    for (const sheet of arr(workbook.workbook.sheets?.[0]?.sheet)) {
        if (sheet.$.state && sheet.$.state !== 'visible') continue;
        const rel = rels.get(sheet.$['r:id']);
        if (!rel) continue;
        const sheetXml = await readXml(zip, rel.target);
        const rows = [];
        for (const row of arr(sheetXml?.worksheet?.sheetData?.[0]?.row)) {
            const cells = [];
            for (const c of arr(row.c)) {
                const idx = colToIndex(c.$.r || '');
                const type = c.$.t;
                const v = c.v?.[0] !== undefined ? (typeof c.v[0] === 'string' ? c.v[0] : c.v[0]._ ?? '') : '';
                let value = '';
                if (type === 's') value = shared[Number(v)] ?? '';
                else if (type === 'inlineStr') value = richText(c.is?.[0] || {});
                else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
                else if (type === 'str' || type === 'e') value = v;
                else if (v !== '') {
                    value = xfIsDate[Number(c.$.s)] && Number.isFinite(Number(v))
                        ? excelSerialToString(Number(v), date1904)
                        : cleanNumber(v);
                }
                cells[idx] = value;
            }
            rows.push(Array.from(cells, v => v ?? ''));
        }
        while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();
        const nonEmpty = rows.filter(r => r.some(c => c !== ''));
        if (!nonEmpty.length) continue;
        const shown = nonEmpty.slice(0, MAX_ROWS_PER_TABLE + 1);
        sections.push(`## ${sheet.$.name}\n\n${renderTable(shown)}${omittedNote(nonEmpty.length - 1, shown.length - 1)}`);
        summary.push({ name: sheet.$.name, rows: nonEmpty.length - 1 });
    }
    return { markdown: sections.join('\n\n'), sheets: summary };
}

// ─── PPTX ────────────────────────────────────────────────────────────────────

const ORDERED = { explicitChildren: true, preserveChildrenOrder: true, charsAsChildren: false };
const kids = (node, name) => (node?.$$ || []).filter(c => c['#name'] === name);
const kid = (node, name) => kids(node, name)[0];

function paragraphText(p) {
    const parts = [];
    for (const c of p.$$ || []) {
        if (c['#name'] === 'a:r' || c['#name'] === 'a:fld') parts.push(kid(c, 'a:t')?._ || '');
        else if (c['#name'] === 'a:br') parts.push(' ');
    }
    return parts.join('').replace(/\s+/g, ' ').trim();
}

/** Text paragraphs of a txBody as Markdown lines, honouring bullet levels. */
function textBodyLines(txBody, { asList }) {
    const lines = [];
    for (const p of kids(txBody, 'a:p')) {
        const text = paragraphText(p);
        if (!text) continue;
        const pPr = kid(p, 'a:pPr');
        const lvl = Number(pPr?.$?.lvl || 0);
        const noBullet = !!kid(pPr, 'a:buNone');
        const numbered = !!kid(pPr, 'a:buAutoNum');
        const bullet = !!kid(pPr, 'a:buChar');
        if (!noBullet && (numbered || bullet || (asList && (lvl > 0 || kids(txBody, 'a:p').length > 1)))) {
            lines.push(`${'  '.repeat(lvl)}${numbered ? '1.' : '-'} ${text}`);
        } else {
            lines.push(text);
        }
    }
    return lines;
}

function placeholderType(sp) {
    return kid(kid(kid(sp, 'p:nvSpPr'), 'p:nvPr'), 'p:ph')?.$?.type;
}

function tableFromGraphicFrame(frame) {
    const tbl = findDeep(frame, 'a:tbl');
    if (!tbl) return null;
    const rows = kids(tbl, 'a:tr').map(tr => kids(tr, 'a:tc').map(tc =>
        kids(kid(tc, 'a:txBody'), 'a:p').map(paragraphText).filter(Boolean).join(' ')));
    return rows.length ? renderTable(rows) : null;
}

function findDeep(node, name) {
    for (const c of node?.$$ || []) {
        if (c['#name'] === name) return c;
        const r = findDeep(c, name);
        if (r) return r;
    }
    return null;
}

/** Walks a shape tree in document order, collecting title and body blocks. */
function collectShapes(tree, out) {
    for (const node of tree?.$$ || []) {
        switch (node['#name']) {
            case 'p:sp': {
                const txBody = kid(node, 'p:txBody');
                if (!txBody) break;
                const type = placeholderType(node);
                if (type === 'title' || type === 'ctrTitle') {
                    const t = kids(txBody, 'a:p').map(paragraphText).filter(Boolean).join(' ');
                    if (t && !out.title) out.title = t;
                } else if (type === 'sldNum' || type === 'dt' || type === 'ftr') {
                    break; // slide number / date / footer placeholders are furniture
                } else {
                    const lines = textBodyLines(txBody, { asList: true });
                    if (lines.length) out.blocks.push(lines.join('\n'));
                }
                break;
            }
            case 'p:graphicFrame': {
                const table = tableFromGraphicFrame(node);
                if (table) out.blocks.push(table);
                break;
            }
            case 'p:pic': {
                const alt = kid(kid(node, 'p:nvPicPr'), 'p:cNvPr')?.$?.descr;
                if (alt) out.blocks.push(`![${alt}]`);
                break;
            }
            case 'p:grpSp':
                collectShapes(node, out);
                break;
            default:
        }
    }
}

/**
 * @param {Buffer} buffer
 * @returns {Promise<{ markdown: string, slideCount: number }>}
 */
async function pptxToMarkdown(buffer) {
    const zip = await openZip(buffer);
    const presentation = await readXml(zip, 'ppt/presentation.xml');
    if (!presentation?.['p:presentation']) throw new Error('Not a PPTX presentation (ppt/presentation.xml missing)');
    const rels = await readRels(zip, 'ppt/presentation.xml');
    const slideIds = arr(presentation['p:presentation']['p:sldIdLst']?.[0]?.['p:sldId']);

    const sections = [];
    for (let i = 0; i < slideIds.length; i++) {
        const rel = rels.get(slideIds[i].$['r:id']);
        if (!rel) continue;
        const slide = await readXml(zip, rel.target, ORDERED);
        const spTree = findDeep(slide['p:sld'] || slide, 'p:spTree');
        const out = { title: null, blocks: [] };
        collectShapes(spTree, out);

        // Speaker notes (body placeholder of the linked notesSlide)
        let notes = '';
        const slideRels = await readRels(zip, rel.target);
        const notesRel = [...slideRels.values()].find(r => r.type.endsWith('/notesSlide'));
        if (notesRel) {
            const notesXml = await readXml(zip, notesRel.target, ORDERED);
            const tree = findDeep(notesXml['p:notes'] || notesXml, 'p:spTree');
            const parts = [];
            for (const sp of kids(tree, 'p:sp')) {
                if (placeholderType(sp) === 'body') {
                    parts.push(...kids(kid(sp, 'p:txBody'), 'a:p').map(paragraphText).filter(Boolean));
                }
            }
            notes = parts.join('\n');
        }

        const lines = [`<!-- Slide ${i + 1} -->`];
        if (out.title) lines.push(`# ${out.title}`);
        lines.push(...out.blocks);
        if (notes) lines.push(`### Notes\n\n${notes}`);
        sections.push(lines.join('\n\n'));
    }
    return { markdown: sections.join('\n\n'), slideCount: slideIds.length };
}

module.exports = { csvToMarkdown, xlsxToMarkdown, pptxToMarkdown, parseCsv, sniffDelimiter };
