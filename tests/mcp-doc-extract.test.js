'use strict';

describe('mcpDocExtract bug fixes and optimizations', () => {
    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        delete global.fetch;
    });

    function loadWithMocks(fetchMock) {
        const httpMock = jest.fn();
        jest.doMock('@azure/functions', () => ({ app: { http: httpMock } }));
        jest.doMock('pdf-parse', () => jest.fn().mockResolvedValue({ text: 'pdf text', numpages: 1, info: {} }));
        jest.doMock('mammoth', () => ({ extractRawText: jest.fn().mockResolvedValue({ value: 'docx text', messages: [] }) }));
        global.fetch = fetchMock;

        require('../src/functions/mcpDocExtract');
        const [, registration] = httpMock.mock.calls[0];
        return registration.handler;
    }

    async function callTool(handler, url) {
        const response = await handler(
            {
                json: jest.fn().mockResolvedValue({
                    jsonrpc: '2.0',
                    method: 'tools/call',
                    params: { name: 'fetch_document_content', arguments: { url } },
                    id: 1
                })
            },
            { log: Object.assign(jest.fn(), { error: jest.fn() }) }
        );
        const body = JSON.parse(response.body);
        return JSON.parse(body.result.content[0].text);
    }

    it('blocks redirect targets that resolve to private/internal hosts', async () => {
        const fetchMock = jest.fn()
            .mockResolvedValueOnce({ ok: false }) // robots.txt lookup
            .mockResolvedValueOnce({
                ok: true,
                url: 'http://127.0.0.1/secret.pdf',
                headers: { get: (key) => (key === 'content-type' ? 'application/pdf' : null) },
                arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(4)),
            });

        const handler = loadWithMocks(fetchMock);
        const payload = await callTool(handler, 'https://example.com/public.pdf');

        expect(payload.blocked).toBe(true);
        expect(payload.reason).toMatch(/Redirect target blocked/);
    });

    it('rejects legacy .doc responses instead of misclassifying as docx', async () => {
        const arrayBufferMock = jest.fn().mockResolvedValue(new ArrayBuffer(8));
        const fetchMock = jest.fn()
            .mockResolvedValueOnce({ ok: false }) // robots.txt lookup
            .mockResolvedValueOnce({
                ok: true,
                url: 'https://example.com/file.doc',
                headers: {
                    get: (key) => {
                        if (key === 'content-type') return 'application/msword';
                        if (key === 'content-length') return '8';
                        return null;
                    }
                },
                arrayBuffer: arrayBufferMock,
            });

        const handler = loadWithMocks(fetchMock);
        const payload = await callTool(handler, 'https://example.com/file.doc');

        expect(payload.error).toBe(true);
        expect(payload.reason).toMatch(/Unsupported content type/);
        expect(arrayBufferMock).not.toHaveBeenCalled();
    });

    it('short-circuits oversized files using Content-Length without downloading body', async () => {
        const arrayBufferMock = jest.fn().mockResolvedValue(new ArrayBuffer(8));
        const fetchMock = jest.fn()
            .mockResolvedValueOnce({ ok: false }) // robots.txt lookup
            .mockResolvedValueOnce({
                ok: true,
                url: 'https://example.com/huge.pdf',
                headers: {
                    get: (key) => {
                        if (key === 'content-type') return 'application/pdf';
                        if (key === 'content-length') return String(21 * 1024 * 1024);
                        return null;
                    }
                },
                arrayBuffer: arrayBufferMock,
            });

        const handler = loadWithMocks(fetchMock);
        const payload = await callTool(handler, 'https://example.com/huge.pdf');

        expect(payload.error).toBe(true);
        expect(payload.reason).toMatch(/declared size/i);
        expect(arrayBufferMock).not.toHaveBeenCalled();
    });
});

