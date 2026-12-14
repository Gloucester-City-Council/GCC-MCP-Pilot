/**
 * Document → Markdown conversion, following the principles of Microsoft MarkItDown
 * (https://github.com/microsoft/markitdown):
 *
 *  1. Output Markdown, not plain text. Headings, lists, tables, emphasis and links
 *     are what LLMs read best, and they are token-efficient.
 *  2. One small converter per format behind a common interface, chosen by
 *     content type / extension (see CONVERTERS). Adding a format = adding an entry.
 *  3. Convert from bytes (no temp files), and keep the converter pure so it can be
 *     tested without the network.
 *  4. Preserve structure, drop noise: images become alt text only (no base64),
 *     repeated page headers/footers and bare page numbers are removed.
 *
 * DOCX follows MarkItDown's route exactly: mammoth → HTML → Markdown.
 * PDF has no semantic markup, so structure is inferred from font size, position
 * and spacing of the text items pdf.js reports.
 */

'use strict';

// ─── Shared helpers ──────────────────────────────────────────────────────────

function tidyMarkdown(md) {
    return md
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function escapeCell(text) {
    return String(text).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();
}

function renderTable(rows) {
    if (!rows.length) return '';
    const width = Math.max(...rows.map(r => r.length));
    const pad = r => Array.from({ length: width }, (_, i) => escapeCell(r[i] ?? ''));
    const [head, ...body] = rows.map(pad);
    return [
        `| ${head.join(' | ')} |`,
        `| ${head.map(() => '---').join(' | ')} |`,
        ...body.map(r => `| ${r.join(' | ')} |`),
    ].join('\n');
}

// ─── DOCX: HTML → Markdown ───────────────────────────────────────────────────

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : m;
        }
        return HTML_ENTITIES[e.toLowerCase()] ?? m;
    });
}

