import { ACTUATOR_AXES, ActuatorMotion, POSITION_TOLERANCE, actuatorNumber, axisRange, travelCoordinates } from './actuator-motion.js?v=20261207-travel';
import { registerModal } from '../ui/modal.js';

const widgets = {
    status: 'Controller Status',
    position: 'Position Display',
    home: 'Home Axis',
    goto: 'Go to Position',
    presets: 'Presets',
    jog: 'Up / Down',
    slider: 'Position Slider',
    step: 'Step Adjust',
    sequence: 'Position Sequence',
    timer: 'Timer',
};
const starter = ['status', 'position', 'home', 'goto', 'presets'];
const drivers = { X: 1, Y: 2, A: 3, Z: 4 };
const driverLabel = axis => drivers[axis] ? `Actuator ${drivers[axis]}` : axis;
const icons = { status: 'activity', position: 'ruler', home: 'crosshair', goto: 'keyboard', presets: 'bookmark',
    jog: 'move-vertical', slider: 'sliders-horizontal', step: 'calculator', sequence: 'list-ordered', timer: 'timer' };
const icon = name => `<i data-lucide="${name}" aria-hidden="true"></i>`;
const widgetPreviews = {
    status: ['See controller state, power readings, and limit inputs.', '<strong><span class="actuator-preview-dot"></span> Idle</strong><span>24.0 V · 0.42 A</span>'],
    position: ['Read the live position of one or more actuators.', '<span>Actuator 1</span><strong>125.000 <small>mm</small></strong>'],
    home: ['Home selected actuators and see their homing status.', '<span>Actuator 1</span><b>Homed ✓</b>'],
    goto: ['Enter a precise target and move an actuator there.', '<strong>250.00 <small>mm</small></strong><b>Move →</b>'],
    presets: ['Save named positions and return to them with one tap.', '<div><b>Left</b> <b>Center</b> <b>Right</b></div><span>At Center</span>'],
    jog: ['Jog an actuator in either direction.', '<div><b>↑ Up</b> <b>↓ Down</b></div>'],
    slider: ['Pick a target along the actuator’s travel.', '<strong>320 <small>mm</small></strong><meter min="0" max="500" value="320"></meter>'],
    step: ['Nudge an actuator by a configurable distance.', '<div><b>−</b> <strong>10 <small>mm</small></strong> <b>+</b></div><span>Distance per step</span>'],
    sequence: ['Move through configured positions with Previous and Next.', '<strong>1 → 2 → 3</strong><div><b>‹ Prev</b> <b>Next ›</b></div>'],
    timer: ['Schedule an actuator to move to a position at a set time.', '<strong>14:00</strong><span>Actuator 1 → 1,000 mm</span>'],
};
const regionOf = widget => widget?.region === 'sidebar' ? 'sidebar' : 'dashboard';
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}));
const field = (name, label, value, options = '') =>
    `<label class="actuator-field">${label}<input class="input-field" name="${name}" value="${escape(value)}" ${options}></label>`;
const button = (action, label, extra = '') =>
    `<button type="button" class="btn ${action === 'move' || action === 'home' ? 'btn-primary' : 'btn-secondary'}" data-action="${action}" ${extra}>${label}</button>`;

export function sequencePositions(value) {
    const source = String(value ?? '').trim();
    if (!source) return [];
    const values = source.split(/[,\n]/).map(actuatorNumber);
    if (values.some((position, index) => !Number.isFinite(position) ||
        values.slice(0, index).some(previous => Math.abs(previous - position) <= 2 * POSITION_TOLERANCE))) return [];
    return values;
}

export function currentPresetIndex(presets, position, homed, state) {
    if (!homed || !Number.isFinite(position) || state !== 'Idle') return -1;
    return (presets ?? []).findIndex(preset => Math.abs(actuatorNumber(preset.position) - position) <= POSITION_TOLERANCE);
}

export function nextScheduledTime(time, now = new Date()) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time ?? '')) return NaN;
    const [hour, minute] = time.split(':').map(Number);
    const deadline = new Date(now);
    deadline.setHours(hour, minute, 0, 0);
    if (deadline <= now) deadline.setDate(deadline.getDate() + 1);
    return deadline.getTime();
}

export function moveWidget(layout, id, destination, region) {
    const index = layout.findIndex(widget => widget.id === id);
    if (index < 0 || destination < 0 || destination >= layout.length) return false;
    if (index === destination && (!region || regionOf(layout[index]) === region)) return false;
    const [widget] = layout.splice(index, 1);
    if (region) widget.region = region;
    layout.splice(destination, 0, widget);
    return true;
}

