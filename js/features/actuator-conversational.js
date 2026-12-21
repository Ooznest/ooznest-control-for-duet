import { actuatorNumber, axisRange } from './actuator-motion.js?v=20261207-travel';

const axes = ['X', 'Y', 'A', 'Z'];
const modes = ['G0', 'G1'];
const outputs = { unchanged: '', spindle: 'M3', laser: 'M4', off: 'M5' };
const coolant = { unchanged: '', on: 'M8', off: 'M9' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function normalizeMoves(project) {
    if (project?.version !== 1 || !Array.isArray(project.moves) || project.moves.length > 500) {
        throw new Error('Expected a version 1 actuator job with up to 500 moves.');
    }
    return project.moves.map((move, index) => {
        const bad = message => { throw new Error(`Move ${index + 1}: ${message}`); };
        if (!modes.includes(move?.mode) || !move.targets || Array.isArray(move.targets) || typeof move.targets !== 'object') {
            bad('choose G0 or G1 and enter actuator positions.');
        }
        const targets = {};
        for (const [axis, value] of Object.entries(move.targets)) {
            const target = actuatorNumber(value);
            if (!axes.includes(axis) || !Number.isFinite(target)) bad('invalid actuator position.');
            targets[axis] = target;
        }
        if (!Object.keys(targets).length) bad('enter at least one actuator position.');
        const feed = move.mode === 'G1' ? actuatorNumber(move.feed) : null;
        if (move.mode === 'G1' && !(feed > 0)) bad('enter a positive feed for G1.');
        const output = move.output ?? 'unchanged';
        const cooling = move.coolant ?? 'unchanged';
        if (!Object.hasOwn(outputs, output) || !Object.hasOwn(coolant, cooling)) bad('invalid output choice.');
        const pwm = move.pwm === null || move.pwm === undefined || move.pwm === '' ? null : actuatorNumber(move.pwm);
        if (pwm !== null && !(pwm >= 0)) bad('enter a non-negative PWM setpoint.');
        if (output === 'laser' && pwm === null) bad('laser PWM requires a setpoint.');
        if (output === 'off' && pwm !== null) bad('clear the PWM setpoint when turning the output off.');
        const comment = move.comment ?? '';
        if (typeof comment !== 'string' || comment.length > 120) bad('comments can use up to 120 characters.');
        return { mode: move.mode, targets, feed, output, pwm, coolant: cooling, comment };
    });
}

export function conversationalGCode(moves) {
    const lines = ['G21 G90 G94', 'M5 M9 S0'];
    for (const move of moves) {
        if (!(move.feed > 0)) throw new Error('Set a feed on every move before generating G-code.');
        const comment = move.comment.replace(/[^\x20-\x7e]|[()]/g, ' ').trim();
        if (comment) lines.push(`(${comment})`);
        const spindle = outputs[move.output];
        const setsPower = (move.output === 'laser' || move.output === 'spindle') && move.pwm !== null;
        const cooling = coolant[move.coolant];
        const output = [setsPower ? `${spindle} S${move.pwm}` : spindle, cooling].filter(Boolean).join(' ');
        const words = axes.filter(axis => Object.hasOwn(move.targets, axis)).map(axis => `${axis}${move.targets[axis]}`);
        words.push(`F${move.feed}`);
        if (move.pwm !== null && !setsPower) words.push(`S${move.pwm}`);
        if (output) lines.push(output);
        lines.push(`G53 G1 ${words.join(' ')}`);
    }
    return [...lines, 'M5 M9', 'M2'].join('\n') + '\n';
}

export class ActuatorConversational {
    constructor(root, dashboard, store) {
        this.root = root;
        this.dashboard = dashboard;
        this.store = store;
        this.editing = null;
        this.moves = [];
        const saved = store.get('actuatorConversational');
        if (saved) {
            try { this.moves = normalizeMoves(saved); }
            catch (error) { this.message = error.message; }
        }
        root.innerHTML = `
            <div class="actuator-toolbar">
                <h2 class="font-bold text-secondary-dark">Conversational</h2>
                <button type="button" class="btn btn-secondary" data-job-action="import">Import JSON</button>
                <button type="button" class="btn btn-secondary" data-job-action="export">Export JSON</button>
                <button type="button" class="btn btn-primary" data-job-action="run">Run job</button>
                <input type="file" accept=".json,application/json" hidden>
            </div>
            <p class="actuator-feedback" role="status"></p>
            <form class="conversational-form">
                <div class="conversational-table-wrap">
                    <table class="conversational-table">
                        <thead><tr><th scope="col">Move</th>${axes.map((_, index) => `<th scope="col">Actuator ${index + 1}</th>`).join('')}
                            <th scope="col">Feed <small>mm/min</small></th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
                        <tbody></tbody>
                    </table>
                </div>
                <div class="conversational-add"><button type="button" class="btn btn-secondary" data-job-action="add">+ Add row</button></div>
            </form>
            <details class="conversational-code"><summary>G-code preview</summary><pre></pre></details>`;
        this.form = root.querySelector('form');
        this.form.addEventListener('submit', event => {
            event.preventDefault();
            this.saveRow();
        });
        root.addEventListener('click', event => this.click(event));
        root.querySelector('[type="file"]').addEventListener('change', event => this.import(event.target));
        window.addEventListener('actuator-coordinates-changed', () => {
            this.editing = null;
            this.renderRows();
        });
        window.addEventListener('tab-shown', event => {
            if (event.detail.id === root.id && this.editing === null) this.renderRows();
        });
        this.renderRows();
    }

    setMessage(message) {
        this.message = message;
        this.root.querySelector('[role="status"]').textContent = message;
    }

    renderRows() {
        const busy = this.editing === null ? '' : 'disabled';
        const rows = this.moves.map((move, index) => this.editing === index ? this.editRow(index, move) : `
            <tr class="conversational-row">
                <th scope="row">${index + 1}</th>
                ${axes.map(axis => {
                    const position = this.dashboard.displayValue(axis, move.targets[axis]);
                    return `<td>${position === '' ? '—' : position}</td>`;
                }).join('')}
                <td>${move.feed ?? 'Set feed'}</td>
                <td><div class="conversational-actions">
                    <button type="button" class="btn btn-secondary" data-job-action="earlier" data-row="${index}" aria-label="Move ${index + 1} earlier" ${index === 0 || busy ? 'disabled' : ''}>↑</button>
                    <button type="button" class="btn btn-secondary" data-job-action="later" data-row="${index}" aria-label="Move ${index + 1} later" ${index === this.moves.length - 1 || busy ? 'disabled' : ''}>↓</button>
                    <button type="button" class="btn btn-secondary" data-job-action="edit" data-row="${index}" ${busy}>Edit</button>
                    <button type="button" class="btn btn-secondary" data-job-action="remove" data-row="${index}" ${busy}>Remove</button>
                </div></td>
            </tr>
            ${move.comment || move.output !== 'unchanged' || move.coolant !== 'unchanged' || move.pwm !== null ? `<tr class="conversational-note"><td></td><td colspan="6">
                ${[move.comment, outputs[move.output], move.pwm === null ? '' : `S${move.pwm}`, move.coolant === 'unchanged' ? '' : `Aux ${move.coolant}`].filter(Boolean).map(escape).join(' · ')}
            </td></tr>` : ''}`).join('');
        this.form.querySelector('tbody').innerHTML = rows + (this.editing === this.moves.length ? this.editRow(this.editing)
            : !this.moves.length ? '<tr><td colspan="7" class="conversational-empty">No saved moves.</td></tr>' : '');
        const ready = this.moves.length && this.moves.every(move => move.feed > 0);
        this.root.querySelector('pre').textContent = ready ? conversationalGCode(this.moves)
            : this.moves.length ? 'Set a feed on every row to preview the job.' : '';
        this.root.querySelector('[data-job-action="run"]').disabled = !ready || this.editing !== null;
        this.root.querySelector('[data-job-action="export"]').disabled = !this.moves.length;
        this.root.querySelector('[data-job-action="add"]').disabled = this.editing !== null || this.moves.length >= 500;
        this.setMessage(this.message ?? '');
    }

    editRow(index, row) {
        const number = (name, label, value, extra = '', title = label) => `<label class="actuator-field">${title}
            <input class="input-field" type="number" name="${name}" aria-label="${label}" step="any" value="${escape(value)}" ${extra}></label>`;
        const select = (name, label, options, value) => `<label class="actuator-field">${label}
            <select class="oz-select" name="${name}">${options.map(([key, title]) => `<option value="${key}" ${key === value ? 'selected' : ''}>${title}</option>`).join('')}</select></label>`;
        return `<tr class="conversational-row is-editing"><th scope="row">${index + 1}</th>
            ${axes.map((axis, actuator) => `<td>${number(axis, `Actuator ${actuator + 1} (mm)`,
                this.dashboard.displayValue(axis, row?.targets[axis]), 'placeholder="—"', '')}</td>`).join('')}
            <td>${number('feed', 'Feed (mm/min)', row?.feed, 'min="0.0001" required', '')}</td>
            <td><div class="conversational-actions"><button type="submit" class="btn btn-primary">Save row</button>
            <button type="button" class="btn btn-secondary" data-job-action="cancel">Cancel</button></div></td></tr>
            <tr class="conversational-note is-editing"><td></td><td colspan="6"><div class="conversational-fields">
                ${select('output', 'Spindle / laser', [['unchanged', 'Leave as is'], ['spindle', 'Spindle on'], ['laser', 'Laser PWM'], ['off', 'Off']], row?.output)}
                ${number('pwm', 'PWM setpoint (S)', row?.pwm, 'min="0"')}
                ${select('coolant', 'Aux', [['unchanged', 'Leave as is'], ['on', 'On'], ['off', 'Off']], row?.coolant)}
                <label class="actuator-field">Comment<input class="input-field" name="comment" maxlength="120" value="${escape(row?.comment)}"></label>
            </div></td></tr>`;
    }

    saveRow() {
        const values = new FormData(this.form);
        const targets = {};
        for (const axis of axes) {
            const value = values.get(axis);
            if (value !== '') targets[axis] = this.dashboard.machine(axis, value);
        }
        try {
            const [move] = normalizeMoves({ version: 1, moves: [{
                mode: 'G1', targets, feed: values.get('feed'), output: values.get('output'),
                pwm: values.get('pwm'), coolant: values.get('coolant'), comment: values.get('comment'),
            }] });
            if (this.editing === null) return;
            this.moves[this.editing] = move;
            this.setMessage(`Move ${this.editing + 1} saved.`);
            this.editing = null;
            this.save();
            this.root.querySelector('[data-job-action="add"]').focus();
        } catch (error) {
            this.setMessage(error.message);
        }
    }

    save() {
        this.store.set('actuatorConversational', { version: 1, moves: this.moves });
        this.renderRows();
    }

    click(event) {
        const control = event.target.closest('[data-job-action]');
        if (!control) return;
        const index = Number(control.dataset.row);
        switch (control.dataset.jobAction) {
            case 'import': this.root.querySelector('[type="file"]').click(); break;
            case 'export': {
                const blob = new Blob([JSON.stringify({ version: 1, moves: this.moves }, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = 'actuator-job.json';
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                break;
            }
            case 'add':
            case 'edit':
                this.editing = control.dataset.jobAction === 'add' ? this.moves.length : index;
                this.renderRows();
                this.form.elements.X.focus();
                break;
            case 'cancel': this.editing = null; this.renderRows(); break;
            case 'remove':
                this.moves.splice(index, 1);
                this.editing = null;
                this.save();
                break;
            case 'earlier':
            case 'later': {
                const other = index + (control.dataset.jobAction === 'earlier' ? -1 : 1);
                [this.moves[index], this.moves[other]] = [this.moves[other], this.moves[index]];
                this.editing = null;
                this.save();
                break;
            }
            case 'run': this.run(); break;
        }
    }

    async import(input) {
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        try {
            if (file.size > 262144) throw new Error('Choose a job JSON file under 256 KB.');
            const moves = normalizeMoves(JSON.parse(await file.text()));
            const replace = () => {
                this.moves = moves;
                this.editing = null;
                this.setMessage(`Imported ${moves.length} ${moves.length === 1 ? 'move' : 'moves'}.`);
                this.save();
            };
            if (this.moves.length) window.reporter.showConfirm('Replace moves?', 'Importing this job replaces the current moves.', replace);
            else replace();
        } catch (error) { this.setMessage(error.message); }
    }

    runError(moves) {
        const { motion, settings } = this.dashboard;
        if (!moves.length) return 'Save at least one move.';
        if (settings.applicationMode !== 'actuator' || motion.state !== 'Idle' || motion.operation ||
            window.jobController?.getApiStatus?.().active) return 'The controller must be connected and idle.';
        const laserMode = String(settings.settings['32']?.val);
        const maxPwm = actuatorNumber(settings.settings['30']?.val);
        for (const [index, move] of moves.entries()) {
            if (!(move.feed > 0)) return `Move ${index + 1}: set a positive feed.`;
            if ((move.output === 'laser' && laserMode !== '1') || (move.output === 'spindle' && laserMode !== '0')) {
                return `Move ${index + 1}: check the controller’s spindle or laser mode ($32).`;
            }
            if (move.pwm !== null && (!Number.isFinite(maxPwm) || move.pwm > maxPwm)) {
                return `Move ${index + 1}: PWM exceeds the controller setting or $30 is unavailable.`;
            }
            for (const [axis, target] of Object.entries(move.targets)) {
                const config = this.dashboard.movementConfig(axis);
                const { min, max, feed } = axisRange(config);
                if (!motion.canMove(axis, config) || target < min || target > max || move.feed > feed) {
                    return `Move ${index + 1}, Actuator ${axes.indexOf(axis) + 1}: check homing, travel limits and feed.`;
                }
            }
        }
        return '';
    }

    run() {
        const moves = normalizeMoves({ version: 1, moves: this.moves });
        const error = this.runError(moves);
        if (error) {
            this.setMessage(error);
            return;
        }
        window.reporter.showConfirm('Run actuator job?', `Run ${moves.length} saved moves, including any spindle, laser and Aux commands?`, () => {
            const error = this.runError(moves);
            if (error) { this.setMessage(error); return; }
            this.dashboard.cancelTimedMove('Scheduled move cancelled for the job.');
            window.loadGCode(conversationalGCode(moves), 'actuator-job.gcode');
            window.jobController.runCurrentJob({ confirmed: true });
        });
    }
}
