const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createJobApiRouter } = require('../job-api-backend');

function setup() {
    const sent = [], realtime = [], confirmations = [];
    const element = () => ({ style: {}, classList: { add() {}, remove() {}, replace() {} }, querySelector: () => element() });
    const flow = { isDrained: () => true, canSend: () => true };
    const window = {
        addEventListener() {}, term: { writeln() {} }, droHandler: { status: 'Idle' },
        reporter: { showConfirm: (...args) => confirmations.push(args), showAlert() {} },
        ws: { type: 'usb', isConnected: true, flowControl: flow, sendCommand: line => sent.push(line),
            sendRealtime: value => realtime.push(value), sendCommandWithAck: async line => ({ command: line, response: 'ok' }) },
        loadGCode(content) { window.currentGCodeContent = content; }
    };
    const context = vm.createContext({ window, console, document: { getElementById: () => element() },
        WebSocket: { OPEN: 1 }, setInterval, clearInterval, setTimeout, clearTimeout });
    vm.runInContext(fs.readFileSync('js/features/job-control.js', 'utf8'), context);
    return { controller: window.jobController, window, sent, realtime, confirmations, flow };
}

test('API loads and runs through the existing streamer without a UI confirmation or reset/unlock', async () => {
    const { controller: c, sent, realtime, confirmations } = setup();
    await c.handleApiCommand('load', { content: 'G21\nG90\nG1 X10 F100' });
    const result = await c.handleApiCommand('run');
    assert.equal(result.active, true);
    assert.equal(result.state, 'running');
    assert.deepEqual(sent, ['G21', 'G90', 'G1 X10 F100']);
    assert.equal(confirmations.length, 0);
    assert.equal(realtime.length, 0);
});

test('Completion requires queue drain and a subsequent Idle report, not the last ok', async () => {
    const { controller: c, flow, realtime } = setup();
    await c.handleApiCommand('load', { content: 'G4 P1' });
    await c.handleApiCommand('run');
    flow.isDrained = () => false;
    c._checkStreamComplete();
    c.handleApiStatus('<Idle|MPos:0,0,0>');
    assert.equal(c.getApiStatus().active, true);
    flow.isDrained = () => true;
    c.processLine('ok');
    assert.deepEqual(realtime, ['?']);
    c.handleApiStatus('<Run|MPos:0,0,0>');
    assert.equal(c.getApiStatus().state, 'running');
    c.handleApiStatus('<Idle|MPos:0,0,0>');
    assert.equal(c.getApiStatus().state, 'completed');
    assert.equal(c.getApiStatus().active, false);
});

test('analytics distinguishes streamed commands from controller-confirmed completion', () => {
    for (const remote of [false, true]) {
        const { controller: c, window: w } = setup();
        const events = [];
        w.appAnalytics = (event, properties) => events.push({ event, ...properties });
        c.apiJob.remote = remote;
        c.gcodeStreamer.active = true;
        c.finishGCodeStream();
        assert.equal(events[0].event, remote ? 'job completed' : 'job stream finished');
        assert.equal(events[0].completion_basis, remote ? 'controller_idle_after_stream' : 'stream_acknowledged');
    }
});

test('API cannot load, run or inject individual commands into an active job', async () => {
    const { controller: c } = setup();
    await c.handleApiCommand('load', { content: 'G4 P1' });
    await c.handleApiCommand('run');
    for (const action of ['load', 'run', 'command']) await assert.rejects(c.handleApiCommand(action, { content: 'G0 X1', line: 'G0 X1' }), /already active/);
});

test('Paused requests are idempotent and resume feeds the existing queue again', async () => {
    const { controller: c, realtime } = setup();
    await c.handleApiCommand('load', { content: 'G4 P1' });
    await c.handleApiCommand('run');
    await c.handleApiCommand('pause');
    await c.handleApiCommand('pause');
    let advanced = 0;
    c.advanceGCodeStream = () => advanced++;
    await c.handleApiCommand('resume');
    await c.handleApiCommand('resume');
    assert.deepEqual(realtime, ['!', '~']);
    assert.equal(advanced, 1);
});