function escapeMarkdownText(s) {
    return s.replace(/([\\`*_[\]])/g, '\\$1');
}

const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'col', 'source', 'wbr']);
const INLINE_TAGS = new Set([
    'a', 'span', 'strong', 'b', 'em', 'i', 'u', 'code', 'small', 'sup', 'sub', 'mark', 'abbr',
    'label', 'img', 'br', 'font', 'cite', 'q', 'time', 'kbd', 's', 'del', 'ins', 'wbr',
]);
const BLOCK_TAGS = new Set(['p', 'div', 'li', 'ul', 'ol', 'section', 'article', 'tr', 'dd', 'dt', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const DROP_RE = /<(script|style|noscript|svg|template|iframe|head|title)\b[\s\S]*?<\/\1\s*>/gi;

function parseAttrs(src) {
    const attrs = {};
    src.replace(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g,
        (_, k, d, s, u) => { attrs[k.toLowerCase()] = decodeEntities(d ?? s ?? u ?? ''); return ''; });
    return attrs;
}

/** Tolerant tokenizer → tree. Handles unquoted attrs and the optional end tags HTML allows (li, p, td, tr). */
function parseHtml(html) {
    const tokens = html.match(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+|</g) || [];
    const root = { tag: 'root', children: [], attrs: {} };
    const stack = [root];
    const closeIf = (names, stopAt) => {
        for (let i = stack.length - 1; i > 0; i--) {
            if (stopAt.has(stack[i].tag)) return;
            if (names.has(stack[i].tag)) { stack.length = i; return; }
        }
    };

    for (const tok of tokens) {
        if (tok.startsWith('<!--')) continue;
        if (tok[0] !== '<' || tok === '<') { stack[stack.length - 1].children.push(decodeEntities(tok)); continue; }
        const close = /^<\/([a-zA-Z0-9]+)/.exec(tok);
        if (close) {
            const idx = stack.map(n => n.tag).lastIndexOf(close[1].toLowerCase());
            if (idx > 0) stack.length = idx;
            continue;
        }
        const open = /^<([a-zA-Z0-9]+)([\s\S]*)>$/.exec(tok);
        if (!open) continue;
        const tag = open[1].toLowerCase();
        if (tag === 'li') closeIf(new Set(['li']), new Set(['ul', 'ol']));
        else if (tag === 'p') closeIf(new Set(['p']), new Set(['div', 'td', 'th', 'li', 'section', 'article']));
        else if (tag === 'td' || tag === 'th') closeIf(new Set(['td', 'th']), new Set(['tr', 'table']));
        else if (tag === 'tr') closeIf(new Set(['tr']), new Set(['table']));
        const node = { tag, attrs: parseAttrs(open[2].replace(/\/\s*$/, '')), children: [] };
        stack[stack.length - 1].children.push(node);
        if (!VOID_TAGS.has(tag) && !/\/\s*>$/.test(tok)) stack.push(node);
    }
    return root;
}

function findFirst(node, pred) {
    if (typeof node === 'string') return null;
    if (pred(node)) return node;
    for (const c of node.children) { const r = findFirst(c, pred); if (r) return r; }
    return null;
}

/**
 * Minimal HTML → Markdown converter. Handles the clean subset mammoth emits and
 * ordinary web pages (h1-h6, p, div flow, strong/em, a, ul/ol/li, table, pre/code,
 * blockquote, img alt, br). Unknown tags are transparent: text kept, tag dropped.
 * @param {string} html
 * @param {{ pageMode?: boolean }} [opts] pageMode: drop nav/footer/aside and prefer <main>/<article>
 * @returns {string}
 */
function htmlToMarkdown(html, opts = {}) {
    let root = parseHtml(html.replace(DROP_RE, ''));
    if (opts.pageMode) {
        const main = findFirst(root, n => n.tag === 'main') || findFirst(root, n => n.tag === 'article');
        if (main) root = main;
    }
    const skip = n => typeof n !== 'string' && opts.pageMode && ['nav', 'footer', 'aside', 'form', 'button', 'select'].includes(n.tag);

    const rawText = n => (typeof n === 'string' ? n : n.children.map(rawText).join(''));

    const inline = node => {
        if (typeof node === 'string') return escapeMarkdownText(node.replace(/\s+/g, ' '));
        if (skip(node)) return '';
        const inner = () => node.children.map(inline).join('');
        switch (node.tag) {
            case 'strong': case 'b': { const t = inner().trim(); return t ? `**${t}**` : ''; }
            case 'em': case 'i': { const t = inner().trim(); return t ? `*${t}*` : ''; }
            case 'code': { const t = rawText(node).trim(); return t ? `\`${t}\`` : ''; }
            case 'br': return '  \n';
            case 'a': {
                const t = inner().trim();
                const href = node.attrs.href;
                if (!t) return '';
                return href && !href.startsWith('#') && !/^javascript:/i.test(href) ? `[${t}](${href})` : t;
            }
            case 'img': return node.attrs.alt ? `![${node.attrs.alt}]` : ''; // never inline image data
            case 'sup': return `^${inner()}`;
            default: return BLOCK_TAGS.has(node.tag) ? ` ${inner()} ` : inner();
        }
    };

    const cellText = c => c.children.map(inline).join('').replace(/\s+/g, ' ').trim();

    const listItems = (list, depth) => {
        const ordered = list.tag === 'ol';
        let n = 0;
        const out = [];
        for (const li of list.children) {
            if (typeof li === 'string' || li.tag !== 'li') continue;
            n += 1;
            const text = [];
            const nested = [];
            for (const c of li.children) {
                if (typeof c !== 'string' && (c.tag === 'ul' || c.tag === 'ol')) nested.push(...listItems(c, depth + 1));
                else text.push(inline(c));
            }
            out.push(`${'  '.repeat(depth)}${ordered ? `${n}.` : '-'} ${text.join('').replace(/\s+/g, ' ').trim()}`);
            out.push(...nested);
        }
        return out;
    };

    const tableRows = table => {
        const rows = [];
        const walk = n => {
            if (typeof n === 'string') return;
            if (n.tag === 'tr') {
                rows.push(n.children.filter(c => typeof c !== 'string' && (c.tag === 'td' || c.tag === 'th')).map(cellText));
            } else n.children.forEach(walk);
        };
        walk(table);
        return rows.filter(r => r.some(Boolean));
    };

    const blocks = [];
    // Consecutive inline children (text, a, strong…) form one paragraph; block children recurse.
    const flow = children => {
        let buf = [];
        const flush = () => {
            const t = buf.map(inline).join('').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
            if (t) blocks.push(t);
            buf = [];
        };
        for (const c of children) {
            if (typeof c === 'string' || INLINE_TAGS.has(c.tag)) buf.push(c);
            else { flush(); block(c); }
        }
        flush();
    };
    const block = node => {
        if (skip(node)) return;
        const m = /^h([1-6])$/.exec(node.tag);
        if (m) {
            const t = node.children.map(inline).join('').replace(/\s+/g, ' ').trim();
            if (t) blocks.push(`${'#'.repeat(Number(m[1]))} ${t}`);
        } else if (node.tag === 'ul' || node.tag === 'ol') {
            const items = listItems(node, 0).join('\n');
            if (items) blocks.push(items);
        } else if (node.tag === 'table') {
            const t = renderTable(tableRows(node));
            if (t) blocks.push(t);
        } else if (node.tag === 'pre') {
            const t = rawText(node).replace(/\n+$/, '');
            if (t.trim()) blocks.push(`\`\`\`\n${t}\n\`\`\``);
        } else if (node.tag === 'hr') {
            blocks.push('---');
        } else if (node.tag === 'blockquote') {
            const saved = blocks.splice(0);
            flow(node.children);
            const inner = blocks.splice(0).join('\n\n');
            blocks.push(...saved, inner.split('\n').map(l => `> ${l}`).join('\n'));
        } else {
            flow(node.children); // p, div, section, body, html, root…
        }
    };
    flow(root.children);
    return tidyMarkdown(blocks.join('\n\n'));
}

/**
 * Web page → Markdown with the page title as H1 when the body doesn't already start with one.
 * @param {string} html
 * @returns {{ markdown: string, title: string|null }}
 */
function htmlPageToMarkdown(html) {
    const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = t ? decodeEntities(t[1]).replace(/\s+/g, ' ').trim() || null : null;
    let markdown = htmlToMarkdown(html, { pageMode: true });
    if (title && !/^#\s/.test(markdown)) markdown = `# ${title}\n\n${markdown}`;
    return { markdown, title };
}

/**
 * @param {Buffer} buffer
 * @param {object} mammoth - the mammoth module (injected so tests can stub it)
 * @returns {Promise<{ markdown: string, warnings: string[] }>}
 */
async function docxToMarkdown(buffer, mammoth) {
    const result = await mammoth.convertToHtml(
        { buffer },
        // Keep alt text, drop the embedded image bytes: base64 blobs are pure token waste.
        { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) }
    );
    return {
        markdown: htmlToMarkdown(result.value),
        warnings: result.messages.map(m => m.message),
    };
}

// ─── PDF: layout → Markdown ──────────────────────────────────────────────────

const AXIS_RE = /^(?:[-–£$€]?\d[\d.,%]*\s+){4,}[-–£$€]?\d[\d.,%]*$/;
const MAX_HEADING_CHARS = 100; // no real title is longer; anything more is large-print body text
const BULLET_RE = /^([•●▪■◦·‣▸►\-–—*])\s+(.*)$/;
const NUMBERED_RE = /^(\d{1,3}[.)]|\(?[a-z][.)]|\([ivx]+\))\s+(.*)$/i;


