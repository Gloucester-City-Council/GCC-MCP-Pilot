'use strict';

const {
    htmlToMarkdown,
    docxToMarkdown,
    pdfLayoutToMarkdown,
    detectConverter,
} = require('../lib/doc-to-markdown');

describe('htmlToMarkdown (DOCX route, as in MarkItDown)', () => {
    it('converts headings, emphasis, links and escapes markdown characters', () => {
        const md = htmlToMarkdown('<h1>Title</h1><p>Some <strong>bold</strong>, <em>italic</em> &amp; <a href="https://x.test">link</a> a*b</p>');
        expect(md).toBe('# Title\n\nSome **bold**, *italic* & [link](https://x.test) a\\*b');
    });

    it('converts nested lists', () => {
        const md = htmlToMarkdown('<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul><ol><li>A</li><li>B</li></ol>');
        expect(md).toBe('- One\n  - Nested\n- Two\n\n1. A\n2. B');
    });

    it('converts tables with a header row and escapes pipes', () => {
        const md = htmlToMarkdown('<table><tr><td>Name</td><td>Fee</td></tr><tr><td>a|b</td><td>£5</td></tr></table>');
        expect(md).toBe('| Name | Fee |\n| --- | --- |\n| a\\|b | £5 |');
    });

    it('never emits image data, only alt text', () => {
        const md = htmlToMarkdown('<p>x <img src="data:image/png;base64,AAAA" alt="Logo"/></p>');
        expect(md).not.toMatch(/base64/);
        expect(md).toContain('![Logo]');
    });
});

describe('docxToMarkdown', () => {
    it('uses mammoth.convertToHtml and surfaces warnings', async () => {
        const mammoth = {
            images: { imgElement: jest.fn(fn => fn) },
            convertToHtml: jest.fn().mockResolvedValue({ value: '<h2>Hi</h2><p>there</p>', messages: [{ message: 'w1' }] }),
        };
        const out = await docxToMarkdown(Buffer.from('x'), mammoth);
        expect(out).toEqual({ markdown: '## Hi\n\nthere', warnings: ['w1'] });
    });
});

describe('pdfLayoutToMarkdown', () => {
    const item = (str, x, y, size = 10, width = str.length * size * 0.5) => ({ str, x, y, size, width, bold: false });

    it('detects headings by relative font size, lists, and re-joins wrapped lines', () => {
        const md = pdfLayoutToMarkdown([{
            page: 1,
            items: [
                item('Big Title', 50, 700, 20),
                item('This is a para-', 50, 670),
                item('graph that wraps here.', 50, 658),
                item('• First point', 50, 630),
                item('• Second point', 50, 618),
                item('More body text to anchor the body size so it dominates the page.', 50, 580),
                item('And a little more body text to be sure of the dominant size.', 50, 568),
            ],
        }]);
        expect(md).toContain('# Big Title');
        expect(md).toContain('This is a paragraph that wraps here.');
        expect(md).toContain('- First point\n- Second point');
    });

    it('renders rows sharing a column layout as a table', () => {
        const md = pdfLayoutToMarkdown([{
            page: 1,
            items: [
                item('Band', 50, 700), item('Rate', 300, 700),
                item('A', 50, 688), item('1.5', 300, 688),
                item('B', 50, 676), item('2.5', 300, 676),
            ],
        }]);
        expect(md).toBe('| Band | Rate |\n| --- | --- |\n| A | 1.5 |\n| B | 2.5 |');
    });

    it('drops repeating headers/footers and bare page numbers', () => {
        const page = n => ({
            page: n,
            items: [
                item('GCC Cabinet Report', 50, 780),
                item('Gloucester City Council', 50, 768),
                item(`Real content for page ${n} goes in the middle here`, 50, 400),
                ...[1, 2, 3, 4, 5].map(i => item(`Body line ${i} of unique page ${n} text here`, 50, 388 - i * 12)),
                item(String(n), 300, 30),
            ],
        });
        const md = pdfLayoutToMarkdown([page(1), page(2), page(3)]);
        expect(md).not.toContain('GCC Cabinet Report');
        expect(md).toContain('Real content for page 2');
        expect(md).not.toMatch(/^3$/m);
    });
});

