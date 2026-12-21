const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({ Date, setInterval, Promise });
for (const name of ['actuator-motion', 'actuator-dashboard']) {
    const code = readFileSync(join(__dirname, '..', 'js', 'features', name + '.js'), 'utf8')
        .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
    vm.runInContext(code, context, { filename: name + '.js' });
}
const { ActuatorMotion, ActuatorDashboard, actuatorNumber, axisRange, travelCoordinates, moveWidget, sequencePositions, currentPresetIndex, nextScheduledTime } =
    vm.runInContext('({ActuatorMotion, ActuatorDashboard, actuatorNumber, axisRange, travelCoordinates, moveWidget, sequencePositions, currentPresetIndex, nextScheduledTime})', context);

const range = { min: '-100', max: '0', feed: '200' };
const idle = '<Idle|MPos:-30,-20,0|H:1,3>';
const flush = () => new Promise(resolve => setImmediate(resolve));

test('Widget gallery previews every widget and adds it to the selected panel', () => {
    const dashboard = Object.create(ActuatorDashboard.prototype);
    const body = {};
    const footer = {};
    const title = {};
    context.window = {};
    Object.assign(dashboard, {
        editing: true, dialogKind: 'gallery', layout: [], nextId: 1, configAxis: 'Y',
        widgetDialog: {
            root: {
                classList: { toggle() {} },
                querySelector: selector => ({ '.oz-modal__body': body, '.oz-modal__footer': footer, h3: title })[selector],
            },
            hide() {},
        },
        save() {}, render() {}, focusWidget() {},
    });
    dashboard.renderWidgetDialog(null, 'gallery');
    const types = vm.runInContext('Object.keys(widgets)', context);
    assert.equal(title.textContent, 'Add widget');
    assert.equal(body.innerHTML.match(/class="actuator-gallery-card"/g).length, types.length);
    for (const type of types) {
        assert.ok(body.innerHTML.includes(`actuator-preview--${type}`));
        for (const region of ['sidebar', 'dashboard']) {
            assert.ok(body.innerHTML.includes(`data-type="${type}" data-region="${region}"`));
            dashboard.widgetDialogClick({ target: { closest: () => ({ dataset: { action: 'add-widget', type, region } }) } });
            assert.deepEqual({ ...dashboard.layout.at(-1) }, { id: dashboard.layout.length, type, axis: 'Y', region });
        }
    }
});

const travelSettings = values => Object.fromEntries(Object.entries({
    21: 0, 22: 3, 23: 0, 27: 5, 110: 1200, 130: 1000, ...values,
}).map(([key, val]) => [key, { val }]));

test('Travel starts at pull-off and increases away from either homing switch', () => {
    const top = travelCoordinates(travelSettings(), 'X');
    assert.equal(top.toDisplay(-5), 0);
    assert.equal(top.toDisplay(-1000), 995);
    assert.equal(top.toMachine(101.63), -106.63);
    const bottom = travelCoordinates(travelSettings({ 23: 1 }), 'X', 10);
    assert.equal(bottom.toDisplay(-995), 10);
    assert.equal(bottom.toMachine(1005), 0);
    const guarded = travelCoordinates(travelSettings({ 21: 1, 23: 1 }), 'X');
    assert.equal(guarded.max, -5);
    const forced = travelCoordinates(travelSettings({ 22: 11, 23: 1 }), 'X');
    assert.equal(forced.toDisplay(0), 0);
    assert.equal(forced.toMachine(1000), 1000);
    assert.equal(travelCoordinates(travelSettings({ 130: 0 }), 'X'), null);
});

test('Friendly actuator targets convert once while saved presets keep their original machine position', () => {
    const dashboard = Object.create(ActuatorDashboard.prototype);
    Object.assign(dashboard, {
        axes: { X: { min: '-50', max: '0', feed: '5' } },
        settings: { actuatorCoordinates: 'travel', settings: travelSettings() },
        motion: { position: () => -5 },
        drafts: new Map([[1, '100']]),
    });
    const config = dashboard.movementConfig('X');
    assert.deepEqual({ ...config }, { min: -1000, max: -5, feed: 1200 });
    const widget = { id: 1, axis: 'X', step: '10', presets: [{ position: -250 }] };
    const control = (attr, dataset = {}) => ({ dataset, hasAttribute: name => attr === name });
    assert.equal(dashboard.buttonTarget(control('data-move'), widget, config), -105);
    assert.equal(dashboard.buttonTarget(control('data-step', { step: '1' }), widget, config), -15);
    assert.equal(dashboard.buttonTarget(control('data-hold', { hold: 'up' }), widget, config), -1000);
    assert.equal(dashboard.buttonTarget(control('data-preset', { preset: '0' }), widget, config), -250);
    assert.equal(dashboard.display('X', -250), 245);
    dashboard.settings.actuatorCoordinates = 'machine';
    assert.equal(dashboard.display('X', -250), -250);
    assert.equal(dashboard.buttonTarget(control('data-preset', { preset: '0' }), widget, dashboard.movementConfig('X')), -250);
});

