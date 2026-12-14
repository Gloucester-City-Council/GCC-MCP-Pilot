'use strict';

const JSZip = require('jszip');
const { csvToMarkdown, xlsxToMarkdown, pptxToMarkdown } = require('../lib/office-to-markdown');
const { htmlPageToMarkdown, htmlToMarkdown, markdownToPlainText, detectConverter } = require('../lib/doc-to-markdown');

async function zipOf(files) {
    const zip = new JSZip();
    for (const [name, body] of Object.entries(files)) zip.file(name, body);
    return zip.generateAsync({ type: 'nodebuffer' });
}

const REL = (items) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items}</Relationships>`;

describe('csvToMarkdown', () => {
    it('handles quotes, embedded delimiters/newlines and BOM', () => {
        const { markdown, rowCount } = csvToMarkdown('﻿name,note\r\n"Smith, J","said ""hi""\nthere"\r\nLee,ok\r\n');
        expect(rowCount).toBe(2);
        expect(markdown).toBe('| name | note |\n| --- | --- |\n| Smith, J | said "hi" there |\n| Lee | ok |');
    });

    it('sniffs semicolon and tab delimiters', () => {
        expect(csvToMarkdown('a;b\n1;2').delimiter).toBe(';');
        expect(csvToMarkdown('a\tb\n1\t2').delimiter).toBe('\t');
    });

    it('caps very long tables and says how many rows were omitted', () => {
        const rows = ['x', ...Array.from({ length: 1200 }, (_, i) => String(i))].join('\n');
        const { markdown, rowCount } = csvToMarkdown(rows);
        expect(rowCount).toBe(1200);
        expect(markdown).toContain('_… 200 more rows omitted._');
    });
});

describe('xlsxToMarkdown', () => {
    it('renders visible sheets as tables with shared strings, dates, booleans; skips hidden', async () => {
        const buf = await zipOf({
            'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="Fees" sheetId="1" r:id="rId1"/><sheet name="Secret" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
            'xl/_rels/workbook.xml.rels': REL('<Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x/worksheet" Target="worksheets/sheet2.xml"/>'),
            'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Date</t></si><si><r><t>Bin </t></r><r><t>collection</t></r></si></sst>',
            'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
            'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
                + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Paid</t></is></c></row>'
                + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>45292</v></c><c r="C2" t="b"><v>1</v></c></row>'
                + '<row r="3"><c r="A3"><v>0.30000000000000004</v></c><c r="C3"><v>7</v></c></row>'
                + '</sheetData></worksheet>',
            'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
        });
        const { markdown, sheets } = await xlsxToMarkdown(buf);
        expect(sheets).toEqual([{ name: 'Fees', rows: 2 }]);
        expect(markdown).toBe('## Fees\n\n| Item | Date | Paid |\n| --- | --- | --- |\n| Bin collection | 2024-01-01 | TRUE |\n| 0.3 |  | 7 |');
    });

    it('rejects non-workbook zips with a clear error', async () => {
        await expect(xlsxToMarkdown(await zipOf({ 'a.txt': 'x' }))).rejects.toThrow(/xl\/workbook\.xml/);
        await expect(xlsxToMarkdown(Buffer.from('not a zip'))).rejects.toThrow(/valid Office/);
    });
});

describe('pptxToMarkdown', () => {
    const slide = (title, body, extra = '') => `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>`
        + `<p:sp><p:nvSpPr><p:cNvPr id="1" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>`
        + `<p:sp><p:nvSpPr><p:cNvPr id="2" name="b"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:txBody>${body}</p:txBody></p:sp>`
        + `<p:sp><p:nvSpPr><p:cNvPr id="3" name="n"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld><a:t>9</a:t></a:fld></a:p></p:txBody></p:sp>`
        + `${extra}</p:spTree></p:cSld></p:sld>`;

    it('emits slides in presentation order with title, nested bullets, tables, alt text and notes', async () => {
        const table = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl>'
            + '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>K</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>V</a:t></a:r></a:p></a:txBody></a:tc></a:tr>'
            + '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>a</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></a:txBody></a:tc></a:tr>'
            + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
            + '<p:pic><p:nvPicPr><p:cNvPr id="9" name="pic" descr="Map of ward"/></p:nvPicPr></p:pic>';
        const buf = await zipOf({
            'ppt/presentation.xml': '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
            'ppt/_rels/presentation.xml.rels': REL('<Relationship Id="rId1" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="x/slide" Target="slides/slide2.xml"/>'),
            // slide2.xml is FIRST in presentation order
            'ppt/slides/slide2.xml': slide('Intro', '<a:p><a:r><a:t>Welcome</a:t></a:r></a:p>'),
            'ppt/slides/slide1.xml': slide('Plan',
                '<a:p><a:r><a:t>Top</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:t>Sub</a:t></a:r></a:p>', table),
            'ppt/slides/_rels/slide1.xml.rels': REL('<Relationship Id="rId1" Type="x/notesSlide" Target="../notesSlides/notesSlide1.xml"/>'),
            'ppt/notesSlides/notesSlide1.xml': '<p:notes xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="n"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Say this aloud</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
        });
        const { markdown, slideCount } = await pptxToMarkdown(buf);
        expect(slideCount).toBe(2);
        expect(markdown.indexOf('# Intro')).toBeLessThan(markdown.indexOf('# Plan'));
        expect(markdown).toContain('<!-- Slide 1 -->\n\n# Intro\n\nWelcome');
        expect(markdown).toContain('- Top\n  - Sub');
        expect(markdown).toContain('| K | V |\n| --- | --- |\n| a | 1 |');
        expect(markdown).toContain('![Map of ward]');
        expect(markdown).toContain('### Notes\n\nSay this aloud');
        expect(markdown).not.toMatch(/\n9\n|\b9$/); // slide-number placeholder dropped
    });
});

describe('htmlPageToMarkdown', () => {
    it('prefers <main>, drops scripts/nav/footer, groups inline runs, handles unclosed tags', () => {
        const { markdown, title } = htmlPageToMarkdown(`<html><head><title>Bins &amp; Waste</title><script>var a="<b>x</b>";</script></head>
            <body><nav><a href="/">Home</a></nav>
            <main><div>Collections are <strong>weekly</strong>. See <a href="https://x.test/a">the guide</a>.</div>
            <ul><li>Black bin<li>Green bin</ul>
            <table><tr><th>Day<th>Zone<tr><td>Mon<td>A</table>
            <pre>line1\n  line2</pre><p>One<p>Two</main><footer>Copyright</footer></body></html>`);
        expect(title).toBe('Bins & Waste');
        expect(markdown).toBe([
            '# Bins & Waste',
            'Collections are **weekly**. See [the guide](https://x.test/a).',
            '- Black bin\n- Green bin',
            '| Day | Zone |\n| --- | --- |\n| Mon | A |',
            '```\nline1\n  line2\n```',
            'One',
            'Two',
        ].join('\n\n'));
    });

    it('does not duplicate a leading H1 and ignores javascript: links', () => {
        const { markdown } = htmlPageToMarkdown('<title>T</title><h1>Real</h1><a href="javascript:x()">click</a>');
        expect(markdown).toBe('# Real\n\nclick');
    });
});

describe('markdownToPlainText & detection', () => {
    it('strips markdown syntax', () => {
        expect(markdownToPlainText('# H\n\n**b** [l](u)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |'))
            .toBe('H\n\nb l\n\na\tb\n1\t2');
    });

    it('detects the new formats', () => {
        expect(detectConverter('text/html; charset=utf-8', 'https://a/')).toBe('html');
        expect(detectConverter('text/csv', 'https://a/x')).toBe('csv');
        expect(detectConverter('', 'https://a/x.xlsx?dl=1')).toBe('xlsx');
        expect(detectConverter('application/vnd.openxmlformats-officedocument.presentationml.presentation', 'https://a/x')).toBe('pptx');
        expect(detectConverter('application/pdf', 'https://a/x.html')).toBe('pdf');
        expect(detectConverter('application/msword', 'https://a/x.doc')).toBeNull();
    });
});

describe('zip-bomb limits', () => {
    const wb = '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/></workbook>';

    it('refuses a part that inflates past the per-part limit without reading it all', async () => {
        const zip = new JSZip();
        zip.file('xl/workbook.xml', wb);
        zip.file('xl/sharedStrings.xml', 'a'.repeat(61_000_000));
        const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
        expect(buf.length).toBeLessThan(2_000_000);
        await expect(xlsxToMarkdown(buf)).rejects.toThrow(/too large/);
    }, 30000);

    it('refuses a file with an excessive number of parts', async () => {
        const files = { 'xl/workbook.xml': wb };
        for (let i = 0; i < 5100; i++) files[`junk/${i}.txt`] = 'x';
        await expect(xlsxToMarkdown(await zipOf(files))).rejects.toThrow(/too many parts/);
    }, 30000);
});