describe('detectConverter', () => {
    it('matches by content type or extension, ignoring the query string', () => {
        expect(detectConverter('application/pdf', 'https://a/b')).toBe('pdf');
        expect(detectConverter('', 'https://a/b.docx?x=1')).toBe('docx');
        expect(detectConverter('application/msword', 'https://a/b.doc')).toBeNull();
    });
});

describe('pdfLayoutToMarkdown large-print body text', () => {
    const item = (str, x, y, size = 10) => ({ str, x, y, size, width: str.length * size * 0.5, bold: false });

    it('does not turn a long run of larger-font lines into a heading', () => {
        const long = Array.from({ length: 8 }, (_, i) => item(`This foreword line number ${i} runs long enough to add up to a paragraph`, 50, 700 - i * 16, 14));
        const body = Array.from({ length: 20 }, (_, i) => item(`Normal body text line ${i} sits here at the usual small size for the document`, 50, 400 - i * 12, 10));
        const md = pdfLayoutToMarkdown([{ page: 1, items: [item('Real Title', 50, 780, 24), ...long, ...body] }]);
        expect(md).toContain('# Real Title');
        expect(md).not.toMatch(/^#+ This foreword/m);
        expect(md).toContain('This foreword line number 0 runs long');
        expect(md).toContain('line number 7 runs long');
    });
});

describe('pdfLayoutToMarkdown labels and off-page glyphs', () => {
    const item = (str, x, y, size = 10) => ({ str, x, y, size, width: str.length * size * 0.5, bold: false });
    const bodyLines = Array.from({ length: 20 }, (_, i) => item(`Normal body text line ${i} sits here at the usual small size for the document`, 50, 300 - i * 12, 10));
    const foreword = Array.from({ length: 8 }, (_, i) => item(`This foreword line number ${i} runs long enough to add up to a paragraph`, 50, 700 - i * 16, 14));

    it('keeps a larger "Foreword" label as its own heading, not merged into large-print body text', () => {
        const md = pdfLayoutToMarkdown([{ page: 1, items: [item('Foreword', 50, 740, 26), ...foreword, ...bodyLines] }]);
        expect(md).toMatch(/^#+ Foreword$/m);
        expect(md).toMatch(/^This foreword line number 0 /m);
        expect(md).not.toContain('Foreword This foreword');
    });

    it('drops text positioned outside the page box but keeps on-page text', async () => {
        const { createPdfPageRenderer } = require('../lib/doc-to-markdown');
        const sink = [];
        const mk = (str, x, y) => ({ str, transform: [9, 0, 0, 9, x, y], width: 5, fontName: 'f' });
        await createPdfPageRenderer(sink)({
            pageNumber: 1,
            view: [0, 0, 595, 842],
            getTextContent: async () => ({ items: [mk('k', 595.6, 10), mk('sd', -17, 813), mk('kg', 300, 400), mk('Real text', 50, 700), mk('k', 0.3, 10.5), mk('3', 300, 10.5), mk('a', 300, 400)] }),
        });
        expect(sink[0].items.map(i => i.str)).toEqual(['kg', 'Real text', '3', 'a']);
    });
});

describe('pdfLayoutToMarkdown large-print sentences', () => {
    const item = (str, x, y, size = 10) => ({ str, x, y, size, width: str.length * size * 0.5, bold: false });
    const body = Array.from({ length: 20 }, (_, i) => item(`Normal body text line ${i} sits here at the usual small size for the document`, 50, 200 - i * 12, 10));

    it('keeps real titles as headings but demotes large-print sentences, quotes and long lines', () => {
        const md = pdfLayoutToMarkdown([{
            page: 1,
            items: [
                item('Our recommendations', 50, 800, 20),
                item('Lost opportunities – What could go wrong?', 50, 760, 20),
                item('Economic dynamism is not confined to the capital or core cities.', 50, 720, 20),
                item('“Allow us to move into the future instead of being held back by the past', 50, 680, 20),
                item('“”', 50, 600, 20),
                item('and communities to connect”', 50, 560, 20),
                item('By reforming outmoded boundaries so cities can plan and deliver across the real places where people live, work and move.', 50, 520, 20),
                ...body,
            ],
        }]);
        expect(md).toMatch(/^#+ Our recommendations$/m);
        expect(md).toMatch(/^#+ Lost opportunities – What could go wrong\?$/m);
        expect(md).toMatch(/^Economic dynamism is not confined to the capital or core cities\.$/m);
        expect(md).toMatch(/^“Allow us to move/m);
        expect(md).toMatch(/^By reforming outmoded/m);
        expect(md).not.toMatch(/^#+ (Economic dynamism|“Allow|By reforming|and communities)/m);
        expect(md).not.toMatch(/^#* *“”$/m);
    });
});

describe('splitColumns / pdfLayoutToMarkdown column handling', () => {
    const { splitColumns } = require('../lib/doc-to-markdown');
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    // a text column: n long lines starting at (x, top)
    const column = (label, x, top, n = 12) => Array.from({ length: n }, (_, i) =>
        item(`${label} line ${i} of flowing text that is long enough to fill`, x, top - i * 12, 10, 200));

    it('reads each column top to bottom instead of interleaving lines across the gutter', () => {
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...column('Left', 50, 700), ...column('Right', 330, 700)] }]);
        expect(md.indexOf('Left line 11')).toBeGreaterThan(-1);
        expect(md.indexOf('Left line 11')).toBeLessThan(md.indexOf('Right line 0'));
    });

    it('treats a full-width title as a band separator: title, then left column, then right column', () => {
        const title = item('A Full Width Title Across The Page', 50, 780, 20, 480);
        const md = pdfLayoutToMarkdown([{ page: 1, items: [title, ...column('Left', 50, 740), ...column('Right', 330, 740)] }]);
        expect(md.indexOf('Full Width Title')).toBeLessThan(md.indexOf('Left line 0'));
        expect(md.indexOf('Left line 11')).toBeLessThan(md.indexOf('Right line 0'));
    });

    it('reads three columns left to right', () => {
        const items = [...column('One', 40, 700), ...column('Two', 230, 700), ...column('Three', 420, 700)]
            .map(i => ({ ...i, width: 150 }));
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md.indexOf('One line 11')).toBeLessThan(md.indexOf('Two line 0'));
        expect(md.indexOf('Two line 11')).toBeLessThan(md.indexOf('Three line 0'));
    });

    it('does not split a table of short cells that merely line up', () => {
        const rows = Array.from({ length: 12 }, (_, i) => [item(`Item ${i}`, 50, 700 - i * 14, 10, 40), item(`${i}.50`, 330, 700 - i * 14, 10, 30)]).flat();
        expect(splitColumns(rows).every(s => !s.column)).toBe(true);
        const md = pdfLayoutToMarkdown([{ page: 1, items: rows }]);
        expect(md).toContain('| Item 0 | 0.50 |');
    });

    it('leaves ordinary single-column pages alone', () => {
        const lines = Array.from({ length: 30 }, (_, i) => item(`Single column line ${i} that runs most of the way across the page width here`, 50, 750 - i * 12, 10, 480));
        expect(splitColumns(lines)).toHaveLength(1);
        expect(splitColumns(lines)[0].column).toBe(false);
    });

    it('joins a paragraph that runs from the bottom of one column to the top of the next', () => {
        const left = column('Left', 50, 700).map((l, i, a) => (i === a.length - 1 ? { ...l, str: 'and the sentence carries on over the page into the next column without a stop' } : l));
        const right = column('Right', 330, 700).map((l, i) => (i === 0 ? { ...l, str: 'the next column and finishes here.' } : l));
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...left, ...right] }]);
        expect(md).toContain('without a stop the next column and finishes here.');
    });
});