test('Errors and alarms retain a failed result and do not automatically unlock API jobs', async () => {
    for (const line of ['error:20', 'ALARM:1']) {
        const { controller: c, sent, realtime } = setup();
        await c.handleApiCommand('load', { content: 'G1 X10 F100' });
        await c.handleApiCommand('run');
        c.processLine(line);
        assert.equal(c.getApiStatus().state, 'failed');
        assert.match(c.getApiStatus().error, new RegExp(line));
        assert.equal(c._alarmUnlockTimer, null);
        assert.ok(!sent.includes('$X'));
        assert.deepEqual(realtime, ['\x18']);
    }
});

test('Stop and disconnect cannot appear as successful completion', async () => {
    for (const action of ['stop', 'disconnect']) {
        const { controller: c } = setup();
        await c.handleApiCommand('load', { content: 'G4 P1' });
        await c.handleApiCommand('run');
        if (action === 'stop') await c.handleApiCommand('stop'); else c.handleDisconnect();
        assert.equal(c.getApiStatus().state, action === 'stop' ? 'stopped' : 'failed');
    }
});

test('Refuses disconnected, alarmed and pending controller states; preserves local confirmation', async () => {
    const { controller: c, window: w, confirmations, flow } = setup();
    w.ws.isConnected = false;
    await assert.rejects(c.handleApiCommand('run'), /disconnected/);
    w.ws.isConnected = true; w.droHandler.status = 'Alarm';
    await assert.rejects(c.handleApiCommand('run'), /Idle/);
    w.droHandler.status = 'Idle'; flow.isDrained = () => false;
    await assert.rejects(c.handleApiCommand('run'), /pending/);
    flow.isDrained = () => true;
    await c.handleApiCommand('load', { content: 'G4 P1' });
    c.runCurrentJob();
    assert.equal(confirmations.length, 1);
    assert.equal(c.gcodeStreamer.active, false);
});

test('Acknowledged commands reject errors and multiline input', async () => {
    const { controller: c, window: w } = setup();
    await assert.rejects(c.handleApiCommand('command', { line: 'G0 X1\nM3' }), /One command/);
    w.ws.sendCommandWithAck = async () => ({ response: 'error:20' });
    await assert.rejects(c.handleApiCommand('command', { line: 'G0 X1' }), /error:20/);
});

function client() { return { readyState: 1, sent: [], send(s) { this.sent.push(JSON.parse(s)); } }; }

test('Backend routes to one runner, rejects forged replies, and correlates results', () => {
    const router = createJobApiRouter(), first = client(), second = client(), caller = client();
    router.handle({ type: 'registerJobRunner' }, first);
    router.handle({ type: 'registerJobRunner' }, second);
    router.handle({ type: 'jobControl', requestId: 'python-1', action: 'run' }, caller);
    assert.equal(first.sent.length, 1); assert.equal(second.sent.length, 0);
    const requestId = first.sent[0].requestId;
    router.handle({ type: 'jobControlResult', requestId, result: 'fake' }, second);
    assert.equal(caller.sent.length, 0);
    router.handle({ type: 'jobControlResult', requestId, result: { state: 'running' } }, first);
    assert.equal(caller.sent[0].requestId, 'python-1');
    assert.equal(caller.sent[0].result.state, 'running');
});

test('Runner loss fails pending calls and absence never falls back to raw movement', () => {
    const router = createJobApiRouter(), runner = client(), caller = client();
    router.handle({ type: 'jobControl', requestId: 'missing', action: 'run' }, caller);
    assert.match(caller.sent[0].error, /Open Ooznest Control/);
    router.handle({ type: 'registerJobRunner' }, runner);
    router.handle({ type: 'jobControl', requestId: 'lost', action: 'run' }, caller);
    router.disconnect(runner);
    assert.match(caller.sent[1].error, /outcome unknown/);
});