function machine() {
    const listeners = {};
    const sent = [];
    const realtime = [];
    const ws = {
        isConnected: true,
        isGrblHAL: true,
        on(event, callback) { (listeners[event] ??= []).push(callback); },
        emit(event, argument) { for (const callback of listeners[event] ?? []) callback(argument); },
        async sendCommandWithAck(command) { sent.push(command); return { response: 'ok' }; },
        async sendRealtime(byte) { realtime.push(byte); },
    };
    const settings = { settings: { 13: { val: '0' }, 22: { val: '3' } } };
    const state = { enabled: true, job: false };
    const motion = new ActuatorMotion(ws, settings, () => state.enabled, () => state.job, () => {});
    ws.emit('line', idle);
    return { ws, motion, settings, state, sent, realtime };
}

test('Machine positions use a known report unit and work positions require an offset', () => {
    const { ws, motion, settings } = machine();
    assert.equal(motion.position('X'), -30);
    assert.equal(motion.position('Y'), -20);
    assert.equal(motion.homed('X'), true);
    assert.equal(motion.homed('Z'), false);
    settings.settings[13].val = '1';
    ws.emit('line', '<Idle|WPos:1,2,3>');
    assert.ok(Number.isNaN(motion.position('X')));
    ws.emit('line', '<Idle|WPos:1,2,3|WCO:-2,0,0>');
    assert.equal(motion.position('X'), -25.4);
    ws.emit('line', '<Idle|WPos:1,2,3|WCS:G55>');
    assert.ok(Number.isNaN(motion.position('X')));
    ws.emit('line', 'Grbl 1.1h');
    assert.ok(Number.isNaN(motion.position('X')));
    assert.equal(motion.homed('X'), false);
});

test('A general homing report confirms only axes in the configured cycle', () => {
    const { ws, motion, settings } = machine();
    settings.settings[44] = { val: '1' };
    ws.emit('line', '<Idle|MPos:-30,-20,0|H:1>');
    assert.equal(motion.homed('X'), true);
    assert.equal(motion.homed('Y'), false);
    ws.emit('line', '<Idle|MPos:-30,-20,0|H:0,2>');
    assert.equal(motion.homed('X'), false);
    assert.equal(motion.homed('Y'), true);
});

test('Absolute moves have explicit machine coordinates, feed and units and wait for a fresh idle report', async () => {
    const { ws, motion, sent } = machine();
    assert.equal(motion.move('X', -50, range), true);
    assert.equal(motion.move('Y', -50, range), false);
    await flush();
    assert.equal(motion.move('X', -80, range), false);
    ws.emit('line', '<Jog|MPos:-36,-20,0>');
    assert.equal(motion.move('X', -80, range), false);
    ws.emit('line', '<Idle|MPos:-50,-20,0>');
    assert.equal(motion.move('Y', -80, range), true);
    assert.deepEqual(sent, ['$J=G21 G90 G53 X-50 F200', '$J=G21 G90 G53 Y-80 F200']);
});

test('Out-of-range, unhomed, stale, hidden, occupied and disconnected axes reject motion', () => {
    const { ws, motion, state, sent } = machine();
    assert.equal(motion.move('X', -101, range), false);
    assert.equal(motion.move('X', '0\nM3', range), false);
    assert.equal(motion.move('Z', -20, range), false);
    assert.equal(motion.move('X', -50, { ...range, feed: '' }), false);
    ws.emit('line', '<Idle|MPos:2,-20,0>');
    assert.equal(motion.move('X', -50, range), false);
    ws.emit('line', idle);
    state.job = true;
    assert.equal(motion.move('X', -50, range), false);
    state.job = false;
    state.enabled = false;
    assert.equal(motion.move('X', -50, range), false);
    state.enabled = true;
    motion.lastReport -= 3000;
    assert.equal(motion.move('X', -50, range), false);
    ws.emit('line', idle);
    ws.isConnected = false;
    ws.emit('disconnect');
    assert.equal(motion.move('X', -50, range), false);
    assert.deepEqual(sent, []);
});

