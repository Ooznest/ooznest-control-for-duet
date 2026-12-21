const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
    const stored = new Map(), scripts = [], requests = [], controls = new Map(), appended = [];
    const element = () => ({ checked: false, hidden: false, listeners: {},
        setAttribute() {}, focus() {}, addEventListener(event, callback) { this.listeners[event] = callback; },
        querySelector(id) { if (!controls.has(id)) controls.set(id, element()); return controls.get(id); } });
    const docEvents = {};
    const context = vm.createContext({ console, URL, AbortController, Date, JSON, Set,
        crypto: { randomUUID: () => 'new-install' }, navigator: { userAgent: 'Windows' },
        location: { hostname: 'control.ooznest.co.uk', origin: 'https://control.ooznest.co.uk', pathname: '/download/' },
        localStorage: { getItem: k => stored.get(k) || null, setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k) },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        window: { addEventListener() {} }, document: { title: 'Downloads',
            createElement: element, head: { append: script => scripts.push(script) },
            body: { dataset: {}, append: (...items) => appended.push(...items) },
            addEventListener: (event, callback) => { docEvents[event] = callback; } },
        fetch: async (url, opts) => requests.push(JSON.parse(opts.body))
    });
    for (const file of ['js/features/analytics-transport.js', 'download/analytics.js']) {
        const source = fs.readFileSync(file, 'utf8').replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '')
            .replace('import.meta.url', "'https://control.ooznest.co.uk/download/analytics.js'");
        vm.runInContext(source, context);
    }
    return { context, stored, scripts, requests, controls, appended, docEvents };
}

test('download page makes no analytics requests or SDK loads until consent; heatmaps default off', () => {
    const h = setup();
    assert.equal(h.requests.length, 0);
    assert.equal(h.scripts.length, 0);
    assert.equal(h.controls.get('#download-heatmaps').checked, false);
    h.controls.get('#download-analytics-allow').listeners.click();
    assert.deepEqual(h.requests.map(x => x.event), ['download page viewed', '$pageview']);
    assert.equal(h.scripts.length, 0);
});

test('heatmaps need the separate opt-in; withdraw blocks SDK events and aborts transport', () => {
    const h = setup();
    h.controls.get('#download-heatmaps').checked = true;
    h.controls.get('#download-analytics-allow').listeners.click();
    assert.equal(h.scripts.length, 1);
    let config, optedOut = false;
    h.context.window.posthog = { init(token, options) { config = options; }, opt_out_capturing() { optedOut = true; } };
    h.scripts[0].onload();
    assert.equal(config.disable_session_recording, true);
    assert.equal(config.mask_all_text, true);
    const sanitized = config.before_send({ properties: { $current_url: 'https://control.ooznest.co.uk/download/?private=secret#fragment' } });
    assert.equal(sanitized.properties.$current_url, 'https://control.ooznest.co.uk/download/');
    assert.equal(sanitized.properties.environment, 'production');
    const before = h.requests.length;
    h.controls.get('#download-analytics-decline').listeners.click();
    assert.equal(optedOut, true);
    assert.equal(config.before_send({ properties: {} }), null);
    h.context.window.downloadAnalytics('download selected');
    assert.equal(h.requests.length, before);
});

test('a consent change during SDK loading cannot initialize heatmaps', () => {
    const h = setup();
    h.controls.get('#download-heatmaps').checked = true;
    h.controls.get('#download-analytics-allow').listeners.click();
    h.controls.get('#download-analytics-decline').listeners.click();
    h.context.window.posthog = { init() { throw Error('SDK must not initialize'); } };
    h.scripts[0].onload();
});