/**
 * Some PDFs store a year as separate digit groups in one text run ("2 0 11", "2 014"). A run that
 * is only digits and single spaces, totalling a 19xx/20xx year, is one number.
 */
function joinSpacedYear(str) {
    const t = str.trim();
    if (!/^\d( ?\d){3,}$/.test(t) || !t.includes(' ')) return str;
    const digits = t.replace(/ /g, '');
    return /^(19|20)\d\d$/.test(digits) ? str.replace(t, digits) : str;
}

/**
 * Builds a pdf-parse `pagerender` function that records positioned text items
 * (so layout can be analysed) while still returning plain page text as pdf-parse expects.
 * @param {Array<{ page: number, items: object[] }>} sink
 */
function createPdfPageRenderer(sink) {
    return async function pagerender(pageData) {
        const content = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
        const items = [];
        const [vx0, vy0, vx1, vy1] = pageData.view || [-Infinity, -Infinity, Infinity, Infinity];
        for (const it of content.items) {
            if (typeof it.str !== 'string') continue;
            const t = it.transform || [1, 0, 0, 1, 0, 0];
            // Text positioned outside the page box is never visible: it is how designed PDFs
            // park decorative glyphs ("k", "sd"). Drop it.
            if (t[4] + (it.width || 0) < vx0 || t[4] >= vx1 || t[5] < vy0 - 1 || t[5] > vy1 + 1) continue;
            // A lone letter or two (no digits, so not a page number) in the outermost 2% of the page
            // is a decorative mark, not content.
            if (/^\s*[A-Za-z]{1,2}\s*$/.test(it.str)
                && (t[4] < vx0 + (vx1 - vx0) * 0.02 || t[4] > vx1 - (vx1 - vx0) * 0.02
                    || t[5] < vy0 + (vy1 - vy0) * 0.02 || t[5] > vy1 - (vy1 - vy0) * 0.02)) continue;
            items.push({
                str: joinSpacedYear(it.str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')),
                x: t[4],
                y: t[5],
                size: Math.round(Math.hypot(t[0], t[1]) * 10) / 10 || it.height || 0,
                width: it.width || 0,
                bold: /bold|black|heavy/i.test(it.fontName || ''),
            });
        }
        sink.push({ page: pageData.pageNumber || sink.length + 1, items });
        return items.map(i => i.str).join(' ');
    };
}

/** Groups a page's text items into visual lines, each split into cells at wide gaps. */
const NUMERIC_CELL_RE = /^([\d,.\-–—()£$€%\s]*\d[\d,.\-–—()£$€%\s]*|\[[a-z]{1,3}\])$/i;

function itemsToLines(items) {
    const sorted = items.filter(i => i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const it of sorted) {
        let row = rows.find(r => Math.abs(r.y - it.y) <= Math.max(2, it.size * 0.4));
        // Figures vertically centred against a label that wraps onto a second line belong to the label's row
        if (!row && NUMERIC_CELL_RE.test(it.str.trim())) {
            row = rows.find(r => Math.abs(r.y - it.y) <= it.size * 0.7
                && r.items.some(x => !NUMERIC_CELL_RE.test(x.str.trim()) && x.x < it.x)
                && !r.items.some(x => NUMERIC_CELL_RE.test(x.str.trim()) && Math.abs(x.y - r.y) <= 2));
        }
        if (row) row.items.push(it);
        else rows.push({ y: it.y, items: [it] });
    }
    rows.sort((a, b) => b.y - a.y);

    return rows.map(row => {
        row.items.sort((a, b) => a.x - b.x);
        const cells = [];
        let prevEnd = null;
        for (const it of row.items) {
            const gap = prevEnd === null ? 0 : it.x - prevEnd;
            const cellBreak = prevEnd !== null && gap > it.size * 1.8;
            if (!cells.length || cellBreak) {
                cells.push({ x: it.x, text: it.str });
            } else {
                const cell = cells[cells.length - 1];
                const needsSpace = gap > it.size * 0.15 && !/\s$/.test(cell.text) && !/^\s/.test(it.str);
                cell.text += (needsSpace ? ' ' : '') + it.str;
            }
            prevEnd = it.x + it.width;
        }
        cells.forEach(c => { c.text = c.text.replace(/\s+/g, ' ').replace(/(\s*\.){5,}\s*/g, ' … ').trim(); });
        let chars = 0;
        let sizeSum = 0;
        let boldChars = 0;
        for (const it of row.items) {
            const n = it.str.trim().length;
            chars += n;
            sizeSum += it.size * n;
            if (it.bold) boldChars += n;
        }
        return {
            y: row.y,
            x: row.items[0].x,
            cells,
            right: Math.max(...row.items.map(it => it.x + it.width)),
            text: cells.map(c => c.text).join(' '),
            size: chars ? sizeSum / chars : 0,
            bold: chars > 0 && boldChars / chars > 0.8,
            chars,
        };
    }).filter(l => l.text);
}


// ─── Column detection ────────────────────────────────────────────────────────

const MIN_GUTTER_PT = 5;
const MIN_TEXT_ITEM_CHARS = 12;

/** Right edge of the visible text: pdf.js widths include a trailing space, which hides narrow gutters. */
function visibleRight(it) {
    const full = it.str.length || 1;
    return it.x + it.width * (it.str.trimEnd().length / full);
}

function lineCharStats(items) {
    // characters per visual line, to tell flowing text columns from short table cells
    const byLine = [];
    for (const it of [...items].sort((a, b) => b.y - a.y)) {
        const row = byLine.find(r => Math.abs(r.y - it.y) <= Math.max(2, it.size * 0.4));
        if (row) row.chars += it.str.trim().length; else byLine.push({ y: it.y, chars: it.str.trim().length });
    }
    return byLine;
}

/**
 * Splits a page's text items into reading-order segments. A page set in columns (newsletters,
 * case studies) otherwise reads straight across, interleaving the columns line by line.
 *
 * A gutter is a vertical strip that no ordinary line crosses and that has flowing text (long
 * lines) on both sides. Rows of short cells that merely align (tables) are not columns.
 * Full-width lines (titles, standfirsts) cross the gutter and split the page into bands; each
 * band is read left column first, then right.
 *
 * @param {object[]} items positioned text items
 * @param {number} [depth] recursion guard for 3+ columns
 * @returns {Array<{ items: object[], column: boolean }>} segments in reading order
 */
function splitColumns(items, depth = 0) {
    const body = items.filter(i => i.str.trim());
    const single = [{ items, column: false }];
    if (body.length < 20 || depth > 1) return single;

    const xmin = Math.min(...body.map(i => i.x));
    const xmax = Math.max(...body.map(i => i.x + i.width));
    const W = xmax - xmin;
    if (W < 200) return single;

    // Occupancy of x by ordinary-width items (full-width lines are handled as band separators)
    const ordinary = body.filter(i => i.width < 0.55 * W);
    if (ordinary.length < body.length * 0.5) return single;
    const bins = new Array(Math.ceil(W) + 1).fill(0);
    // Only text-like items define the gutter: a chart's axis ticks ("0–4", "5–9") are short, and
    // letting them veto the gap would hide a clean column break beside a chart.
    const textLike = ordinary.filter(i => i.str.trim().length >= MIN_TEXT_ITEM_CHARS);
    // A heading that spans the gap, or a justified line overshooting by a point, must not veto it:
    // up to 3% of text lines may cross a gap (prose cannot produce an aligned strip that sparse).
    const crossTolerance = Math.floor(textLike.length * 0.03);
    for (const it of textLike) {
        const a = Math.max(0, Math.floor(it.x - xmin));
        const b = Math.min(bins.length - 1, Math.ceil(visibleRight(it) - xmin));
        for (let k = a; k <= b; k++) bins[k] += 1;
    }

    // Widest empty run in the middle 60% of the content box
    let best = null;
    for (let k = Math.floor(W * 0.2); k <= Math.ceil(W * 0.8); k++) {
        if (bins[k] > crossTolerance) continue;
        let e = k;
        while (e + 1 < bins.length && bins[e + 1] <= crossTolerance) e++;
        if (!best || e - k > best.end - best.start) best = { start: k, end: e };
        k = e;
    }
    if (!best) return single;
    if (best.end - best.start < MIN_GUTTER_PT) {
        // A very tight gap (set text with 1-4pt between columns) only counts when many lines start
        // exactly at the page's left edge and many exactly at the gap's right edge.
        const rightEdge = xmin + best.end + 1;
        const startsAt = x => ordinary.filter(i => Math.abs(i.x - x) <= 1.5).length;
        if (startsAt(xmin) < 6 || startsAt(rightEdge) < 6) return single;
    }
    const gutter = xmin + (best.start + best.end) / 2;

    const left = ordinary.filter(i => i.x + i.width / 2 < gutter);
    const right = ordinary.filter(i => i.x + i.width / 2 >= gutter);
    if (left.length < ordinary.length * 0.2 || right.length < ordinary.length * 0.2) return single;

    // Flowing text on both sides? (tables have short cells)
    const flowing = side => {
        const lines = lineCharStats(side);
        return lines.length >= 4 && lines.filter(l => l.chars >= 30).length / lines.length >= 0.4;
    };
    const flowL = flowing(left);
    const flowR = flowing(right);
    if (!flowL && !flowR) return single;
    if (!flowL || !flowR) {
        // Text beside a chart or map: split only when the rows of the two sides do not line up,
        // otherwise it is a table with one long-text column. Real table rows share a baseline to
        // within a point, so the tolerance is tight (loose matching aligns unrelated lines by chance).
        const ys = side => lineCharStats(side).map(l => l.y);
        const [a, b] = [ys(left), ys(right)];
        const [small, large] = a.length <= b.length ? [a, b] : [b, a];
        const aligned = small.filter(y => large.some(z => Math.abs(z - y) <= 1)).length / Math.max(1, small.length);
        if (aligned >= 0.4) return single;
    }

    // Bands: lines crossing the gutter separate groups of columns
    const crosses = i => i.x < gutter && visibleRight(i) > gutter;
    const ordered = [...body].sort((a, b) => b.y - a.y);
    const segments = [];
    let band = { l: [], r: [] };
    let wide = [];
    // Lines made only of short numeric or all-caps labels (axis ticks, legend keys) are chart furniture
    // (prose, even a one-word last line like "devolution.", has lower case); kept apart from
    // the prose they sit beside, and emitted after it.
    const pushSide = side => {
        if (!side.length) return;
        const chartYs = new Set();
        const byLine = [];
        for (const it of [...side].sort((a, b) => b.y - a.y)) {
            const row = byLine.find(r => Math.abs(r.y - it.y) <= Math.max(2, it.size * 0.4));
            if (row) row.items.push(it); else byLine.push({ y: it.y, items: [it] });
        }
        for (const r of byLine) {
            if (r.items.every(i => i.str.trim().length < MIN_TEXT_ITEM_CHARS && !/[a-z]/.test(i.str))) r.items.forEach(i => chartYs.add(i));
        }
        const labels = side.filter(i => chartYs.has(i));
        const text = side.filter(i => !chartYs.has(i));
        // only separate when there is real prose and a meaningful number of labels
        if (labels.length >= 5 && text.length >= 4) {
            segments.push({ items: text, column: true });
            segments.push({ items: labels, column: false });
        } else {
            segments.push({ items: side, column: true });
        }
    };
    const flushBand = () => {
        pushSide(band.l);
        pushSide(band.r);
        band = { l: [], r: [] };
    };
    const flushWide = () => { if (wide.length) segments.push({ items: wide, column: false }); wide = []; };
    for (const it of ordered) {
        if (crosses(it)) {
            flushBand();
            wide.push(it);
        } else {
            flushWide();
            (it.x + it.width / 2 < gutter ? band.l : band.r).push(it);
        }
    }
    flushBand();
    flushWide();

    // 3+ columns: look for another gutter inside each column segment
    return segments.flatMap(seg => (seg.column ? splitColumns(seg.items, depth + 1).map(s => ({ ...s, column: true })) : [seg]));
}

/** Removes running headers/footers (same text on most pages) and bare page numbers. */
function stripPageFurniture(pages) {
    const total = pages.length;
    const key = l => l.text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
    // Edge = the two topmost and two bottommost line positions. Judged by position, not list
    // order, because column splitting reorders lines.
    const edgeLines = lines => {
        const ys = [...new Set(lines.map(l => Math.round(l.y)))].sort((a, b) => b - a);
        const edgeYs = new Set([...ys.slice(0, 2), ...ys.slice(-2)]);
        return lines.map(l => edgeYs.has(Math.round(l.y)));
    };
    // Books print different running heads on left and right pages, so a repeat is judged within
    // its own odd/even group.
    const groupOf = i => i % 2;
    const groupSize = [0, 0];
    pages.forEach((lines, i) => { if (lines.length > 6) groupSize[groupOf(i)] += 1; });
    const counts = [new Map(), new Map()];
    const edges = pages.map(edgeLines);
    if (total >= 3) {
        pages.forEach((lines, i) => {
            if (lines.length <= 6) return; // too short to tell furniture from content
            const seen = new Set(lines.filter((_, j) => edges[i][j]).map(key));
            seen.forEach(k => counts[groupOf(i)].set(k, (counts[groupOf(i)].get(k) || 0) + 1));
        });
    }
    // Section running heads ("EXECUTIVE SUMMARY", "CASE STUDIES") change by section, so they never
    // reach 60% of pages. But one printed in the same place, size and wording on 3+ pages is furniture.
    const placed = l => `${key(l)}|${Math.round(l.size)}|${Math.round(l.x / 6)}|${Math.round(l.y / 6)}`;
    const placedPages = new Map();
    pages.forEach((lines, i) => {
        const seen = new Set(lines.filter((l, j) => edges[i][j] && l.cells.length === 1 && l.text.length <= 60).map(placed));
        seen.forEach(k => placedPages.set(k, (placedPages.get(k) || 0) + 1));
    });
    return pages.map((lines, i) => lines.filter((l, j) => {
        if (!edges[i][j]) return true;
        if (/^(page\s+)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i.test(l.text.trim())) return false;
        if (l.cells.length === 1 && l.text.length <= 60 && placedPages.get(placed(l)) >= 3) return false;
        const g = groupOf(i);
        // Short pages are not counted (too little to judge), but may still carry the shared footer.
        return !(total >= 3 && counts[g].get(key(l)) >= Math.ceil(groupSize[g] * 0.6));
    }));
}

function dominantSize(pages) {
    const weight = new Map();
    for (const lines of pages) {
        for (const l of lines) {
            const k = Math.round(l.size * 2) / 2;
            weight.set(k, (weight.get(k) || 0) + l.chars);
        }
    }
    let best = 0;
    let bestW = -1;
    for (const [k, w] of weight) if (w > bestW) { best = k; bestW = w; }
    return best || 10;
}


/**
 * Large-print sentences (pull-quotes, callouts, standfirsts) are set in heading sizes but are
 * prose. A heading that ends in a full stop, opens with a quotation mark, or runs past
 * MAX_HEADING_CHARS is demoted to a plain paragraph.
 */
function demoteSentenceHeading(block) {
    const m = /^#{1,6} ([^\n]*)$/.exec(block);
    if (!m) return block;
    const text = m[1];
    if (!/[A-Za-z0-9]/.test(text)) return ''; // decorative marks such as an empty pair of quote marks
    const sentence = text.length > MAX_HEADING_CHARS
        || (/”$/.test(text) && !text.includes('“')) // tail of a pull-quote
        || (text.length > 25 && /[.]["”’']?$/.test(text))
        || (text.length > 40 && /^["“‘]/.test(text));
    return sentence ? text : block;
}

/**
 * Converts positioned PDF text into Markdown: headings (by relative font size),
 * bullet/numbered lists, simple tables (rows sharing the same column layout),
 * wrapped paragraphs re-joined and de-hyphenated.
 * @param {Array<{ page: number, items: object[] }>} pageItems
 * @returns {string}
 */
/** Lines for one page in reading order; `seg` marks column/band boundaries. */
function splitColumnLines(items) {
    return splitColumns(items).flatMap((segment, seg) => {
        const lines = itemsToLines(segment.items);
        if (!lines.length) return [];
        const right = Math.max(...lines.map(l => l.right));
        const left = Math.min(...lines.map(l => l.x));
        // a line that runs to the column's right edge is probably wrapped, not the end of a paragraph
        return lines.map(l => ({ ...l, seg, column: segment.column, fills: lines.length >= 3 && l.right >= right - 0.07 * (right - left) }));
    });
}

const MARK_RE = /^(x|✓|✔|✗|✘|●|•)$/i;

/**
 * Tick matrix: a header row naming columns, a wrapped description on the left and a lone "X"/tick
 * under the columns that apply. Returns the table as ready-made lines plus the items left over.
 */
function extractMatrix(items) {
    const marks = items.filter(i => MARK_RE.test(i.str.trim()));
    if (marks.length < 6) return null;
    const clusters = [];
    for (const x of marks.map(m => m.x).sort((a, b) => a - b)) {
        const c = clusters[clusters.length - 1];
        if (c && x - c.x <= 4) c.n++; else clusters.push({ x, n: 1 });
    }
    if (clusters.length < 2 || clusters.some(c => c.n < 2)) return null;
    const topMark = Math.max(...marks.map(m => m.y));
    const lowMark = Math.min(...marks.map(m => m.y));
    // header: a row just above the first mark with one entry over every mark column
    const covering = c => items.filter(i => i.y > topMark + 1 && i.y < topMark + 70 && !MARK_RE.test(i.str.trim()) && i.x <= c.x + 3 && i.x + i.width >= c.x - 3);
    const heads = clusters.map(c => covering(c).sort((a, b) => a.y - b.y)[0]);
    if (heads.some(h => !h) || heads.some(h => Math.abs(h.y - heads[0].y) > 2)) return null;
    const headY = heads[0].y;
    const firstX = clusters[0].x;
    const used = new Set(marks);
    const headItems = items.filter(i => Math.abs(i.y - headY) <= 2 && i.str.trim());
    headItems.forEach(i => used.add(i));
    const labelItems = items.filter(i => !used.has(i) && i.str.trim() && i.y < headY - 1 && i.y > lowMark - 60 && i.x < firstX - 4);
    if (labelItems.length < 4) return null;
    labelItems.forEach(i => used.add(i));
    const labelLines = itemsToLines(labelItems);
    const gaps = labelLines.slice(1).map((l, i) => labelLines[i].y - l.y);
    const minGap = gaps.length ? Math.min(...gaps) : 0;
    const rows = [];
    labelLines.forEach((l, i) => {
        const newRow = !rows.length || gaps[i - 1] > minGap * 1.25;
        if (newRow) rows.push({ top: l.y, bottom: l.y, text: l.text, marks: new Array(clusters.length).fill('') });
        else {
            const r = rows[rows.length - 1];
            r.bottom = l.y;
            r.text = /[A-Za-z]-$/.test(r.text) && /^[a-z]/.test(l.text) ? r.text.slice(0, -1) + l.text : `${r.text} ${l.text}`;
        }
    });
    const size = headItems[0].size;
    for (const m of marks) {
        const dist = r => (m.y > r.top + size * 0.7 ? m.y - r.top : m.y < r.bottom - size * 0.7 ? r.bottom - m.y : 0);
        const row = rows.reduce((best, r) => (dist(r) < dist(best) ? r : best), rows[0]);
        if (dist(row) > size * 1.2) return null;
        const col = clusters.reduce((bi, c, i) => (Math.abs(c.x - m.x) < Math.abs(clusters[bi].x - m.x) ? i : bi), 0);
        row.marks[col] = m.str.trim();
    }
    const mk = (y, cells) => ({
        y, x: cells[0].x, cells, text: cells.map(c => c.text).join(' ').trim(), right: cells[cells.length - 1].x + 10,
        size, bold: false, chars: cells.reduce((n, c) => n + c.text.length, 0), seg: -1, column: false, fills: false,
    });
    const headCells = [{ x: items.find(i => i === headItems[0]).x, text: headItems.filter(i => i.x < firstX - 4).map(i => i.str.trim()).join(' ') },
        ...clusters.map((c, i) => ({ x: c.x, text: heads[i].str.trim() }))];
    const lines = [mk(headY, headCells), ...rows.map(r => mk(r.top, [{ x: Math.min(...labelItems.map(i => i.x)), text: r.text }, ...r.marks.map((t, i) => ({ x: clusters[i].x, text: t }))]))];
    return { remaining: items.filter(i => !used.has(i)), lines, top: headY };
}

/** Index where a page's trailing run of small-print, single-cell lines (footnotes) begins; -1 if none. */
function footnoteStart(lines, body) {
    let i = lines.length;
    while (i > 0 && lines[i - 1].size < body * 0.9 && lines[i - 1].cells.length < 2) i--;
    // real footnotes open with a marker ("1 ", "a. ", "*"); other small print (chart captions) is left alone
    return i > 0 && i < lines.length && /^(\d{1,3}\s|[a-z]\.\s|[*†‡¹²³])/.test(lines[i].text.trim()) ? i : -1;
}

/** Footnote lines → one block per note ("1 text…", "a. text…"), wrapped lines re-joined. */
function footnoteBlocks(lines) {
    const blocks = [];
    for (const l of lines) {
        const t = l.text.trim();
        if (!blocks.length || /^([a-z]\.|\d{1,3})\s/.test(t)) blocks.push(t);
        else blocks[blocks.length - 1] = /[A-Za-z]-$/.test(blocks[blocks.length - 1]) && /^[a-z]/.test(t)
            ? blocks[blocks.length - 1].slice(0, -1) + t : `${blocks[blocks.length - 1]} ${t}`;
    }
    return blocks;
}

/** True when line `li` is the first or middle line of a row label whose figures sit on a later line (within 3 lines). */
function labelContinuesIntoRow(lines, li, cols) {
    let from = lines[li];
    for (let j = li + 1; j < Math.min(lines.length, li + 4); j++) {
        const n = lines[j];
        if (Math.abs(n.x - from.x) >= 2 || from.y - n.y > from.size * 1.4 || n.seg !== from.seg) return false;
        if (n.cells.length === cols) return true;
        if (n.cells.length !== 1 || /[.!?:]$/.test(n.text)) return false;
        from = n;
    }
    return false;
}

/** A vertical chart axis comes out as one bare number per paragraph (180, 160, 140 …): drop runs with a constant step. */
function dropAxisTicks(blocks) {
    const TICK_RE = /^[£$€]?(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)[%mk]?$/;
    const val = raw => {
        const b = raw.replace(/^(\d{1,2}) (\d{1,2})$/, '$1$2'); // digits split by the PDF ("14 0")
        return TICK_RE.test(b) ? Number(TICK_RE.exec(b)[1].replace(/,/g, '')) : NaN;
    };
    const drop = new Set();
    for (let i = 0; i < blocks.length;) {
        let j = i;
        while (j < blocks.length && !Number.isNaN(val(blocks[j]))) j++;
        // longest prefix of the run [i, j) with a constant non-zero step
        if (j - i >= 4) {
            let k = i + 2;
            const step = val(blocks[i + 1]) - val(blocks[i]);
            while (k < j && val(blocks[k]) - val(blocks[k - 1]) === step) k++;
            if (step !== 0 && k - i >= 4) for (let m = i; m < k; m++) drop.add(m);
            i = Math.max(k, i + 1);
        } else i = Math.max(j, i + 1);
    }
    return blocks.filter((_, idx) => !drop.has(idx));
}

function pdfLayoutToMarkdown(pageItems) {
    // Each page becomes lines in reading order; `seg` marks column/band boundaries so that text
    // never runs on from one column into an unrelated block.
    const pages = stripPageFurniture(pageItems.map(p => {
        const matrix = extractMatrix(p.items);
        const lines = splitColumnLines(matrix ? matrix.remaining : p.items);
        if (matrix) {
            const at = lines.findIndex(l => l.y < matrix.top);
            lines.splice(at < 0 ? lines.length : at, 0, ...matrix.lines);
        }
        return lines;
    }));
    const body = dominantSize(pages);


    // Distinct heading sizes, largest first → H1..H4
    const headingSizes = [...new Set(
        pages.flat().filter(l => l.size >= body * 1.15 && l.text.length <= 160).map(l => Math.round(l.size))
    )].sort((a, b) => b - a);
    const headingLevel = l => {
        if (l.text.includes(' … ')) return 0; // contents-page entry with dot leaders
        const isBig = l.size >= body * 1.15 && l.text.length <= 160;
        const isBoldLabel = l.bold && l.size >= body * 0.98 && l.text.length <= 80 && l.cells.length === 1 && !/[.,;:]$/.test(l.text);
        // Council-report style numbered section titles: "3.0 Background and Key Issues"
        if (/^\d{1,2}\.0\s+[A-Z][^.]{2,80}$/.test(l.text) && l.cells.length === 1) return 2;
        if (isBig) return Math.min(headingSizes.indexOf(Math.round(l.size)) + 1, 4) || 1;
        if (isBoldLabel) return Math.min(headingSizes.length + 1, 4);
        return 0;
    };

    const out = [];
    let para = null; // { text, lastY, size }
    let list = null; // current list item being built
    let tableRowsBuf = [];

    // Footnotes at the foot of a page that interrupt a paragraph are held back until it finishes.
    let deferredNotes = [];
    const flushPara = () => {
        if (para) { out.push(para.text); para = null; }
        if (deferredNotes.length) { out.push(...deferredNotes); deferredNotes = []; }
    };
    let lastListIdx = -1;
    let demotedIdx = -1; // index in `out` of a heading run that turned out to be a paragraph
    const flushList = () => {
        if (!list) return;
        const text = list.lines.join('\n');
        // consecutive list items form one list, even when the PDF spaces them out
        if (lastListIdx === out.length - 1 && lastListIdx >= 0) out[lastListIdx] += `\n${text}`;
        else { out.push(text); lastListIdx = out.length - 1; }
        list = null;
    };
    const flushTable = () => {
        if (!tableRowsBuf.length) return;
        if (tableRowsBuf.length >= 2) out.push(renderTable(tableRowsBuf));
        else out.push(tableRowsBuf[0].join('  '));
        tableRowsBuf = [];
    };
    const flushAll = () => { flushPara(); flushList(); flushTable(); };

    const join = (a, b) => (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b) ? a.slice(0, -1) + b : `${a} ${b}`);

    for (const pageLines of pages) {
        let lines = pageLines;
        const noteStart = footnoteStart(pageLines, body);
        if (noteStart > 0) lines = pageLines.slice(0, noteStart);
        let prev = null;
        // A paragraph may run over a page break, but not into a running head or after a finished sentence.
        const first = lines[0];
        if (para && first && (/[.!?:)”"]$/.test(para.text) || (/[A-Z]/.test(first.text) && first.text === first.text.toUpperCase()))) {
            flushPara();
        }
        let labelPrefix = '';
        for (let li = 0; li < lines.length; li++) {
            const l = lines[li];
            const gap = prev ? prev.y - l.y : 0;
            const segBreak = prev && prev.seg !== l.seg;
            // A column that carries on from the bottom of the previous one (no full stop) is one paragraph
            const unfinished = segBreak && !/[.!?:)”"]$/.test(prev.text.trim());
            const columnContinues = unfinished && ((prev.column && l.column && prev.fills) || /^[a-z]/.test(l.text));
            const bigGap = prev && (segBreak ? !columnContinues : gap > Math.max(prev.size, l.size) * 1.9);
            if (segBreak) flushTable();
            const level = headingLevel(l);
            // A lone line of five or more bare numbers is a chart axis ("2000 2005 2010 ..."), not text
            if (!tableRowsBuf.length && AXIS_RE.test(l.text.trim())) continue;
            const tabular = l.cells.length >= 2 && !BULLET_RE.test(l.text);

            if (tabular) {
                flushPara(); flushList();
                const cols = l.cells.length;
                if (tableRowsBuf.length && tableRowsBuf[0].length !== cols) flushTable();
                const row = l.cells.map(c => c.text);
                if (labelPrefix) { row[0] = join(labelPrefix, row[0]); labelPrefix = ''; }
                tableRowsBuf.push(row);
                prev = l;
                continue;
            }
            // the head of a wrapped row label whose figures sit on its last line
            if (tableRowsBuf.length && l.cells.length === 1 && !level && !BULLET_RE.test(l.text) && !/[.!?:]$/.test(l.text)
                && !(prev && prev.seg !== l.seg) && labelContinuesIntoRow(lines, li, tableRowsBuf[0].length)) {
                labelPrefix = labelPrefix ? join(labelPrefix, l.text) : l.text;
                prev = l;
                continue;
            }
            // the tail of a wrapped row label ("services") belongs to the row above it
            if (tableRowsBuf.length && l.cells.length === 1 && /^[a-z[]/.test(l.text) && prev && prev.cells.length >= 2
                && Math.abs(l.x - prev.x) < 2 && gap <= l.size * 1.4 && !bigGap) {
                const row = tableRowsBuf[tableRowsBuf.length - 1];
                row[0] = join(row[0], l.text);
                prev = { ...prev, y: l.y };
                continue;
            }
            flushTable();

            if (level) {
                flushPara(); flushList();
                const last = out[out.length - 1];
                // Heading levels are capped, so different sizes can share a level: also require the same size.
                const continues = prev && !bigGap && headingLevel(prev) === level && Math.abs(prev.size - l.size) < 1;
                // Large-print body text (forewords, pull-quotes) sets every line "big": once a run
                // is too long to be a heading it is really a paragraph, so demote it.
                if (continues && last !== undefined && out.length - 1 === demotedIdx) {
                    out[demotedIdx] = join(last, l.text);
                } else if (continues && last && last.startsWith('#'.repeat(level) + ' ')) {
                    const merged = join(last, l.text);
                    if (merged.length - level - 1 > MAX_HEADING_CHARS) {
                        out[out.length - 1] = merged.slice(level + 1);
                        demotedIdx = out.length - 1;
                    } else {
                        out[out.length - 1] = merged;
                    }
                } else {
                    out.push(`${'#'.repeat(level)} ${l.text}`);
                }
            } else {
                const bullet = BULLET_RE.exec(l.text);
                const numbered = !bullet && NUMBERED_RE.exec(l.text);
                if (bullet || numbered) {
                    flushPara(); flushList();
                    const marker = bullet ? '-' : numbered[1].replace(/^\(|\)$/g, m => (m === ')' ? '.' : ''));
                    list = { x: l.x, lines: [`${marker} ${(bullet || numbered)[2]}`] };
                } else if (list && !bigGap && (l.x > list.x || /^[a-z]/.test(l.text))) {
                    // wrapped continuation of the previous list item
                    const i = list.lines.length - 1;
                    list.lines[i] = join(list.lines[i], l.text);
                } else {
                    flushList();
                    if (para && !bigGap) para.text = join(para.text, l.text);
                    else { flushPara(); para = { text: l.text }; }
                }
            }
            prev = l;
        }
        // Paragraphs may continue across a page break, so only close structures that cannot.
        flushTable();
        flushList();
        if (noteStart > 0) {
            const notes = footnoteBlocks(pageLines.slice(noteStart));
            if (para) deferredNotes.push(...notes);
            else out.push(...notes);
        }
    }
    flushAll();
    return tidyMarkdown(dropAxisTicks(out.map(demoteSentenceHeading).filter(Boolean)).join('\n\n'));
}

// ─── Converter registry (the MarkItDown "plugin" idea) ───────────────────────

/**
 * Each converter: { id, accepts(contentType, url) → boolean }.
 * The actual conversion needs injected libraries, see convertToMarkdown.
 */
const OOXML = 'application/vnd.openxmlformats-officedocument';
const CONVERTERS = [
    { id: 'pdf', accepts: (ct, url) => ct.includes('application/pdf') || url.endsWith('.pdf') },
    { id: 'docx', accepts: (ct, url) => ct.includes(`${OOXML}.wordprocessingml.document`) || url.endsWith('.docx') },
    { id: 'xlsx', accepts: (ct, url) => ct.includes(`${OOXML}.spreadsheetml.sheet`) || url.endsWith('.xlsx') },
    { id: 'pptx', accepts: (ct, url) => ct.includes(`${OOXML}.presentationml.presentation`) || url.endsWith('.pptx') },
    { id: 'csv', accepts: (ct, url) => /text\/(csv|tab-separated-values)/.test(ct) || /\.(csv|tsv)$/.test(url) },
    {
        id: 'html',
        accepts: (ct, url) => ct.includes('text/html') || ct.includes('application/xhtml+xml') || /\.html?$/.test(url),
    },
];

function detectConverter(contentType, url) {
    const ct = (contentType || '').toLowerCase();
    const u = (url || '').toLowerCase().split('?')[0];
    return CONVERTERS.find(c => c.accepts(ct, u))?.id || null;
}

/** Crude Markdown → plain text for format="text" on converters that natively produce Markdown. */
function markdownToPlainText(md) {
    return md
        .replace(/^\|\s*(:?-{3,}:?\s*\|\s*)+$\n?/gm, '')
        .replace(/^\|\s*(.*?)\s*\|$/gm, (_, row) => row.split(/\s*(?<!\\)\|\s*/).join('\t'))
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/!\[([^\]]*)\]/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/(\*\*|\*|`)/g, '')
        .replace(/\\([\\`*_[\]|])/g, '$1')
        .replace(/<!--.*?-->\n*/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

module.exports = {
    splitColumns,
    markdownToPlainText,
    htmlToMarkdown,
    htmlPageToMarkdown,
    docxToMarkdown,
    createPdfPageRenderer,
    pdfLayoutToMarkdown,
    renderTable,
    detectConverter,
    CONVERTERS,
};