test('A held jog released before acknowledgement cancels both before and after acknowledgement', async () => {
    const { ws, motion, realtime } = machine();
    let acknowledge;
    ws.sendCommandWithAck = () => new Promise(resolve => { acknowledge = resolve; });
    assert.equal(motion.move('X', 0, range, true), true);
    motion.stop(true);
    assert.deepEqual(realtime, ['\x85']);
    acknowledge({ response: 'ok' });
    await flush();
    assert.deepEqual(realtime, ['\x85', '\x85']);
});

test('Homing is scoped to a supported configured axis and must be confirmed by status', async () => {
    const { ws, motion, settings, sent } = machine();
    settings.settings[22].val = '1';
    assert.equal(motion.home('X'), false);
    settings.settings[22].val = '3';
    assert.equal(motion.home('X;M3'), false);
    assert.equal(motion.home('X'), true);
    assert.equal(motion.homed('X'), false);
    await flush();
    ws.emit('line', '<Idle|MPos:0,-20,0|H:1,3>');
    assert.equal(motion.homed('X'), true);
    assert.deepEqual(sent, ['$HX']);
});

test('Selected actuators home in order and a failed command stops the selection', async () => {
    const { ws, motion, sent } = machine();
    ws.emit('line', '<Idle|MPos:0,0,0,0|H:0,0>');
    assert.equal(motion.home(['X', 'B']), false);
    assert.equal(motion.home(['X', 'A', 'Z']), true);
    assert.equal(motion.operation.axis, 'X');
    await flush();
    assert.deepEqual(sent, ['$HX']);
    ws.emit('line', '<Home|MPos:0,0,0,0>');
    assert.deepEqual(sent, ['$HX']);
    ws.sendCommandWithAck = async command => { sent.push(command); return { response: 'error:5' }; };
    ws.emit('line', '<Idle|MPos:0,0,0,0|H:0,1>');
    assert.equal(motion.operation.axis, 'A');
    await flush();
    ws.emit('line', '<Idle|MPos:0,0,0,0|H:0,1>');
    assert.deepEqual(sent, ['$HX', '$HA']);
    assert.equal(motion.message, 'error:5');
});

test('Homing widgets expose one Home button and status per selection', () => {
    const dashboard = Object.create(ActuatorDashboard.prototype);
    dashboard.drafts = new Map();
    const group = dashboard.cardBody({ id: 1, type: 'home', homeAxes: ['X', 'A'] });
    assert.match(group, /data-home-state="X"[\s\S]*?data-home="X" aria-label="Home Actuator 1"/);
    assert.match(group, /data-home-state="A"[\s\S]*?data-home="A" aria-label="Home Actuator 3"/);
    assert.match(group, /Home selected/);
    assert.doesNotMatch(group, /data-home="Y"/);
    assert.doesNotMatch(dashboard.cardBody({ id: 2, type: 'home', axis: 'Y' }), /Home selected/);
});

test('Position Display renders one row per selected actuator and preserves legacy single-axis widgets', () => {
    const dashboard = Object.create(ActuatorDashboard.prototype);
    dashboard.drafts = new Map();
    dashboard.axes = { A: { label: 'Saw stop' } };
    const group = dashboard.cardBody({ id: 1, type: 'position', positionAxes: ['X', 'A', 'X'] });
    assert.equal((group.match(/data-position-axis=/g) ?? []).length, 2);
    assert.match(group, /data-position-axis="X"[\s\S]*?Actuator 1/);
    assert.match(group, /data-position-axis="A"[\s\S]*?Saw stop/);
    const legacy = dashboard.cardBody({ id: 2, type: 'position', axis: 'Y' });
    assert.match(legacy, /data-position-axis="Y"[\s\S]*?Actuator 2/);
});

test('A motion widget shortcut homes only its configured actuator after confirmation', () => {
    const { motion, sent } = machine();
    const widget = { id: 1, type: 'step', axis: 'Y' };
    const dashboard = Object.create(ActuatorDashboard.prototype);
    let confirm;
    context.window = { reporter: { showConfirm: (_title, _message, callback) => { confirm = callback; } } };
    try {
        Object.assign(dashboard, {
            layout: [widget], axes: {}, motion, visible: () => true, widgetFor: () => widget, cancelTimedMove() {},
        });
        const clickHome = home => dashboard.click({
            target: { closest: () => ({ dataset: { action: 'home', home }, closest: () => ({}) }) },
        });
        clickHome('X');
        assert.equal(confirm, undefined);
        clickHome('Y');
        assert.deepEqual(sent, []);
        confirm();
        assert.deepEqual(sent, ['$HY']);
    } finally {
        delete context.window;
    }
});