function bridge() {
    const { EventEmitter } = require('node:events');
    const env = setup(), router = createJobApiRouter();
    let socket, handler;
    const runner = { readyState: 1, send(json) {
        const request = JSON.parse(json);
        Promise.resolve().then(() => env.controller.handleApiCommand(request.action, request.arguments || {}))
            .then(result => router.handle({ type: 'jobControlResult', requestId: request.requestId, result }, runner))
            .catch(error => router.handle({ type: 'jobControlResult', requestId: request.requestId, error: error.message }, runner));
    } };
    router.handle({ type: 'registerJobRunner' }, runner);
    class Socket extends EventEmitter {
        static OPEN = 1;
        constructor() {
            super(); socket = this; this.readyState = 1;
            this.client = { readyState: 1, send: json => this.emit('message', Buffer.from(json)) };
        }
        send(json) { router.handle(JSON.parse(json), this.client); }
    }
    const realRequire = require;
    const context = vm.createContext({ console, Buffer, URL, __dirname: process.cwd(), process: { env: {}, stderr: { write() {} } },
        setTimeout, clearTimeout, setInterval, clearInterval,
        require(name) {
            if (name === 'ws') return { WebSocket: Socket };
            if (name === 'http') return { createServer(fn) { handler = fn; return { listen(port, host, cb) { cb(); } }; } };
            return realRequire(name);
        }
    });
    const source = fs.readFileSync('mcp-server.js', 'utf8').replace(/main\(\);\s*$/, '');
    vm.runInContext(source, context);
    vm.runInContext('connectBackend(); startHttp();', context);
    function post(name, args = {}) {
        const req = new EventEmitter();
        Object.assign(req, { url: '/mcp/call', method: 'POST', headers: { host: 'localhost:3001' } });
        return new Promise(resolve => {
            const res = { setHeader() {}, writeHead(code) { this.code = code; }, end(body) { resolve({ code: this.code, body: JSON.parse(body) }); } };
            handler(req, res);
            req.emit('data', JSON.stringify({ name, arguments: args })); req.emit('end');
        });
    }
    return { ...env, context, post, socket };
}

test('HTTP load/run/status round trip reaches the app streamer and reports controller failure', async () => {
    const { post, sent, controller: c } = bridge();
    assert.equal((await post('gcode_load', { content: 'G21\nG1 X5 F100', filename: 'test.nc' })).code, 200);
    const run = await post('job_run');
    assert.equal(JSON.parse(run.body.content[0].text).state, 'running');
    assert.deepEqual(sent, ['G21', 'G1 X5 F100']);
    c.processLine('error:20');
    const status = await post('job_status');
    assert.equal(JSON.parse(status.body.content[0].text).state, 'failed');
    assert.match(JSON.parse(status.body.content[0].text).error, /error:20/);
});

test('HTTP returns errors for unknown/malformed requests and busy jobs, never false success', async () => {
    const { post } = bridge();
    assert.equal((await post('unknown')).code, 400);
    assert.equal((await post('gcode_load', { content: 123 })).code, 400);
    assert.equal((await post('gcode_load', { content: 'G4 P1' })).code, 200);
    assert.equal((await post('job_run')).code, 200);
    assert.equal((await post('job_run')).code, 400);
    assert.equal((await post('axis_jog', { x: 1 })).code, 400);
});

test('Backend state updates and initial synchronization mirror the correct objects', () => {
    const { context, socket } = bridge();
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'syncStatus', status: { machine: { status: 'Idle' }, job: { pct: 25 }, comms: { connected: true } } })));
    assert.equal(vm.runInContext('machine.connected', context), true);
    assert.equal(vm.runInContext('job.pct', context), 25);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'statusUpdate', path: 'job.pct', value: 50 })));
    assert.equal(vm.runInContext('job.pct', context), 50);
    assert.equal(vm.runInContext('machine.job', context), undefined);
});

test('Controller reset fails an API job and job ID guards prevent controlling a newer run', async () => {
    const { controller: c } = setup();
    await c.handleApiCommand('load', { content: 'G4 P1' });
    const started = await c.handleApiCommand('run');
    await assert.rejects(c.handleApiCommand('pause', { jobId: started.id - 1 }), /Job changed/);
    c.handleApiStatus('grblHAL 1.1f');
    assert.equal(c.getApiStatus().state, 'failed');
});