describe('page furniture, spaced years and page-break paragraphs', () => {
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const body = (n, tag) => Array.from({ length: 8 }, (_, i) => item(`Unique ${tag} page ${n} body line ${i} with enough words to look real`, 50, 700 - i * 14, 10, 400));

    it('strips different running heads on odd and even pages (books and reports)', () => {
        const pages = Array.from({ length: 10 }, (_, k) => ({
            page: k + 1,
            items: [
                ...body(k + 1, 'x'),
                ...(k % 2 === 0
                    ? [item(String(k + 1), 28, 26), item('A Case for Cities', 50, 26)]
                    : [item('Inner Circle Consulting', 400, 26), item(String(k + 1), 560, 26)]),
            ],
        }));
        const md = pdfLayoutToMarkdown(pages);
        expect(md).not.toMatch(/A Case for Cities/);
        expect(md).not.toMatch(/Inner Circle Consulting/);
        expect(md).toContain('Unique x page 7 body line 3');
    });

    it('strips the shared footer from a short divider page too', () => {
        const full = k => ({ page: k, items: [...body(k, 'x'), item(String(k), 28, 26), item('A Case for Cities', 50, 26)] });
        const divider = { page: 3, items: [item('PART TWO', 50, 400, 30), item('3', 28, 26), item('A Case for Cities', 50, 26)] };
        const md = pdfLayoutToMarkdown([full(1), full(2), divider, full(4), full(5), full(6)]);
        expect(md).toContain('PART TWO');
        expect(md).not.toContain('A Case for Cities');
    });

    it('joins years that the PDF stored as separate digit groups, but leaves other numbers alone', async () => {
        const { createPdfPageRenderer } = require('../lib/doc-to-markdown');
        const sink = [];
        const mk = (str, x, y) => ({ str, transform: [10, 0, 0, 10, x, y], width: 30, fontName: 'f' });
        await createPdfPageRenderer(sink)({
            pageNumber: 1,
            view: [0, 0, 595, 842],
            getTextContent: async () => ({ items: [mk('2 0 11', 150, 500), mk('2 014', 150, 470), mk('1 2 3 4', 150, 440), mk('20 12 homes', 150, 410), mk('19 85', 150, 380)] }),
        });
        expect(sink[0].items.map(i => i.str)).toEqual(['2011', '2014', '1 2 3 4', '20 12 homes', '1985']);
    });

    it('starts a new paragraph at a page break after a finished sentence, but continues an unfinished one', () => {
        const page = (n, firstLine, lastLine) => ({
            page: n,
            items: [item(firstLine, 50, 700, 10, 400), ...Array.from({ length: 6 }, (_, i) => item(`Filler body line ${n}-${i} of reasonably long ordinary text`, 50, 680 - i * 14, 10, 400)), item(lastLine, 50, 590, 10, 400)],
        });
        const done = pdfLayoutToMarkdown([page(1, 'Start of page one text here', 'The sentence ends here.'), page(2, 'Next page starts a new idea', 'Final line of the page here.')]);
        expect(done).toContain('The sentence ends here.\n\nNext page starts');
        const unfinished = pdfLayoutToMarkdown([page(1, 'Start of page one text here', 'and the sentence carries on over'), page(2, 'to the next page and ends there.', 'Final line of the page here.')]);
        expect(unfinished).toContain('carries on over to the next page');
        const label = pdfLayoutToMarkdown([page(1, 'Start of page one text here', 'and the sentence carries on over'), page(2, 'MAKING THE CASE', 'Final line of the page here.')]);
        expect(label).toContain('carries on over\n\nMAKING THE CASE');
    });
});