test('Controller errors are shown, and a failed send cannot silently retry', async () => {
    const { ws, motion } = machine();
    ws.sendCommandWithAck = async () => ({ response: 'error:15' });
    assert.equal(motion.move('X', -50, range), true);
    await flush();
    assert.equal(motion.message, 'error:15');
    assert.equal(motion.operation, null);
    ws.sendCommandWithAck = async () => { throw Object.assign(new Error('Controller is busy'), { notSent: true }); };
    assert.equal(motion.move('X', -50, range), true);
    await flush();
    assert.equal(motion.message, 'Controller is busy');
    assert.equal(motion.operation, null);
});

test('Sequence positions stay in their configured order, cannot wrap, and reject malformed values', () => {
    assert.deepEqual(Array.from(sequencePositions('0, -60, -25')), [0, -60, -25]);
    assert.equal(sequencePositions('0, -60, -60').length, 0);
    assert.equal(sequencePositions('0, -60,').length, 0);
    assert.equal(sequencePositions('0, -60.001, -60').length, 0);
    assert.ok(Number.isNaN(actuatorNumber('0x20')));
    assert.ok(Number.isNaN(actuatorNumber('')));
    assert.equal(axisRange({ min: '0', max: '-100', feed: '100' }).valid, false);
    const dashboard = Object.create(ActuatorDashboard.prototype);
    const widget = { id: 1, axis: 'X', sequence: '0, -60, -25' };
    let position = -30;
    dashboard.motion = { position: () => position };
    const button = direction => ({ dataset: { sequence: direction }, hasAttribute: name => name === 'data-sequence' });
    assert.equal(dashboard.buttonTarget(button(1), widget), 0);
    assert.equal(dashboard.buttonTarget(button(-1), widget), undefined);
    position = -60;
    assert.equal(dashboard.buttonTarget(button(1), widget), -25);
    assert.equal(dashboard.buttonTarget(button(-1), widget), 0);
    position = -25;
    assert.equal(dashboard.buttonTarget(button(1), widget), undefined);
});

test('Moving a widget changes the saved order without losing widget configuration', () => {
    const layout = [{ id: 1 }, { id: 2, step: '0.5' }, { id: 3 }];
    assert.equal(moveWidget(layout, 2, 0), true);
    assert.deepEqual(layout, [{ id: 2, step: '0.5' }, { id: 1 }, { id: 3 }]);
    assert.equal(moveWidget(layout, 2, -1), false);
    assert.equal(moveWidget(layout, 2, 3), false);
    assert.equal(moveWidget(layout, 2, 0, 'sidebar'), true);
    assert.equal(layout[0].region, 'sidebar');
    assert.equal(moveWidget(layout, 2, 0, 'sidebar'), false);
    assert.equal(moveWidget(layout, 2, 2, 'dashboard'), true);
    assert.deepEqual(layout[2], { id: 2, step: '0.5', region: 'dashboard' });
});

test('Preset highlighting follows the live homed position and clears between presets or during motion', () => {
    const presets = [{ name: 'Left', position: 0 }, { name: 'Right', position: 1000 }];
    assert.equal(currentPresetIndex(presets, 0, true, 'Idle'), 0);
    assert.equal(currentPresetIndex(presets, 999.995, true, 'Idle'), 1);
    assert.equal(currentPresetIndex(presets, 500, true, 'Idle'), -1);
    assert.equal(currentPresetIndex(presets, 0, true, 'Jog'), -1);
    assert.equal(currentPresetIndex(presets, 0, false, 'Idle'), -1);
});