export class ActuatorDashboard {
    constructor(root, sidebar, ws, settings, store) {
        this.root = root;
        this.sidebar = sidebar;
        this.settings = settings;
        this.store = store;
        const saved = store.get('actuatorDashboard');
        this.axes = saved?.axes ?? {};
        this.layout = Array.isArray(saved?.layout)
            ? saved.layout.filter(widget => Object.hasOwn(widgets, widget?.type) && Number.isSafeInteger(widget.id))
            : starter.map((type, index) => ({ id: index + 1, type, axis: 'X', region: index < 2 ? 'sidebar' : 'dashboard' }));
        this.nextId = Math.max(0, ...this.layout.map(widget => widget.id)) + 1;
        this.editing = false;
        this.drafts = new Map();
        this.timers = new Map();
        this.timerMessage = '';
        this.motion = new ActuatorMotion(ws, settings, () => !this.editing && document.documentElement.dataset.applicationMode === 'actuator',
            () => !!window.jobController?.getApiStatus?.().active, () => this.refresh());
        this.render();
        for (const zone of [root, sidebar]) this.bindZone(zone);
        document.addEventListener('pointermove', event => this.pointerMove(event), true);
        document.addEventListener('pointerup', event => this.release(event), true);
        document.addEventListener('pointercancel', event => this.release(event, true), true);
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') this.cancelDrag();
        });
        window.addEventListener('blur', () => {
            this.cancelDrag();
            this.cancelHold();
        });
        window.addEventListener('resize', () => this.updateVisibility());
        window.addEventListener('actuator-coordinates-changed', () => {
            this.widgetDialog?.hide();
            this.cancelHold();
            this.cancelTimedMove('Scheduled move cancelled after changing coordinates.');
            this.drafts.clear();
            this.render();
        });
        window.addEventListener('tab-shown', () => {
            if (this.editing && this.root.parentElement.classList.contains('hidden')) {
                this.editing = false;
                this.render();
            }
            this.updateVisibility();
        });
        window.addEventListener('actuator-sidebar-toggled', () => this.updateVisibility());
        document.addEventListener('visibilitychange', () => this.updateVisibility());
        setInterval(() => {
            if (!this.motion.live) this.cancelHold();
            this.tickTimers();
            if (this.active()) this.refresh();
        }, 500);
    }

    bindZone(root) {
        root.addEventListener('click', event => this.click(event));
        root.addEventListener('change', event => this.change(event));
        root.addEventListener('input', event => this.input(event));
        root.addEventListener('pointerdown', event => this.pointerDown(event));
        root.addEventListener('lostpointercapture', event => this.releaseHold(event.pointerId));
        root.addEventListener('keydown', event => this.keyDown(event));
        root.addEventListener('keyup', event => {
            if (event.key === ' ' || event.key === 'Enter') this.releaseHold('keyboard');
        });
        root.addEventListener('focusout', event => {
            if (event.target.matches('[data-hold]')) this.releaseHold('keyboard');
        });
    }

    active() {
        return !document.hidden && document.documentElement.dataset.applicationMode === 'actuator';
    }

    visible(region = 'dashboard') {
        if (!this.active()) return false;
        const phone = window.matchMedia('(max-width: 767px)').matches;
        const drawerOpen = this.sidebar.closest('#machine-sidebar').classList.contains('actuator-drawer-open');
        if (region === 'sidebar') return !phone || drawerOpen;
        return !(phone && drawerOpen) && !this.root.parentElement.classList.contains('hidden');
    }

    updateVisibility() {
        if (this.hold && !this.visible(this.hold.region)) this.cancelHold();
        this.refresh();
    }

    save() {
        this.store.set('actuatorDashboard', { axes: this.axes, layout: this.layout });
    }

    widgetFor(element) {
        const id = Number(element.closest('[data-widget]')?.dataset.widget);
        return this.layout.find(widget => widget.id === id);
    }

    cardElements() {
        return [this.root, this.sidebar].flatMap(zone => Array.from(zone.querySelectorAll('[data-widget]')));
    }

    widgetCard(id) {
        return this.cardElements().find(card => Number(card.dataset.widget) === id);
    }

    axis(widget) {
        return ACTUATOR_AXES.includes(widget.axis) ? widget.axis : 'X';
    }

    travelMode() {
        return this.settings?.actuatorCoordinates === 'travel';
    }

    frame(axis) {
        return travelCoordinates(this.settings?.settings ?? {}, axis, actuatorNumber(this.axes?.[axis]?.displayHome || 0));
    }

    display(axis, value) {
        const number = actuatorNumber(value);
        return this.travelMode() ? this.frame(axis)?.toDisplay(number) ?? NaN : number;
    }

    machine(axis, value) {
        const number = actuatorNumber(value);
        return this.travelMode() ? this.frame(axis)?.toMachine(number) ?? NaN : number;
    }

    displayValue(axis, value) {
        const position = this.display(axis, value);
        return Number.isFinite(position) ? position : '';
    }

    movementConfig(axis) {
        const frame = this.frame(axis);
        if (!frame) return {};
        return { min: this.travelMode() ? frame.min : frame.machineMin, max: this.travelMode() ? frame.max : frame.machineMax, feed: frame.feed };
    }

    selectedAxes(widget) {
        const saved = widget.type === 'home' ? widget.homeAxes : widget.positionAxes;
        const axes = Array.isArray(saved) ? [...new Set(saved.filter(axis => ACTUATOR_AXES.includes(axis)))] : [];
        return axes.length ? axes : [this.axis(widget)];
    }

    render() {
        this.cancelDrag();
        const selected = this.root.querySelector('[name="axis-config"]')?.value || this.configAxis || 'X';
        const setupOpen = this.root.querySelector('.actuator-setup-details')?.open;
        this.configAxis = selected;
        this.root.innerHTML = `
            <div class="actuator-toolbar">
                <h2 id="actuator-dashboard-title" class="font-bold text-secondary-dark">Actuator Dashboard</h2>
                ${button('stop', 'Stop jog', 'data-stop disabled')}
                ${button('edit', this.editing ? 'Done' : 'Edit dashboard', `aria-pressed="${this.editing}"`)}
            </div>
            <div class="actuator-feedback text-secondary-dark" role="status" data-motion-message></div>
            ${this.editing ? this.editor(selected) : ''}
            ${this.zone('dashboard')}
            ${this.layout.some(widget => regionOf(widget) === 'dashboard') || this.editing ? '' : '<p class="text-grey">Use Edit dashboard to add a widget.</p>'}
        `;
        this.sidebar.innerHTML = `<div class="actuator-sidebar-stop">${button('stop', 'Stop jog', 'data-stop disabled')}</div>${this.zone('sidebar')}`;
        if (setupOpen && this.editing) this.root.querySelector('.actuator-setup-details').open = true;
        this.refresh();
        window.lucide?.createIcons();
    }

    zone(region) {
        const cards = this.layout.filter(widget => regionOf(widget) === region);
        const isSidebar = region === 'sidebar';
        return `<div class="actuator-widgets${isSidebar ? ' actuator-sidebar-widgets' : ''}${this.editing ? ' is-editing' : ''}" data-widget-zone="${region}">
            ${cards.map(widget => this.card(widget)).join('')}
            ${this.editing ? `<div class="actuator-drop-area" data-drop-area>${icon('plus')}<span>Drop in ${isSidebar ? 'sidebar' : 'dashboard'}</span></div>` : ''}
        </div>`;
    }

    regionOptions(selected = 'dashboard') {
        return `<option value="dashboard" ${selected === 'dashboard' ? 'selected' : ''}>Dashboard tab</option>
            <option value="sidebar" ${selected === 'sidebar' ? 'selected' : ''}>Sidebar</option>`;
    }

    editor(axis) {
        const config = this.axes[axis] ?? {};
        return `<section class="actuator-card actuator-editor" aria-label="Dashboard setup">
            <p class="actuator-edit-hint">${icon('grip')} Drag a widget by its header. Drop it on a tile or in the other panel.</p>
            <div class="actuator-controls">
                ${button('add', `${icon('plus')} Add widget`, 'aria-haspopup="dialog"')}
            </div>
            <details class="actuator-setup-details"><summary>Axis setup</summary><fieldset class="actuator-axis-config">
                <legend class="sr-only">Axis setup</legend>
                <p class="text-sm text-grey">Travel limits and feed come from grblHAL settings.</p>
                <div class="actuator-controls">
                    <label class="actuator-field">Axis <select name="axis-config" class="oz-select">${this.axisOptions(axis)}</select></label>
                    ${field('axis-label', 'Name', config.label, 'maxlength="40"')}
                    ${this.travelMode() ? field('axis-displayHome', 'Displayed home (mm)', config.displayHome ?? 0, 'type="number" step="any"') : ''}
                </div>
            </fieldset></details>
        </section>`;
    }

    axisOptions(selected) {
        return [...Object.keys(drivers), ...ACTUATOR_AXES.filter(axis => axis === selected && !drivers[axis])]
            .map(axis => `<option value="${axis}" ${axis === selected ? 'selected' : ''}>${driverLabel(axis)}</option>`).join('');
    }

    card(widget) {
        const axis = this.axis(widget);
        const name = escape(widget.type === 'position'
            ? this.selectedAxes(widget).map(axis => this.axes[axis]?.label || driverLabel(axis)).join(', ')
            : this.axes[axis]?.label || driverLabel(axis));
        const title = widgets[widget.type];
        return `<article class="actuator-card actuator-tile" data-widget="${widget.id}" data-widget-type="${widget.type}" aria-label="${title}${widget.type === 'status' ? '' : `, ${name}`}">
            <header ${this.editing ? 'data-drag-header' : ''}>
                ${this.editing ? button('drag', icon('grip'), 'data-drag aria-label="Reorder widget. Use arrow keys to move."') : `<span class="actuator-icon">${icon(icons[widget.type])}</span>`}
                <h3>${title}</h3>
                ${['status', 'home', 'position'].includes(widget.type) ? '' : `<span class="actuator-axis-label">${name}</span>`}
                ${widget.type === 'presets' ? button('presets-config', icon('settings-2'),
                    'aria-label="Configure presets" title="Configure presets" aria-haspopup="dialog"') : ''}
                ${this.editing || ['timer', 'home', 'step', 'position'].includes(widget.type) ? button('widget-settings', icon('settings'),
                    `aria-label="Configure ${title}" title="Configure ${title}" aria-haspopup="dialog"`) : ''}
                ${this.editing ? button('remove', icon('trash-2'), `aria-label="Remove ${title}" title="Remove ${title}"`) : ''}
            </header>
            <div class="actuator-tile-body">
                ${this.cardBody(widget)}
                ${['jog', 'slider', 'goto', 'presets', 'step', 'sequence', 'timer'].includes(widget.type) ? `
                    <div class="actuator-homing-hint" data-homing-hint hidden>
                        <span>Disabled: not homed.</span>
                        <button type="button" class="btn btn-secondary" data-action="home" data-home="${axis}" aria-label="Home ${driverLabel(axis)}" hidden>Home?</button>
                    </div>` : ''}
            </div>
        </article>`;
    }

    cardBody(widget) {
        const draft = this.drafts.get(widget.id) ?? '';
        switch (widget.type) {
            case 'status': return `<div class="actuator-state"><span class="actuator-led" aria-hidden="true"></span><strong data-controller-state class="actuator-readout"></strong></div>
                <div class="actuator-power"><div><span>Voltage</span><strong data-voltage>—</strong></div><div><span>Current</span><strong data-current>—</strong></div></div>
                <span>Limit inputs</span>
                <div class="actuator-driver-inputs" aria-label="Limit inputs">
                    ${Object.entries(drivers).map(([axis, number]) => `<div><span>Actuator ${number}</span><span class="signal-badge signal-off" data-pin="${axis}" aria-label="Actuator ${number} limit input unavailable">—</span></div>`).join('')}
                </div>`;
            case 'position': return this.selectedAxes(widget).map(axis => `<div class="actuator-position-row" data-position-axis="${axis}">
                <span class="actuator-axis-label">${escape(this.axes[axis]?.label || driverLabel(axis))}</span>
                <strong data-position class="actuator-readout">—</strong>
                <div class="actuator-scale" hidden aria-hidden="true"><span></span></div>
                <span data-homed></span>
            </div>`).join('');
            case 'home': {
                const axes = this.selectedAxes(widget);
                return `<div class="actuator-driver-inputs actuator-home-rows">${axes.map(axis => `<div>
                    <span>${driverLabel(axis)}</span><span class="signal-badge signal-off" data-home-state="${axis}">—</span>
                    ${button('home', 'Home', `data-home="${axis}" aria-label="Home ${driverLabel(axis)}" disabled`)}
                </div>`).join('')}</div>
                <span class="text-sm text-grey" data-home-help></span>
                ${axes.length > 1 ? button('home', 'Home selected', 'data-home="" disabled') : ''}`;
            }
            case 'jog':
                return `<div class="actuator-controls actuator-equal">
                    ${button('hold', icon('chevron-up') + escape(widget.up || 'Up'), 'data-hold="up" disabled')}
                    ${button('hold', icon('chevron-down') + escape(widget.down || 'Down'), 'data-hold="down" disabled')}
                </div><span class="text-sm text-grey">Press and hold to move.</span>`;
            case 'step':
                return `<div class="actuator-controls actuator-equal">
                    ${button('step', '−', 'data-step="-1" aria-label="Decrease by one step" disabled')}
                    <strong class="actuator-step-size">${escape(widget.step ?? 1)} <small>${widget.stepUnit === 'in' ? 'in' : 'mm'} per step</small></strong>
                    ${button('step', '+', 'data-step="1" aria-label="Increase by one step" disabled')}
                </div>`;
            case 'slider':
                return `<span data-position class="text-secondary-dark"></span>
                <label class="actuator-field"><span class="sr-only">Target</span><input name="slider" type="range" step="any" aria-describedby="target-${widget.id}" disabled></label>
                <div class="actuator-range-labels" aria-hidden="true"><span data-range-min></span><span data-range-max></span></div>
                <div class="actuator-controls actuator-slider-footer"><strong id="target-${widget.id}" data-target>—</strong>
                ${button('move', 'Move', 'data-move disabled')}</div>`;
            case 'goto':
                return `<span data-position class="text-secondary-dark"></span><span data-range class="text-sm text-grey"></span>
                ${field('target', 'Target (mm)', draft, 'inputmode="decimal" maxlength="18" autocomplete="off"')}
                <div class="actuator-controls">${button('keypad', 'Keypad', 'aria-haspopup="dialog"')}
                ${button('move', 'Move', 'data-move disabled')}</div>`;
            case 'presets': {
                const presets = Array.isArray(widget.presets) ? widget.presets : [];
                return `<div class="actuator-preset-feedback">
                    <strong data-current-preset>No preset selected</strong><span data-position></span>
                </div>
                <div class="actuator-presets">${presets.map((preset, index) =>
                    button('preset', `<span>${escape(preset.name)}</span><strong data-saved-position="${index}">${this.displayValue(this.axis(widget), preset.position)} mm</strong>`, `data-preset="${index}" disabled`)
                ).join('')}</div>
                ${presets.length ? '' : '<span class="text-sm text-grey">No saved positions.</span>'}`;
            }
            case 'sequence': {
                const sequence = sequencePositions(widget.sequence);
                return `<ol class="actuator-sequence">
                    ${sequence.map((position, index) => `<li data-sequence-index="${index}"><span>Pos ${index + 1}</span><strong>${this.displayValue(this.axis(widget), position)} mm</strong></li>`).join('')}
                </ol>
                ${sequence.length ? '' : '<span class="text-sm text-grey">Add positions in Edit dashboard.</span>'}
                <div class="actuator-controls actuator-equal">
                    ${button('sequence', 'Previous', 'data-sequence="-1" disabled')}
                    ${button('sequence', 'Next', 'data-sequence="1" disabled')}
                </div>`;
            }
            case 'timer': {
                const target = actuatorNumber(widget.timerTarget);
                return `<div class="actuator-timer-dial"><strong data-timer-readout class="actuator-readout" aria-label="Scheduled time">${escape(widget.timerTime || '—')}</strong></div>
                <span data-timer-info class="text-sm text-grey">${widget.timerTime && Number.isFinite(target) ? `${driverLabel(this.axis(widget))} · ${this.displayValue(this.axis(widget), target)} mm` : 'Choose a time and position in settings.'}</span>
                <span data-timer-schedule></span>`;
            }
        }
    }

    cardOptions(widget) {
        switch (widget.type) {
            case 'jog': return field('widget-up', 'Up label', widget.up, 'maxlength="30"') +
                field('widget-down', 'Down label', widget.down, 'maxlength="30"');
            case 'step': return field('widget-step', 'Distance per step', widget.step ?? 1, 'type="number" min="0.0001" step="any" required') +
                `<label class="actuator-field">Unit <select name="widget-stepUnit" class="oz-select">
                    <option value="mm" ${widget.stepUnit !== 'in' ? 'selected' : ''}>Millimetres (mm)</option>
                    <option value="in" ${widget.stepUnit === 'in' ? 'selected' : ''}>Inches (in)</option>
                </select></label>`;
            case 'sequence': return field('widget-sequence', 'Positions in order (mm, separated by commas)',
                sequencePositions(widget.sequence).map(value => this.displayValue(this.axis(widget), value)).join(', '), 'maxlength="500"');
            case 'timer': return field('widget-timerTime', 'Local time', widget.timerTime, 'type="time" required') +
                field('widget-timerTarget', 'Position (mm)', this.displayValue(this.axis(widget), widget.timerTarget), 'type="number" step="any" required') +
                '<p class="text-sm text-grey">Runs once at the next occurrence while Ooznest Control stays open.</p>';
            default: return '';
        }
    }

    sequenceIndex(widget, position) {
        return sequencePositions(widget.sequence).findIndex(target => Math.abs(position - target) <= POSITION_TOLERANCE);
    }

    buttonTarget(control, widget, config) {
        const axis = this.axis(widget);
        const position = this.motion.position(axis);
        if (control.hasAttribute('data-move')) return this.machine(axis, this.drafts.get(widget.id));
        if (control.hasAttribute('data-preset')) return actuatorNumber(widget.presets?.[Number(control.dataset.preset)]?.position);
        if (control.hasAttribute('data-step')) {
            const step = actuatorNumber(widget.step ?? 1);
            const millimetres = widget.stepUnit === 'in' ? step * 25.4 : step;
            const direction = this.travelMode() ? this.frame(axis)?.direction : 1;
            return step > 0 ? actuatorNumber(position + Number(control.dataset.step) * millimetres * direction) : NaN;
        }
        if (control.hasAttribute('data-sequence')) {
            const index = this.sequenceIndex(widget, position);
            return sequencePositions(widget.sequence)[index + Number(control.dataset.sequence)];
        }
        const increasesMachine = !this.travelMode() || this.frame(axis)?.direction === 1;
        return (control.dataset.hold === 'up') === increasesMachine ? axisRange(config).max : axisRange(config).min;
    }

    refresh() {
        if (!this.motion || !this.active()) return;
        const { motion } = this;
        const message = this.root.querySelector('[data-motion-message]');
        if (!message) return;
        const timedMove = this.armedTimer();
        const feedback = motion.message || (motion.operation?.kind === 'home' ? 'Homing…' : motion.operation ? 'Moving…' :
            this.timerMessage || (timedMove ? 'Timed move armed' : motion.state));
        if (message.textContent !== feedback) message.textContent = feedback;
        for (const zone of [this.root, this.sidebar]) {
            const stop = zone.querySelector('[data-stop]');
            stop.disabled = !motion.ws.isConnected || motion.operation?.kind !== 'jog' || !!motion.operation.released;
        }
        for (const card of this.cardElements()) {
            const widget = this.widgetFor(card);
            if (!widget) continue;
            if (widget.type === 'position') {
                for (const row of card.querySelectorAll('[data-position-axis]')) {
                    const axis = row.dataset.positionAxis;
                    const position = this.travelMode() && !motion.homed(axis) ? NaN : this.display(axis, motion.position(axis));
                    const known = Number.isFinite(position);
                    const { min, max, valid } = axisRange(this.movementConfig(axis));
                    const endpoints = [this.display(axis, min), this.display(axis, max)];
                    const readout = row.querySelector('[data-position]');
                    const text = known ? `${position.toFixed(3)} mm` : '—';
                    if (readout.textContent !== text) readout.textContent = text;
                    const homing = row.querySelector('[data-homed]');
                    const state = motion.homed(axis) ? 'Homed' : motion.live ? 'Homing unconfirmed' : 'Position unavailable';
                    if (homing.textContent !== state) homing.textContent = state;
                    const scale = row.querySelector('.actuator-scale');
                    scale.hidden = !valid || !known;
                    if (valid && known) scale.style.setProperty('--position', `${Math.min(100, Math.max(0, 100 * (position - Math.min(...endpoints)) / Math.abs(endpoints[1] - endpoints[0])))}%`);
                }
                continue;
            }
            const axis = this.axis(widget);
            const config = this.movementConfig(axis);
            const { min, max, valid } = axisRange(config);
            const position = motion.position(axis);
            const displayedPosition = this.travelMode() && !motion.homed(axis) ? NaN : this.display(axis, position);
            const displayedBounds = [this.display(axis, min), this.display(axis, max)];
            const displayMin = Math.min(...displayedBounds);
            const displayMax = Math.max(...displayedBounds);
            if (widget.type === 'status') {
                const power = motion.live && motion.power && Date.now() - motion.power.at < 5000 ? motion.power : null;
                card.querySelector('[data-voltage]').textContent = power ? `${power.voltage.toFixed(2)} V` : '—';
                card.querySelector('[data-current]').textContent = power ? `${power.current.toFixed(2)} A` : '—';
                for (const pin of card.querySelectorAll('[data-pin]')) {
                    const letter = pin.dataset.pin;
                    const active = Boolean(motion.live && motion.inputPins.includes(letter));
                    const state = motion.live ? (active ? 'active' : 'inactive') : 'unavailable';
                    pin.classList.toggle('signal-on', active);
                    pin.classList.toggle('signal-off', !active);
                    pin.textContent = motion.live ? (active ? 'ON' : 'OFF') : '—';
                    pin.setAttribute('aria-label', `${driverLabel(letter)} limit input ${state}`);
                    pin.title = pin.getAttribute('aria-label');
                }
            }
            if (widget.type === 'status') card.dataset.state = motion.state;
            const positionText = Number.isFinite(displayedPosition) ? `${displayedPosition.toFixed(3)} mm` : '—';
            const writes = {
                '[data-controller-state]': motion.state,
                '[data-position]': `Current · ${positionText}`,
                '[data-range]': valid ? `Range · ${displayMin} to ${displayMax} mm` : 'Load valid travel and feed settings from grblHAL.',
                '[data-range-min]': valid ? `${displayMin} mm` : '',
                '[data-range-max]': valid ? `${displayMax} mm` : '',
                '[data-target]': this.drafts.has(widget.id) ? `${this.drafts.get(widget.id)} mm` : 'Choose a target',
            };
            for (const [selector, text] of Object.entries(writes)) {
                const element = card.querySelector(selector);
                if (element && element.textContent !== text) element.textContent = text;
            }
            const visible = this.visible(regionOf(widget));
            const ready = visible && motion.canMove(axis, config);
            const homingHint = card.querySelector('[data-homing-hint]');
            if (homingHint) {
                homingHint.hidden = this.editing || !motion.live || !Number.isFinite(position) || motion.homed(axis);
                homingHint.querySelector('button').hidden = homingHint.hidden || !visible || !motion.canHome([axis]);
            }
            const currentPreset = card.querySelector('[data-current-preset]');
            let matchedPreset = -1;
            if (currentPreset) {
                const known = Number.isFinite(position) && motion.homed(axis);
                matchedPreset = currentPresetIndex(widget.presets, position, known, motion.state);
                const text = matchedPreset >= 0 ? `At ${widget.presets[matchedPreset].name}`
                    : !Number.isFinite(position) ? 'Position unavailable'
                        : !known ? 'Homing unconfirmed' : motion.state === 'Idle' ? 'Between presets' : motion.state;
                if (currentPreset.textContent !== text) currentPreset.textContent = text;
            }
            if (widget.type === 'timer') this.refreshTimer(card, widget);
            for (const preset of card.querySelectorAll('[data-saved-position]')) {
                const value = this.display(axis, widget.presets[Number(preset.dataset.savedPosition)].position);
                const text = Number.isFinite(value) ? `${value} mm` : '—';
                if (preset.textContent !== text) preset.textContent = text;
            }
            if (widget.type === 'home') {
                for (const home of card.querySelectorAll('[data-home]')) {
                    home.disabled = !visible || !motion.canHome(home.dataset.home ? [home.dataset.home] : this.selectedAxes(widget));
                }
                for (const badge of card.querySelectorAll('[data-home-state]')) {
                    const axis = badge.dataset.homeState;
                    const homing = motion.operation?.kind === 'home' && motion.operation.axis === axis;
                    const homed = Boolean(motion.homed(axis)) && !homing;
                    const status = homing ? 'Homing…' : motion.live ? (homed ? 'Homed' : 'Unconfirmed') : '—';
                    if (badge.textContent !== status) badge.textContent = status;
                    badge.classList.toggle('signal-on', homed);
                    badge.classList.toggle('signal-off', !homed);
                }
                const flags = Number(motion.settings.settings['22']?.val);
                const help = card.querySelector('[data-home-help]');
                const text = motion.live && (!motion.ws.isGrblHAL || (flags & 3) !== 3)
                    ? 'Single-axis homing needs grblHAL with homing and single-axis commands enabled in $22.' : '';
                if (help.textContent !== text) help.textContent = text;
                help.hidden = !text;
            }
            const slider = card.querySelector('[name="slider"]');
            if (slider) {
                slider.disabled = this.editing || !valid;
                if (valid) {
                    slider.min = displayMin;
                    slider.max = displayMax;
                    if (document.activeElement !== slider) {
                        slider.value = this.drafts.get(widget.id) ?? (Number.isFinite(displayedPosition) ? displayedPosition : (displayMin + displayMax) / 2);
                    }
                }
            }
            const activeIndex = this.sequenceIndex(widget, position);
            const sequence = sequencePositions(widget.sequence);
            for (const item of card.querySelectorAll('[data-sequence-index]')) {
                const index = Number(item.dataset.sequenceIndex);
                const target = this.display(axis, sequence[index]);
                const readout = item.querySelector('strong');
                const text = Number.isFinite(target) ? `${target} mm` : '—';
                if (readout.textContent !== text) readout.textContent = text;
                if (index === activeIndex) item.setAttribute('aria-current', 'step');
                else item.removeAttribute('aria-current');
            }
            for (const control of card.querySelectorAll('[data-move], [data-hold], [data-step], [data-sequence], [data-action="preset"]')) {
                const target = this.buttonTarget(control, widget, config);
                const heldControl = this.hold?.control === control;
                const atPreset = control.dataset.action === 'preset' && Number(control.dataset.preset) === matchedPreset;
                if (atPreset) control.setAttribute('aria-current', 'true');
                else control.removeAttribute('aria-current');
                control.disabled = !heldControl && (!ready || atPreset || !Number.isFinite(target) || target < min || target > max ||
                    Math.abs(target - position) < 0.0001);
            }
        }
    }

    input(event) {
        if (!['slider', 'target'].includes(event.target.name)) {
            if (event.target.tagName === 'INPUT') this.change(event);
            return;
        }
        const widget = this.widgetFor(event.target);
        if (!widget) return;
        const value = event.target.name === 'slider' ? actuatorNumber(event.target.value) : event.target.value;
        this.drafts.set(widget.id, value);
        this.refresh();
    }

    change(event) {
        if (!this.editing) return;
        const field = event.target;
        const name = field.name;
        if (name === 'axis-config') {
            this.render();
            this.root.querySelector('[name="axis-config"]').focus();
        } else if (['axis-label', 'axis-displayHome'].includes(name)) {
            const config = this.axes[this.configAxis] ??= {};
            if (name === 'axis-displayHome') {
                if (field.value && !Number.isFinite(actuatorNumber(field.value))) return;
                for (const widget of this.layout.filter(widget => this.axis(widget) === this.configAxis)) {
                    this.drafts.delete(widget.id);
                    const target = this.widgetCard(widget.id)?.querySelector('[name="target"]');
                    if (target) target.value = '';
                }
            }
            config[name.slice(5)] = field.value;
            this.save();
            if (name === 'axis-label') {
                const label = field.value || driverLabel(this.configAxis);
                for (const card of this.cardElements()) {
                    const cardWidget = this.widgetFor(card);
                    if (cardWidget.type === 'position') {
                        const row = card.querySelector(`[data-position-axis="${this.configAxis}"] .actuator-axis-label`);
                        if (!row) continue;
                        row.textContent = label;
                        const names = this.selectedAxes(cardWidget).map(axis => this.axes[axis]?.label || driverLabel(axis));
                        card.setAttribute('aria-label', `Position Display, ${names.join(', ')}`);
                        continue;
                    }
                    if (['status', 'home'].includes(cardWidget.type) || this.axis(cardWidget) !== this.configAxis) continue;
                    card.querySelector('.actuator-axis-label').textContent = label;
                    card.setAttribute('aria-label', `${widgets[cardWidget.type]}, ${label}`);
                }
            }
        }
    }

    click(event) {
        const control = event.target.closest('[data-action]');
        if (!control) return;
        const action = control.dataset.action;
        const widget = this.widgetFor(control);
        if (action === 'stop') {
            this.cancelTimedMove('Timed move cancelled.');
            this.motion.stop();
        }
        if (action === 'edit') {
            const invalid = this.editing && (this.root.querySelector('[name^="axis-"]:invalid, [name^="widget-"]:invalid') ||
                this.sidebar.querySelector('[name^="widget-"]:invalid'));
            if (invalid) {
                const details = invalid.closest('details');
                if (details) details.open = true;
                invalid.reportValidity();
                return;
            }
            this.cancelHold();
            this.cancelTimedMove('Timed move cancelled while editing.');
            this.editing = !this.editing;
            this.render();
            this.root.querySelector('[data-action="edit"]').focus();
        }
        if (action === 'add' && this.editing) this.openWidgetDialog(null, 'gallery');
        if (!widget) return;
        const card = control.closest('[data-widget]');
        const axis = this.axis(widget);
        const config = this.movementConfig(axis);
        if (action === 'remove' && this.editing) {
            this.layout = this.layout.filter(item => item !== widget);
            this.drafts.delete(widget.id);
            this.timers.delete(widget.id);
            this.save();
            this.render();
            this.root.querySelector('[data-action="add"]').focus();
        }
        if (action === 'home' && this.visible(regionOf(widget))) {
            const selected = widget.type === 'home' ? this.selectedAxes(widget) : [axis];
            const axes = control.dataset.home ? [control.dataset.home] : selected;
            if (!axes.every(axis => selected.includes(axis)) || !this.motion.canHome(axes)) return;
            this.cancelTimedMove('Timed move cancelled for homing.');
            window.reporter?.showConfirm(axes.length === 1 ? `Home ${driverLabel(axes[0])}` : 'Home selected actuators',
                `${axes.map(driverLabel).join(', ')}. Ensure the path is clear before homing.`, () => {
                const current = widget.type === 'home' ? this.selectedAxes(widget) : [this.axis(widget)];
                if (this.layout.includes(widget) && current.join() === selected.join() && this.visible(regionOf(widget))) this.motion.home(axes);
            });
        }
        if (['move', 'preset', 'step', 'sequence'].includes(action) && this.visible(regionOf(widget))) {
            this.cancelTimedMove('Timed move cancelled for manual motion.');
            this.motion.move(axis, this.buttonTarget(control, widget, config), config);
        }
        if (['widget-settings', 'presets-config', 'keypad'].includes(action)) this.openWidgetDialog(widget, action);
    }

    savePreset(card, widget, capture, index) {
        const row = index === undefined ? card : card.querySelectorAll('[data-preset-row]')[index];
        if (!row) return false;
        const name = row.querySelector(index === undefined ? '[name="preset-name"]' : '[name="existing-preset-name"]');
        const field = row.querySelector(index === undefined ? '[name="preset-position"]' : '[name="existing-preset-position"]');
        const axis = this.axis(widget);
        if (capture && (!this.visible(regionOf(widget)) || !this.motion.canMove(axis, this.movementConfig(axis)))) return false;
        const position = capture ? actuatorNumber(this.motion.position(axis)) : this.machine(axis, field.value);
        if (!name.value.trim()) {
            name.required = true;
            name.reportValidity();
            return false;
        }
        if (!Number.isFinite(position)) {
            if (field) {
                field.setCustomValidity('Enter a valid position. Travel coordinates need controller settings.');
                field.reportValidity();
            }
            return false;
        }
        const preset = { name: name.value.trim(), position };
        if (index === undefined) (widget.presets ??= []).push(preset);
        else widget.presets[index] = preset;
        this.save();
        this.render();
        this.renderWidgetDialog(widget, 'presets-config');
        const status = this.widgetDialog.root.querySelector('[data-preset-status]');
        status.textContent = index === undefined ? `Added ${preset.name} at ${this.display(axis, preset.position)} mm.` : `Updated ${preset.name}.`;
        return true;
    }

    openWidgetDialog(widget, kind) {
        if (!this.widgetDialog) {
            const root = document.createElement('div');
            root.className = 'oz-modal hidden z-[1100] modal-radial-overlay actuator-dialog';
            root.setAttribute('aria-labelledby', 'actuator-dialog-title');
            root.innerHTML = `<div class="oz-modal__dialog w-full max-w-lg" data-modal-panel>
                <div class="oz-modal__header"><h3 id="actuator-dialog-title"></h3><button type="button" data-modal-close aria-label="Close">×</button></div>
                <div class="oz-modal__body"></div><div class="oz-modal__footer oz-modal__footer--actions"></div>
            </div>`;
            document.body.append(root);
            this.widgetDialog = registerModal(root);
            root.addEventListener('click', event => this.widgetDialogClick(event));
            root.addEventListener('input', event => {
                if (event.target.matches('[name="preset-position"], [name="existing-preset-position"]')) {
                    event.target.setCustomValidity('');
                }
            });
        }
        this.dialogWidget = widget;
        this.dialogKind = kind;
        this.renderWidgetDialog(widget, kind);
        this.widgetDialog.show();
    }

    renderWidgetDialog(widget, kind) {
        const root = this.widgetDialog.root;
        root.classList.toggle('actuator-dialog--keypad', kind === 'keypad');
        root.classList.toggle('modal-radial-overlay', kind !== 'keypad');
        root.classList.toggle('actuator-dialog--gallery', kind === 'gallery');
        const body = root.querySelector('.oz-modal__body');
        const footer = root.querySelector('.oz-modal__footer');
        if (kind === 'gallery') {
            root.querySelector('h3').textContent = 'Add widget';
            body.innerHTML = `<div class="actuator-gallery">${Object.entries(widgets).map(([type, title]) => {
                const [description, preview] = widgetPreviews[type];
                return `<article class="actuator-gallery-card">
                    <div class="actuator-preview actuator-preview--${type}" aria-hidden="true">
                        <span class="actuator-preview-icon">${icon(icons[type])}</span>
                        ${preview}
                    </div>
                    <h4>${title}</h4><p>${description}</p>
                    <div class="actuator-gallery-actions">${[['sidebar', 'Sidebar'], ['dashboard', 'Dashboard']].map(([region, label]) =>
                        button('add-widget', `+ ${label}`, `data-type="${type}" data-region="${region}" aria-label="Add ${title} to ${label}"`)).join('')}</div>
                </article>`;
            }).join('')}</div>`;
            body.scrollTop = 0;
            footer.innerHTML = '<button type="button" class="btn btn-secondary" data-modal-close>Close</button>';
            window.lucide?.createIcons();
            return;
        }
        const axis = this.axis(widget);
        root.querySelector('h3').textContent = kind === 'keypad' ? 'Target position'
            : kind === 'presets-config' ? 'Configure presets' : `${widgets[widget.type]} settings`;
        if (kind === 'keypad') {
            body.innerHTML = `${field('keypad-target', 'Target (mm)', this.drafts.get(widget.id), 'inputmode="decimal" maxlength="18" required')}
                <div class="actuator-keypad">${['7', '8', '9', '4', '5', '6', '1', '2', '3', '−', '0', '.', 'Clear', '⌫'].map(key =>
                    button('key', key, `data-key="${key}" aria-label="${key === '⌫' ? 'Backspace' : key}"`)).join('')}</div>`;
            footer.innerHTML = '<button type="button" class="btn btn-secondary" data-modal-close>Cancel</button><button type="button" class="btn btn-primary" data-action="apply-keypad">Use position</button>';
        } else if (kind === 'presets-config') {
            const capture = this.visible(regionOf(widget)) && this.motion.canMove(axis, this.movementConfig(axis));
            const presets = widget.presets ?? [];
            body.innerHTML = `<div class="actuator-preset-config">
                <p data-preset-status role="status"></p>
                ${presets.map((preset, index) => `<div class="actuator-preset-config-row" data-preset-row>
                    ${field('existing-preset-name', 'Preset name', preset.name, 'maxlength="40"')}
                    ${field('existing-preset-position', 'Position (mm)', this.displayValue(axis, preset.position), 'type="number" step="any"')}
                    ${button('update-preset', 'Save changes', `data-preset="${index}"`)}
                    ${button('delete-preset', 'Remove', `data-preset="${index}" aria-label="Remove ${escape(preset.name)}"`)}
                </div>`).join('')}
                <div class="actuator-preset-config-row">
                    ${field('preset-name', 'New preset name', '', 'maxlength="40"')}
                    ${field('preset-position', 'Position (mm)', '', 'type="number" step="any"')}
                    ${button('add-preset', 'Add preset')}
                    ${button('save-current', 'Save current position', capture ? '' : 'disabled')}
                </div>
            </div>`;
            footer.innerHTML = `<span class="actuator-preset-count">${presets.length} saved ${presets.length === 1 ? 'preset' : 'presets'}</span>
                <button type="button" class="btn btn-primary" data-action="finish-presets">Done</button>`;
        } else {
            body.innerHTML = `
                ${this.editing ? `<label class="actuator-field">Location <select name="widget-region" class="oz-select">${this.regionOptions(regionOf(widget))}</select></label>` : ''}
                ${['home', 'position'].includes(widget.type) ? `<fieldset><legend>${widget.type === 'home' ? 'Actuators to home' : 'Actuators to display'}</legend>
                    ${[...new Set([...Object.keys(drivers), ...this.selectedAxes(widget)])].map(axis => `<label class="actuator-schedule-switch">
                        <input type="checkbox" name="selected-axis" value="${axis}" ${this.selectedAxes(widget).includes(axis) ? 'checked' : ''}> ${driverLabel(axis)}
                    </label>`).join('')}
                    <p data-schedule-error role="alert"></p>
                </fieldset>` : widget.type !== 'status' ? `<label class="actuator-field">Actuator <select name="widget-axis" class="oz-select">${this.axisOptions(axis)}</select></label>` : ''}
                ${this.cardOptions(widget)}
                ${widget.type === 'timer' ? `<label class="actuator-schedule-switch"><input type="checkbox" name="enable-schedule" ${this.timers.get(widget.id)?.deadline ? 'checked' : ''}> Enable scheduled move</label><p data-schedule-error role="alert"></p>` : ''}`;
            footer.innerHTML = '<button type="button" class="btn btn-secondary" data-modal-close>Cancel</button><button type="button" class="btn btn-primary" data-action="apply-settings">Save settings</button>';
        }
    }

    widgetDialogClick(event) {
        const control = event.target.closest('[data-action]');
        const widget = this.dialogWidget;
        if (!control) return;
        const action = control.dataset.action;
        if (action === 'add-widget' && this.dialogKind === 'gallery' && this.editing) {
            const { type, region } = control.dataset;
            if (!Object.hasOwn(widgets, type) || !['sidebar', 'dashboard'].includes(region)) return;
            const id = this.nextId++;
            this.layout.push({ id, type, axis: this.configAxis, region });
            this.save();
            this.widgetDialog.hide();
            this.render();
            this.focusWidget(id, '[data-drag]');
            return;
        }
        if (!this.layout.includes(widget)) return;
        const root = this.widgetDialog.root;
        if (action === 'key' || action === 'apply-keypad') {
            const input = root.querySelector('[name="keypad-target"]');
            if (action === 'key') {
                const key = control.dataset.key;
                if (key === 'Clear') input.value = '';
                else if (key === '⌫') input.value = input.value.slice(0, -1);
                else if (key === '−') input.value = input.value.startsWith('-') ? input.value.slice(1) : '-' + input.value;
                else if (input.value.length < input.maxLength && (key !== '.' || !input.value.includes('.'))) input.value += key;
                input.setCustomValidity('');
                return;
            }
            input.setCustomValidity(Number.isFinite(actuatorNumber(input.value)) ? '' : 'Enter a numeric target.');
            if (!input.reportValidity()) return;
            this.widgetCard(widget.id).querySelector('[name="target"]').value = input.value;
            this.drafts.set(widget.id, input.value);
            this.widgetDialog.hide();
            this.refresh();
        } else if (action === 'apply-settings') {
            const sequence = root.querySelector('[name="widget-sequence"]');
            if (sequence) sequence.setCustomValidity(sequence.value.trim() && !sequencePositions(sequence.value).length
                ? 'Enter distinct positions separated by commas.' : '');
            const fields = [...root.querySelectorAll('[name^="widget-"]')];
            if (fields.some(field => !field.reportValidity())) return;
            const selectedAxis = root.querySelector('[name="widget-axis"]')?.value || this.axis(widget);
            const positionField = root.querySelector('[name="widget-timerTarget"]');
            const positions = sequence ? sequencePositions(sequence.value) : [];
            const canonicalSequence = positions.map(position => this.machine(selectedAxis, position));
            const canonicalTarget = positionField ? this.machine(selectedAxis, positionField.value) : NaN;
            if (canonicalSequence.some(position => !Number.isFinite(position)) || (positionField && !Number.isFinite(canonicalTarget))) {
                const field = positionField || sequence;
                field.setCustomValidity('Travel coordinates need valid controller settings.');
                field.reportValidity();
                field.setCustomValidity('');
                return;
            }
            if (['home', 'position'].includes(widget.type)) {
                const axes = [...root.querySelectorAll('[name="selected-axis"]:checked')].map(field => field.value);
                if (!axes.length) {
                    root.querySelector('[data-schedule-error]').textContent = 'Select at least one actuator.';
                    return;
                }
                widget[widget.type === 'home' ? 'homeAxes' : 'positionAxes'] = axes;
            }
            if (widget.type === 'timer') {
                const enabled = root.querySelector('[name="enable-schedule"]').checked;
                const updated = Object.fromEntries(fields.map(field => [field.name.slice(7), field.value]));
                const error = enabled ? this.enableTimer({ ...widget, ...updated, timerTarget: canonicalTarget }) : '';
                if (error) {
                    root.querySelector('[data-schedule-error]').textContent = error;
                    return;
                }
                if (!enabled && this.timers.get(widget.id)?.deadline) this.cancelTimedMove('Scheduled move disabled.');
            }
            if (fields.some(field => field.name === 'widget-axis' && field.value !== widget.axis)) this.drafts.delete(widget.id);
            const region = root.querySelector('[name="widget-region"]')?.value;
            for (const field of fields) if (field.name !== 'widget-region') widget[field.name.slice(7)] = field.value;
            if (sequence) widget.sequence = canonicalSequence.join(', ');
            if (positionField) widget.timerTarget = canonicalTarget;
            this.widgetDialog.hide();
            if (region && region !== regionOf(widget)) this.reorder(widget.id, this.layout.length - 1, region);
            else {
                this.save();
                this.render();
                this.focusWidget(widget.id, '[data-action="widget-settings"]');
            }
        } else if (action === 'finish-presets') {
            const name = root.querySelector('[name="preset-name"]');
            const position = root.querySelector('[name="preset-position"]');
            if ((name.value.trim() || position.value || position.validity.badInput) && !this.savePreset(root, widget, false)) return;
            this.widgetDialog.hide();
            this.focusWidget(widget.id, '[data-action="presets-config"]');
        } else if (action === 'delete-preset') {
            widget.presets.splice(Number(control.dataset.preset), 1);
            this.save();
            this.render();
            this.renderWidgetDialog(widget, 'presets-config');
        } else if (action === 'update-preset') this.savePreset(root, widget, false, Number(control.dataset.preset));
        else if (action === 'add-preset' || action === 'save-current') this.savePreset(root, widget, action === 'save-current');
    }

    pointerDown(event) {
        if (!event.isPrimary || event.button !== 0) return;
        const control = event.target.closest('[data-hold], [data-drag-header]');
        const widget = control && this.widgetFor(control);
        if (!widget || control.disabled) return;
        if (control.hasAttribute('data-hold')) {
            this.startHold(control, widget, event.pointerId);
            control.setPointerCapture(event.pointerId);
        } else if (this.editing) {
            const interactive = event.target.closest('button, a, input, select, textarea, summary');
            if (interactive && !interactive.hasAttribute('data-drag')) return;
            event.preventDefault();
            this.drag = { widget, pointer: event.pointerId, x: event.clientX, y: event.clientY };
            document.body.setPointerCapture(event.pointerId);
        }
    }

    dropTarget(event) {
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        const spot = hit?.closest('[data-widget], [data-drop-area], [data-drag-placeholder], [data-drop-region]');
        if (spot?.hasAttribute('data-drag-placeholder')) return this.drag.target;
        if (spot && (this.root.contains(spot) || this.sidebar.contains(spot) || this.drag.tray?.contains(spot))) return spot;
        const zone = hit?.closest('[data-widget-zone]');
        if (!zone) return null;
        return [...zone.children].filter(item => !item.hidden && !item.hasAttribute('data-drag-placeholder')).reduce((closest, item) => {
            const rect = item.getBoundingClientRect();
            const distance = Math.hypot(rect.x + rect.width / 2 - event.clientX, rect.y + rect.height / 2 - event.clientY);
            return !closest || distance < closest.distance ? { item, distance } : closest;
        }, null)?.item;
    }

    pointerMove(event) {
        if (this.drag?.pointer !== event.pointerId) return;
        if (!this.drag.ghost) {
            if (Math.hypot(event.clientX - this.drag.x, event.clientY - this.drag.y) < 6) return;
            const tile = this.widgetCard(this.drag.widget.id);
            const bounds = tile.getBoundingClientRect();
            const ghost = tile.cloneNode(true);
            ghost.classList.add('actuator-drag-ghost');
            ghost.removeAttribute('data-widget');
            ghost.style.width = `${bounds.width}px`;
            ghost.inert = true;
            ghost.setAttribute('aria-hidden', 'true');
            ghost.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
            const placeholder = document.createElement('div');
            placeholder.className = 'actuator-drag-placeholder';
            placeholder.dataset.dragPlaceholder = '';
            placeholder.dataset.widgetType = this.drag.widget.type;
            placeholder.style.minHeight = `${bounds.height}px`;
            placeholder.setAttribute('aria-hidden', 'true');
            tile.before(placeholder);
            tile.classList.add('actuator-dragging');
            const tray = document.createElement('div');
            tray.className = 'actuator-drag-tray';
            tray.setAttribute('aria-hidden', 'true');
            tray.innerHTML = '<span data-drop-region="sidebar">Pin to sidebar</span><span data-drop-region="dashboard">Move to dashboard</span>';
            document.body.append(ghost);
            document.body.append(tray);
            Object.assign(this.drag, { ghost, tile, placeholder, tray, offsetX: this.drag.x - bounds.x, offsetY: this.drag.y - bounds.y });
            for (const zone of [this.root, this.sidebar]) zone.classList.add('actuator-drag-active');
        }
        this.drag.ghost.style.translate = `${event.clientX - this.drag.offsetX}px ${event.clientY - this.drag.offsetY}px`;
        const target = this.dropTarget(event);
        if (target === this.drag.target) return;
        this.drag.target?.classList.remove('actuator-drop-target');
        target?.classList.add('actuator-drop-target');
        this.drag.target = target;
        const destination = target && this.widgetFor(target);
        if (destination && this.layout.indexOf(destination) > this.layout.indexOf(this.drag.widget)) {
            target.after(this.drag.placeholder);
        } else if (destination || target?.hasAttribute('data-drop-area')) {
            target.before(this.drag.placeholder);
        }
    }

    release(event, cancelled = false) {
        this.releaseHold(event.pointerId);
        if (this.drag?.pointer !== event.pointerId) return;
        const { widget, ghost } = this.drag;
        const target = !cancelled && ghost ? this.drag.target : null;
        const region = target?.dataset.dropRegion || target?.closest('[data-widget-zone]')?.dataset.widgetZone;
        const destination = target && this.widgetFor(target);
        this.cancelDrag();
        if (region) this.reorder(widget.id, destination ? this.layout.indexOf(destination) : this.layout.length - 1, region);
    }

    cancelDrag() {
        if (!this.drag) return;
        const { ghost, tile, target, placeholder, tray } = this.drag;
        this.drag = null;
        ghost?.remove();
        placeholder?.remove();
        tray?.remove();
        tile?.classList.remove('actuator-dragging');
        target?.classList.remove('actuator-drop-target');
        for (const zone of [this.root, this.sidebar]) zone.classList.remove('actuator-drag-active');
    }

    startHold(control, widget, pointer) {
        const region = regionOf(widget);
        if (this.hold || !this.visible(region)) return;
        this.cancelTimedMove('Timed move cancelled for manual motion.');
        const axis = this.axis(widget);
        const config = this.movementConfig(axis);
        this.hold = { control, pointer, region };
        if (!this.motion.move(axis, this.buttonTarget(control, widget, config), config, true)) this.cancelHold();
    }

    cancelHold() {
        this.hold = null;
        this.motion.stop(true);
        this.refresh();
    }

    releaseHold(pointer) {
        if (this.hold?.pointer === pointer) this.cancelHold();
    }

    keyDown(event) {
        const control = event.target.closest('button');
        const widget = control && this.widgetFor(control);
        if (!widget || control.disabled) return;
        if (control.hasAttribute('data-hold') && [' ', 'Enter'].includes(event.key)) {
            event.preventDefault();
            if (!event.repeat) this.startHold(control, widget, 'keyboard');
        }
        if (control.hasAttribute('data-drag') && ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) {
            event.preventDefault();
            this.moveWithinRegion(widget, ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1);
        }
    }

    moveWithinRegion(widget, direction) {
        const region = this.layout.filter(item => regionOf(item) === regionOf(widget));
        const destination = region[region.indexOf(widget) + direction];
        if (destination) this.reorder(widget.id, this.layout.indexOf(destination));
    }

    focusWidget(id, selector) {
        const card = this.widgetCard(id);
        const widget = card && this.widgetFor(card);
        if (widget && this.visible(regionOf(widget))) card.querySelector(selector)?.focus();
        else if (this.visible()) this.root.querySelector('[data-action="edit"]').focus();
    }

    reorder(id, destination, region) {
        if (!this.editing || !moveWidget(this.layout, id, destination, region)) return;
        const before = new Map(this.cardElements().map(card => [card.dataset.widget, card.getBoundingClientRect()]));
        this.save();
        this.render();
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            for (const card of this.cardElements()) {
                const from = before.get(card.dataset.widget);
                if (!from) continue;
                const to = card.getBoundingClientRect();
                if (from.x !== to.x || from.y !== to.y) card.animate?.([
                    { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' },
                ], { duration: 180, easing: 'ease-out' });
            }
        }
        this.widgetCard(id)?.querySelector('[data-drag]')?.focus({ preventScroll: true });
    }

    armedTimer() {
        return [...this.timers.values()].find(timer => timer.deadline && timer.target !== undefined);
    }

    refreshTimer(card, widget) {
        const target = this.display(this.axis(widget), widget.timerTarget);
        const info = card.querySelector('[data-timer-info]');
        const description = widget.timerTime && Number.isFinite(target) ? `${driverLabel(this.axis(widget))} · ${target} mm` : 'Choose a time and position in settings.';
        if (info.textContent !== description) info.textContent = description;
        const timer = this.timers.get(widget.id);
        const schedule = card.querySelector('[data-timer-schedule]');
        const deadline = timer?.deadline || nextScheduledTime(widget.timerTime);
        const when = Number.isFinite(deadline) ? new Date(deadline).toLocaleString([], {
            weekday: 'short', hour: 'numeric', minute: '2-digit',
        }) : '';
        const minutes = Math.max(1, Math.ceil((deadline - Date.now()) / 60000));
        const hours = Math.floor(minutes / 60);
        const remaining = hours ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${minutes} min`;
        const text = timer?.deadline ? `${when} · in ${remaining}` : 'Schedule disabled';
        if (schedule.textContent !== text) schedule.textContent = text;
        card.classList.toggle('is-armed', !!timer?.deadline);
    }

    enableTimer(widget) {
        const deadline = nextScheduledTime(widget.timerTime);
        if (this.editing) return 'Finish editing the dashboard before enabling a scheduled move.';
        const axis = this.axis(widget);
        const config = this.movementConfig(axis);
        const { min, max } = axisRange(config);
        const target = actuatorNumber(widget.timerTarget);
        const armed = this.armedTimer();
        if (armed && armed !== this.timers.get(widget.id)) return 'Disable the other scheduled move first.';
        if (!Number.isFinite(deadline) || !Number.isFinite(target)) return 'Enter a time and a target position.';
        if (!this.motion.canMove(axis, config)) return 'The actuator must be homed, idle, and have travel limits and feed set.';
        if (target < min || target > max) {
            const endpoints = [this.display(axis, min), this.display(axis, max)];
            return `Enter a target between ${Math.min(...endpoints)} and ${Math.max(...endpoints)} mm.`;
        }
        this.timers.set(widget.id, { deadline, axis, target });
        this.timerMessage = '';
        return '';
    }

    cancelTimedMove(message) {
        const timer = this.armedTimer();
        if (!timer) return;
        timer.deadline = null;
        this.timerMessage = message;
        this.refresh();
    }

    tickTimers(now = Date.now()) {
        const timedMove = this.armedTimer();
        if (timedMove && (!this.motion.canMove(timedMove.axis, this.movementConfig(timedMove.axis)) || this.editing)) {
            this.cancelTimedMove('Scheduled move cancelled because the actuator is unavailable.');
        }
        for (const timer of this.timers.values()) {
            if (!timer.deadline || now < timer.deadline) continue;
            const wasLate = now - timer.deadline > 1000;
            timer.deadline = null;
            if (wasLate || !this.motion.move(timer.axis, timer.target, this.movementConfig(timer.axis))) {
                this.timerMessage = 'Scheduled time reached. The actuator did not move.';
            } else this.timerMessage = 'Scheduled move sent.';
        }
    }
}