describe('section running heads, chart axes, text beside charts, continuation across blocks', () => {
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const body = (n, top = 700) => Array.from({ length: 8 }, (_, i) => item(`Unique page ${n} body line ${i} with enough words to look real`, 50, top - i * 14, 10, 400));

    it('drops a section label printed in the same place on 3+ pages, keeps one that appears twice', () => {
        const pages = Array.from({ length: 8 }, (_, k) => ({
            page: k + 1,
            items: [...body(k + 1), ...(k < 4 ? [item('MAKING THE CASE', 28, 808, 9)] : k < 6 ? [item('KEY FACTS', 28, 808, 9)] : [])],
        }));
        const md = pdfLayoutToMarkdown(pages);
        expect(md).not.toContain('MAKING THE CASE');
        expect(md).toContain('KEY FACTS');
    });

    it('drops a lone line of bare numbers (chart axis) but keeps a numeric row inside a table', () => {
        const axis = [item('2000', 50, 400), item('2005', 120, 400), item('2010', 190, 400), item('2015', 260, 400), item('2020', 330, 400)];
        const table = [
            item('Band', 50, 300), item('A', 200, 300), item('B', 300, 300), item('C', 400, 300),
            item('Total', 50, 286), item('1', 200, 286), item('2', 300, 286), item('3', 400, 286),
        ];
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...body(1), ...axis, ...table] }]);
        expect(md).not.toMatch(/2000\s+2005/);
        expect(md).toContain('| Total | 1 | 2 | 3 |');
    });

    it('splits flowing text beside a chart whose rows do not line up, but not a table with one long-text column', () => {
        const { splitColumns } = require('../lib/doc-to-markdown');
        const text = Array.from({ length: 10 }, (_, i) => item(`Right column flowing prose line ${i} that is long enough to count here`, 330, 700 - i * 12, 10, 200));
        const chart = Array.from({ length: 10 }, (_, i) => item(`L${i}`, 60, 695.5 - i * 17, 8, 12));
        expect(splitColumns([...text, ...chart]).some(s => s.column)).toBe(true);

        const rows = Array.from({ length: 10 }, (_, i) => [
            item(`Description of item ${i} which is a long sentence of ordinary prose text`, 50, 700 - i * 14, 10, 220),
            item(`${i}.00`, 330, 700 - i * 14, 10, 30),
        ]).flat();
        expect(splitColumns(rows).some(s => s.column)).toBe(false);
    });

    it('keeps one paragraph when a block ends mid-sentence and the next starts in lower case', () => {
        const wide = item('The legacy of this policymaking is a system that manages', 50, 700, 10, 480);
        const left = Array.from({ length: 12 }, (_, i) => item(i === 0 ? 'decline rather than shaping growth. Left col line' : `Left line ${i} of flowing text that is long enough to fill`, 50, 660 - i * 12, 10, 200));
        const right = Array.from({ length: 12 }, (_, i) => item(`Right line ${i} of flowing text that is long enough to fill`, 330, 660 - i * 12, 10, 200));
        const md = pdfLayoutToMarkdown([{ page: 1, items: [wide, ...left, ...right] }]);
        expect(md).toContain('a system that manages decline rather than shaping growth.');
    });
});