test('Step Adjust converts inch steps and treats existing step distances as millimetres', () => {
    const dashboard = Object.create(ActuatorDashboard.prototype);
    dashboard.motion = { position: () => 25.4 };
    const button = step => ({ dataset: { step }, hasAttribute: name => name === 'data-step' });
    assert.equal(dashboard.buttonTarget(button(1), { axis: 'X', step: '0.25', stepUnit: 'in' }), 31.75);
    assert.equal(dashboard.buttonTarget(button(-1), { axis: 'X', step: '0.25', stepUnit: 'in' }), 19.05);
    assert.equal(dashboard.buttonTarget(button(1), { axis: 'X', step: '2' }), 27.4);
    assert.equal(dashboard.buttonTarget(button(1), { axis: 'X', step: '101.63', stepUnit: 'mm' }), 127.03);
    assert.equal(dashboard.buttonTarget(button(-1), { axis: 'X', step: '101.63', stepUnit: 'mm' }), -76.23);
    assert.ok(Number.isNaN(dashboard.buttonTarget(button(1), { axis: 'X', step: '-2' })));
});

test('Done saves a pending third preset and keeps the dialog open for invalid input', () => {
    const widget = { id: 1, presets: [{ name: 'Left', position: 0 }, { name: 'Middle', position: 500 }] };
    const name = { value: 'Right' };
    const position = { value: '', validity: {}, setCustomValidity() {}, reportValidity() {} };
    const status = {};
    const fields = { '[name="preset-name"]': name, '[name="preset-position"]': position, '[data-preset-status]': status };
    const root = { querySelector: selector => fields[selector] };
    const dashboard = Object.create(ActuatorDashboard.prototype);
    let saved;
    let closed = false;
    Object.assign(dashboard, {
        layout: [widget], dialogWidget: widget, widgetDialog: { root, hide() { closed = true; } },
        save() { saved = JSON.parse(JSON.stringify(this.layout)); },
        render() {}, renderWidgetDialog() {}, focusWidget() {},
    });
    const done = { target: { closest: () => ({ dataset: { action: 'finish-presets' } }) } };
    dashboard.widgetDialogClick(done);
    assert.equal(closed, false);
    assert.equal(widget.presets.length, 2);
    position.value = '1000';
    dashboard.widgetDialogClick(done);
    assert.equal(closed, true);
    assert.deepEqual(saved[0].presets[2], { name: 'Right', position: 1000 });
});

test('Timer sends a move once, cancels when readiness changes, and does not catch up after a late tick', () => {
    const { motion, state, sent } = machine();
    const dashboard = Object.create(ActuatorDashboard.prototype);
    Object.assign(dashboard, { timers: new Map(), motion, movementConfig: () => range, refresh() {}, visible: () => true });
    const timer = { id: 1, axis: 'X', timerTime: '14:00', timerTarget: '-40' };
    assert.equal(dashboard.enableTimer(timer), '');
    const deadline = dashboard.armedTimer().deadline;
    dashboard.tickTimers(deadline - 1);
    assert.deepEqual(sent, []);
    dashboard.tickTimers(deadline);
    dashboard.tickTimers(deadline + 1);
    assert.deepEqual(sent, ['$J=G21 G90 G53 X-40 F200']);

    motion.operation = null;
    assert.equal(dashboard.enableTimer(timer), '');
    state.enabled = false;
    dashboard.tickTimers(dashboard.armedTimer().deadline);
    assert.equal(dashboard.armedTimer(), undefined);
    assert.match(dashboard.timerMessage, /cancelled/);
    state.enabled = true;
    assert.equal(dashboard.enableTimer(timer), '');
    dashboard.tickTimers(dashboard.armedTimer().deadline + 1001);
    assert.equal(sent.length, 1);
    assert.match(dashboard.timerMessage, /did not move/);
});

test('Scheduling uses the next occurrence of the configured local time', () => {
    const morning = new Date(2026, 11, 7, 10, 30);
    const afternoon = new Date(2026, 11, 7, 15, 30);
    assert.equal(nextScheduledTime('14:00', morning), +new Date(2026, 11, 7, 14));
    assert.equal(nextScheduledTime('14:00', afternoon), +new Date(2026, 11, 8, 14));
    assert.ok(Number.isNaN(nextScheduledTime('26:15', morning)));
});

test('Status reports expose fresh limit inputs and supply telemetry, then clear on disconnect', () => {
    const { ws, motion } = machine();
    ws.emit('line', '<Idle|MPos:0,0,0|Pn:XAZ|INA219:24.12,1.23>');
    assert.equal(motion.inputPins, 'XAZ');
    assert.equal(motion.power.voltage, 24.12);
    assert.equal(motion.power.current, 1.23);
    ws.emit('line', '<Idle|MPos:0,0,0>');
    assert.equal(motion.inputPins, '');
    ws.emit('disconnect');
    assert.equal(motion.power, null);
});