describe('mcpDocExtract markdown output', () => {
    afterEach(() => {
        jest.resetModules();
        delete global.fetch;
    });

    it('returns markdown for DOCX by default and plain text when format=text', async () => {
        const httpMock = jest.fn();
        jest.doMock('@azure/functions', () => ({ app: { http: httpMock } }));
        jest.doMock('pdf-parse', () => jest.fn());
        jest.doMock('mammoth', () => ({
            images: { imgElement: fn => fn },
            convertToHtml: jest.fn().mockResolvedValue({ value: '<h1>Doc</h1><p>Body</p>', messages: [] }),
            extractRawText: jest.fn().mockResolvedValue({ value: 'Doc\nBody', messages: [] }),
        }));
        const docx = () => ({
            ok: true,
            url: 'https://example.com/a.docx',
            headers: { get: k => (k === 'content-type' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : null) },
            arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(4)),
        });
        global.fetch = jest.fn().mockResolvedValue({ ok: false });
        global.fetch.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(docx());
        require('../src/functions/mcpDocExtract');
        const handler = httpMock.mock.calls[0][1].handler;
        const call = async args => {
            const res = await handler({ json: async () => ({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'fetch_document_content', arguments: args }, id: 1 }) },
                { log: Object.assign(jest.fn(), { error: jest.fn() }) });
            return JSON.parse(JSON.parse(res.body).result.content[0].text);
        };

        const md = await call({ url: 'https://example.com/a.docx', max_characters: 5 });
        expect(md.format).toBe('markdown');
        expect(md.extractedText).toBe('# Doc');
        expect(md.truncated).toBe(true);
        expect(md.characterCount).toBe('# Doc\n\nBody'.length);
    }, 15000);
});

describe('mcpDocExtract new formats end-to-end', () => {
    afterEach(() => { jest.resetModules(); delete global.fetch; });

    async function run(url, contentType, body, args = {}) {
        const httpMock = jest.fn();
        jest.doMock('@azure/functions', () => ({ app: { http: httpMock } }));
        jest.doMock('pdf-parse', () => jest.fn());
        jest.doMock('mammoth', () => ({}));
        const bytes = Buffer.from(body);
        global.fetch = jest.fn()
            .mockResolvedValueOnce({ ok: false }) // robots.txt
            .mockResolvedValueOnce({
                ok: true,
                url,
                headers: { get: k => (k === 'content-type' ? contentType : null) },
                arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            });
        require('../src/functions/mcpDocExtract');
        const handler = httpMock.mock.calls[0][1].handler;
        const res = await handler(
            { json: async () => ({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'fetch_document_content', arguments: { url, ...args } }, id: 1 }) },
            { log: Object.assign(jest.fn(), { error: jest.fn() }) });
        return JSON.parse(JSON.parse(res.body).result.content[0].text);
    }

    it('converts CSV to a Markdown table and to tab-separated text on request', async () => {
        const md = await run('https://example.com/f.csv', 'text/csv', 'a,b\n1,2\n');
        expect(md).toMatchObject({ documentType: 'csv', format: 'markdown', rowCount: 1, truncated: false });
        expect(md.extractedText).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
        jest.resetModules();
        const txt = await run('https://example.com/f.csv', 'text/csv', 'a,b\n1,2\n', { format: 'text' });
        expect(txt.extractedText).toBe('a\tb\n1\t2');
        jest.resetModules();
        const cut = await run('https://example.com/f.csv', 'text/csv', 'a,b\n1,2\n', { format: 'text', max_characters: '3' });
        expect(cut).toMatchObject({ truncated: true, extractedText: 'a\tb'.slice(0, 3), characterCount: 7 });
    }, 15000);

    it('converts HTML honouring the charset and reports the page title', async () => {
        const out = await run('https://example.com/p', 'text/html; charset=utf-8', '<title>Hi</title><main><h2>Café</h2><p>x</p></main>');
        expect(out).toMatchObject({ documentType: 'html', title: 'Hi' });
        expect(out.extractedText).toBe('# Hi\n\n## Café\n\nx');
    }, 15000);

    it('returns a clean error for a corrupt XLSX', async () => {
        const out = await run('https://example.com/b.xlsx', 'application/octet-stream', 'garbage');
        expect(out.error).toBe(true);
        expect(out.reason).toMatch(/Text extraction failed: Not a valid Office/);
    }, 15000);
});