describe('text beside a chart whose tick labels cross the gutter', () => {
    const { splitColumns } = require('../lib/doc-to-markdown');
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const prose = (label, x, top, n = 10) => Array.from({ length: n }, (_, i) => item(`${label} flowing prose line ${i} that is long enough to count here`, x, top - i * 12, 10, 200));

    it('is not blocked by short axis ticks that run across the gap, and keeps ticks out of the prose', () => {
        const ticks = ['0–4', '5–9', '10–14', '15–19', '20–24', '25–29', '30–34', '35–39'].map((t, i) => item(t, 100 + i * 45, 40, 8, 25));
        const items = [...prose('Right', 330, 700), ...Array.from({ length: 6 }, (_, i) => item(`${i * 2}`, 60, 650.5 - i * 31, 8, 10)), ...ticks];
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(splitColumns(items).some(s => s.column)).toBe(true);
        // the prose stays one clean block: no tick label (or chart number) lands inside it
        const block = md.slice(md.indexOf('Right flowing prose line 0'), md.indexOf('line 9'));
        expect(block).not.toMatch(/\d–\d/);
        expect(block).not.toMatch(/\n\s*\d+\s*\n/);
    });

    it('does not mistake a short lower-case last line of a paragraph for a chart label', () => {
        const left = Array.from({ length: 10 }, (_, i) => item(i === 9 ? 'devolution.' : `Left prose line ${i} that is long enough to fill the column`, 50, 700 - i * 12, 10, i === 9 ? 55 : 200));
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...left, ...prose('Right', 330, 700)] }]);
        expect(md).toContain('devolution.');
        expect(md.indexOf('devolution.')).toBeLessThan(md.indexOf('Right flowing prose line 0'));
    });
});

describe('narrow gutters and spanning headings', () => {
    const { splitColumns } = require('../lib/doc-to-markdown');
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const col = (label, x, w, n = 14, top = 700) => Array.from({ length: n }, (_, i) =>
        item(`${label} flowing prose line ${i} of the column text`, x, top - i * 12, 10, w));

    it('is not vetoed by a heading that spans the gap or a line that overshoots it', () => {
        const heading = item('A heading set across the top of the left column', 50, 740, 14, 250); // runs past the gap
        const left = col('Left', 50, 200, 30);
        left[3] = { ...left[3], width: 201 }; // one justified line pokes 1pt past the column edge
        const items = [heading, ...left, ...col('Right', 265, 200, 30)];
        const segs = splitColumns(items);
        expect(segs.some(s => s.column)).toBe(true);
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md.indexOf('A heading set across')).toBeLessThan(md.indexOf('Left flowing prose line 0'));
        expect(md.indexOf('Left flowing prose line 29')).toBeLessThan(md.indexOf('Right flowing prose line 0'));
    });

    it('accepts a gap under 5pt only when many lines start exactly at the left edge and at the gap edge', () => {
        // 3pt gap, aligned starts on both sides: split
        const aligned = [...col('Left', 50, 200), ...col('Right', 253, 200)];
        expect(splitColumns(aligned).some(s => s.column)).toBe(true);
        // 3pt gap but ragged starts (no shared edges): not a column layout
        const ragged = [...col('Left', 50, 200), ...col('Right', 253, 200)].map((it, i) => ({ ...it, x: it.x + (i % 7) * 4 }));
        expect(splitColumns(ragged).some(s => s.column)).toBe(false);
    });
});

