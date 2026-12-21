const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const context = vm.createContext({ window: {} });
for (const file of ['actuator-motion', 'actuator-conversational']) {
    const source = readFileSync(join(__dirname, '..', 'js', 'features', file + '.js'), 'utf8')
        .replace(/^import .*$/gm, '').replace(/^export /gm, '');
    vm.runInContext(source, context, { filename: file });
}
const { normalizeMoves, conversationalGCode, ActuatorConversational } = vm.runInContext(
    '({ normalizeMoves, conversationalGCode, ActuatorConversational })', context);
const project = moves => ({ version: 1, moves });

test('Each conversational row generates one ordered machine-coordinate move and optional outputs', () => {
    const job = normalizeMoves(project([
        { mode: 'G1', feed: 100, targets: { Z: -5, X: -101.63 }, comment: 'Load (station)\nM3' },
        { mode: 'G1', targets: { A: -20, Y: -10 }, feed: 90, output: 'spindle', pwm: 300, coolant: 'on' },
        { mode: 'G1', feed: 100, targets: { X: -5 }, output: 'off', coolant: 'off' },
    ]));
    const code = conversationalGCode(job);
    assert.match(code, /^G21 G90 G94\nM5 M9 S0\n/);
    assert.match(code, /\(Load  station  M3\)\nG53 G1 X-101\.63 Z-5 F100\nM3 S300 M8\nG53 G1 Y-10 A-20 F90\nM5 M9\nG53 G1 X-5 F100\n/);
    assert.match(code, /M5 M9\nM2\n$/);
    assert.deepEqual(JSON.stringify(normalizeMoves(JSON.parse(JSON.stringify(project(job))))), JSON.stringify(job));
});

test('Laser PWM can be switched on and off on successive G1 rows', () => {
    const code = conversationalGCode(normalizeMoves(project([
        { mode: 'G1', targets: { X: -50 }, feed: 100, output: 'laser', pwm: 250 },
        { mode: 'G1', targets: { X: -5 }, feed: 100, output: 'off' },
    ])));
    assert.match(code, /M4 S250\nG53 G1 X-50 F100\nM5\nG53 G1 X-5 F100/);
});

test('Imports reject malformed rows, non-finite values, invalid axes and laser rapid moves', () => {
    assert.throws(() => normalizeMoves({ version: 2, moves: [] }), /version 1/);
    assert.throws(() => normalizeMoves(project([{ mode: 'G0', targets: { B: 12 } }])), /invalid actuator/);
    assert.throws(() => normalizeMoves(project([{ mode: 'G0', targets: { X: '1\nM3' } }])), /invalid actuator/);
    assert.throws(() => normalizeMoves(project([{ mode: 'G1', targets: { X: -2 } }])), /positive feed/);
    assert.throws(() => normalizeMoves(project([{ mode: 'G1', feed: 100, targets: { X: -2 }, output: 'laser' }])), /setpoint/);
});

test('Legacy G0 rows keep their targets but need a feed before generating the job', () => {
    const rows = normalizeMoves(project([{ mode: 'G0', targets: { X: -2 } }]));
    assert.equal(rows[0].targets.X, -2);
    assert.throws(() => conversationalGCode(rows), /Set a feed/);
});

test('Running a conversational job rechecks the controller before loading and starting the saved program', () => {
    const conversational = Object.create(ActuatorConversational.prototype);
    const moves = normalizeMoves(project([{ mode: 'G1', feed: 120, targets: { X: -30 } }]));
    const called = [];
    let confirm;
    const motion = { state: 'Idle', canMove: () => true };
    Object.assign(conversational, {
        moves, setMessage: message => called.push(message), dashboard: {
            motion, settings: { applicationMode: 'actuator', settings: {} },
            movementConfig: () => ({ min: -100, max: 0, feed: 200 }), cancelTimedMove() {},
        },
    });
    context.window = {
        reporter: { showConfirm: (_title, _message, action) => { confirm = action; } },
        loadGCode: code => called.push(code),
        jobController: { getApiStatus: () => ({ active: false }), runCurrentJob: () => called.push('run') },
    };
    conversational.run();
    assert.deepEqual(called, []);
    motion.state = 'Alarm';
    confirm();
    assert.match(called.pop(), /idle/);
    motion.state = 'Idle';
    conversational.run();
    confirm();
    assert.match(called[0], /G53 G1 X-30 F120/);
    assert.equal(called[1], 'run');
});