describe('footnotes and wrapped list-like lines', () => {
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const bodyLines = (n, last) => [
        ...Array.from({ length: 6 }, (_, i) => item(`Page ${n} ordinary body line ${i} of reasonably long text`, 50, 700 - i * 14, 10, 400)),
        item(last, 50, 610, 10, 400),
    ];

    it('holds page-foot footnotes back until the paragraph they interrupt has finished', () => {
        const md = pdfLayoutToMarkdown([
            { page: 1, items: [...bodyLines(1, 'and the argument carries on over'), item('1 First note text', 50, 90, 8, 200), item('2 Second note text', 50, 80, 8, 200)] },
            { page: 2, items: [item('to the next page and ends there.', 50, 700, 10, 400), ...bodyLines(2, 'Final line here.').slice(0, 5).map((l, i) => ({ ...l, y: 680 - i * 14 }))] },
        ]);
        expect(md).toContain('carries on over to the next page and ends there.');
        expect(md.indexOf('ends there.')).toBeLessThan(md.indexOf('1 First note text'));
        expect(md).toContain('1 First note text\n\n2 Second note text');
    });

    it('joins a wrapped "a." footnote line instead of starting a new paragraph', () => {
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...bodyLines(1, 'Last body line.'), item("a. Includes 'External Trading Accounts' and", 50, 90, 8, 300), item('other items that wrap on.', 50, 80, 8, 200)] }]);
        expect(md).toContain("a. Includes 'External Trading Accounts' and other items that wrap on.");
    });
});

describe('tick-matrix tables', () => {
    const item = (str, x, y, size = 12, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    it('rebuilds wrapped row descriptions with X marks under their column headings', () => {
        const items = [
            item('Detail', 54, 589, 12, 40), item('Foundation', 302, 589, 12, 60), item('Mayoral', 386, 589, 12, 45), item('Established', 469, 589, 12, 65),
            item('Access to a multi-departmental, long-term ', 54, 549, 12, 220), item('X ', 469, 542, 12, 10), item('integrated funding settlement', 54, 535, 12, 160),
            item('Long-term investment fund, with an agreed ', 54, 515, 12, 225), item('X ', 302, 508, 12, 10), item('X ', 386, 508, 12, 10), item('X ', 469, 508, 12, 10), item('annual allocation', 54, 501, 12, 85),
            item('Removal of gateway review', 54, 481, 12, 150), item('X ', 469, 474, 12, 10), item('after Gateway One', 54, 467, 12, 100),
            item('Single pot', 54, 447, 12, 60), item('X ', 302, 447, 12, 10), item('X ', 386, 447, 12, 10), item('X ', 469, 447, 12, 10),
        ];
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md).toContain('| Detail | Foundation | Mayoral | Established |');
        expect(md).toContain('| Access to a multi-departmental, long-term integrated funding settlement |  |  | X |');
        expect(md).toContain('| Long-term investment fund, with an agreed annual allocation | X | X | X |');
        expect(md).toContain('| Single pot | X | X | X |');
    });
});

describe('wrapped table row labels, dot leaders and control characters', () => {
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const row = (label, y, nums) => [item(label, 78, y, 10, 150), ...nums.map((n, i) => item(n, 261 + i * 56, y, 10, 25))];

    it('keeps figures centred between the lines of a wrapped row label and joins the label', () => {
        const items = [
            ...row('Housing (excluding HRA)', 325, ['1,038', '1,126', '1,149']),
            item('Cultural, environmental and ', 78, 303.3, 10, 125), ...['3,043', '3,735', '3,839'].map((n, i) => item(n, 261 + i * 56, 297.4, 10, 25)), item('planning', 78, 291.8, 10, 38),
            ...row('Police', 270, ['604', '704', '649']),
        ];
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md).toContain('| Cultural, environmental and planning | 3,043 | 3,735 | 3,839 |');
        expect(md).toContain('| Police | 604 | 704 | 649 |');
    });

    it('joins a label head onto the row whose figures are on its last line', () => {
        const items = [
            ...row('Housing (excluding HRA)', 340, ['1,038', '1,126', '1,149']),
            item('of this: number of dwellings not subject', 78, 320, 10, 190),
            ...row('to a discount or charged a premium', 308, ['15,762', '15,812', '15,911']).map(i => (i.x > 200 ? { ...i, x: i.x + 30 } : i)),
            ...row('Police', 288, ['604', '704', '649']),
        ].map(i => (i.x > 200 ? { ...i, x: 261 + Math.round((i.x - 261) / 56) * 56 } : i));
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md).toContain('| of this: number of dwellings not subject to a discount or charged a premium |');
    });

    it('turns dot-leader contents entries into plain lines, not headings, and strips control characters', () => {
        const items = [
            item('Contents', 50, 700, 20),
            item('3.1 Summary of revenue expenditure .......................... 29', 50, 660, 16, 400),
            ...Array.from({ length: 6 }, (_, i) => item(`Body text line ${i} with enough words to anchor the size`, 50, 620 - i * 12, 10, 380)),
        ];
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md).toContain('3.1 Summary of revenue expenditure … 29');
        expect(md).not.toMatch(/^#+ 3\.1/m);
    });

    it('strips control characters from extracted text', async () => {
        const { createPdfPageRenderer } = require('../lib/doc-to-markdown');
        const sink = [];
        await createPdfPageRenderer(sink)({
            pageNumber: 1,
            view: [0, 0, 595, 842],
            getTextContent: async () => ({ items: [{ str: 'to 2024-25\b', transform: [10, 0, 0, 10, 50, 700], width: 40, fontName: 'f' }] }),
        });
        expect(sink[0].items.map(i => i.str)).toEqual(['to 2024-25']);
    });
});

describe('suppressed-value cells, three-line labels, note-marker tails and vertical axes', () => {
    const item = (str, x, y, size = 10, width) => ({ str, x, y, size, width: width ?? str.length * size * 0.5, bold: false });
    const nums = (arr, y) => arr.map((n, i) => item(n, 261 + i * 56, y, 10, 25));

    it('keeps [z] markers as cells and joins a note-marker tail and a three-line label into one row', () => {
        const items = [
            item('Housing', 78, 340, 10, 60), ...nums(['1', '2', '3'], 340),
            item('of which are second homes charged a', 78, 320, 10, 150), ...nums(['[z]', '[z]', '170'], 314.1), item('premium [note 4]', 78, 308.5, 10, 90), item('[note 6]', 78, 297, 10, 40),
            item('of this: number of dwellings', 78, 276, 10, 140), item('not subject to a discount', 78, 264.5, 10, 120), ...nums(['15,762', '15,812', '15,911'], 264.5),
            item('Police', 78, 244, 10, 40), ...nums(['604', '704', '649'], 244),
        ];
        const md = pdfLayoutToMarkdown([{ page: 1, items }]);
        expect(md).toContain('| of which are second homes charged a premium [note 4] [note 6] | [z] | [z] | 170 |');
        expect(md).toContain('| of this: number of dwellings not subject to a discount | 15,762 | 15,812 | 15,911 |');
    });

    it('drops a vertical axis of evenly stepped bare numbers but keeps irregular lists of numbers', () => {
        const axis = (vals, y0) => vals.map((v, i) => item(String(v), 40, y0 - i * 40, 9, 20));
        const prose = Array.from({ length: 6 }, (_, i) => item(`Body paragraph line ${i} that carries real sentences for the page`, 100, 740 - i * 12, 10, 380));
        const md = pdfLayoutToMarkdown([{ page: 1, items: [...prose, ...axis([180, 160, 140, 120, 100], 600), ...axis([24, 23, 22, 20], 300)] }]);
        expect(md).not.toMatch(/^160$/m);
        expect(md).toMatch(/^23$/m);
    });
});
