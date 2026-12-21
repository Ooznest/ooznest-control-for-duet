export const ACTUATOR_AXES = ['X', 'Y', 'Z', 'A', 'B', 'C'];
export const POSITION_TOLERANCE = 0.01;

export function actuatorNumber(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()))) {
        return NaN;
    }
    const number = Number(value);
    return Number.isFinite(number) && Math.abs(number) <= 1e6 ? Number(number.toFixed(4)) : NaN;
}

export function axisRange(config) {
    const min = actuatorNumber(config?.min);
    const max = actuatorNumber(config?.max);
    const feed = actuatorNumber(config?.feed);
    return { min, max, feed, valid: min < max && feed > 0 };
}

export function travelCoordinates(settings, axis, displayedHome = 0) {
    const index = ACTUATOR_AXES.indexOf(axis);
    if (index < 0) return null;
    const read = id => actuatorNumber(settings[id]?.val);
    const flags = read(22), directionMask = read(23), pullOff = read(27);
    const travel = Math.abs(read(130 + index));
    const hardLimits = read(21);
    if (!Number.isInteger(flags) || !(flags & 1) || !Number.isInteger(directionMask) ||
        !Number.isInteger(hardLimits) || !(travel > pullOff) || !(pullOff >= 0)) return null;
    const direction = directionMask & (1 << index) ? 1 : -1;
    const forcedOrigin = Boolean(flags & 8);
    const home = forcedOrigin ? 0 : direction === 1 ? -travel + pullOff : -pullOff;
    const clearance = (hardLimits & 1) ? pullOff : 0;
    const far = forcedOrigin ? direction * (travel - clearance) : direction === 1 ? -clearance : -travel + clearance;
    if (direction * (far - home) <= 0) return null;
    return {
        direction,
        min: Math.min(home, far),
        max: Math.max(home, far),
        machineMin: forcedOrigin ? Math.min(home, far) : -travel + clearance,
        machineMax: forcedOrigin ? Math.max(home, far) : -clearance,
        feed: read(110 + index),
        toDisplay: machine => actuatorNumber((machine - home) * direction + displayedHome),
        toMachine: display => actuatorNumber(home + (display - displayedHome) * direction),
    };
}

function coordinates(report, key) {
    const field = report.find(part => part.startsWith(key + ':'));
    return field?.slice(key.length + 1).split(',').map(actuatorNumber);
}

export class ActuatorMotion {
    constructor(ws, settings, isEnabled, hasJob, onChange) {
        this.ws = ws;
        this.settings = settings;
        this.isEnabled = isEnabled;
        this.hasJob = hasJob;
        this.onChange = onChange;
        this.reset();
        ws.on('connect', () => this.reset());
        ws.on('disconnect', () => this.reset());
        ws.on('line', line => this.handleLine(line));
    }

    reset() {
        this.status = '';
        this.lastReport = 0;
        this.offsets = [];
        this.rawPosition = [];
        this.reportUnits = undefined;
        this.coordinateSystem = undefined;
        this.homedMask = 0;
        this.inputPins = '';
        this.power = null;
        this.operation = null;
        this.message = '';
        this.onChange();
    }

    handleLine(line) {
        if (/^(Grbl\b|grblHAL\b|ALARM:)/i.test(line)) {
            const alarm = line.toUpperCase().startsWith('ALARM:');
            this.reset();
            if (alarm) this.message = line;
            this.onChange();
            return;
        }
        if (!line.startsWith('<') || !line.endsWith('>')) return;
        const [state, ...report] = line.slice(1, -1).split('|');
        this.status = state.split(':')[0];
        this.lastReport = Date.now();
        this.inputPins = report.find(part => part.startsWith('Pn:'))?.slice(3) ?? '';
        const power = report.find(part => part.startsWith('INA219:'))?.slice(7).split(',').map(actuatorNumber);
        if (Number.isFinite(power?.[0]) && Number.isFinite(power?.[1])) {
            this.power = { voltage: power[0], current: power[1], at: this.lastReport };
        }
        const units = String(this.settings.settings['13']?.val);
        if (units !== this.reportUnits) {
            this.reportUnits = units;
            this.offsets = [];
        }
        const coordinateSystem = report.find(part => part.startsWith('WCS:'));
        if (coordinateSystem && coordinateSystem !== this.coordinateSystem) {
            this.coordinateSystem = coordinateSystem;
            this.offsets = [];
        }
        this.offsets = coordinates(report, 'WCO') ?? this.offsets;
        const work = coordinates(report, 'WPos');
        this.rawPosition = coordinates(report, 'MPos') ?? work?.map((value, index) => value + this.offsets[index]) ?? [];
        const homing = report.find(part => part.startsWith('H:'))?.match(/^H:([01])(?:,(\d+))?$/);
        if (homing?.[2] !== undefined) this.homedMask = Number(homing[2]) & 63;
        else if (homing?.[1] === '0') this.homedMask = 0;
        else if (homing?.[1] === '1') {
            // Without individual-axis status, only axes in the configured homing cycle are confirmed.
            this.homedMask = [44, 45, 46, 47, 48, 49].reduce((mask, id) => mask | Number(this.settings.settings[id]?.val), 0) & 63;
        }
        if (this.status === 'Alarm') this.homedMask = 0;
        if (this.operation?.acknowledged && (this.status === 'Idle' || this.status === 'Alarm')) {
            const remaining = this.operation.remaining;
            this.operation = null;
            if (remaining?.length) {
                if (this.status === 'Idle' && this.home(remaining)) return;
                this.message = 'Homing stopped before all selected actuators finished.';
            }
        }
        this.onChange();
    }

    get live() {
        return this.ws.isConnected && Date.now() - this.lastReport < 2500;
    }

    get state() {
        if (!this.ws.isConnected) return 'Disconnected';
        return this.live ? this.status : 'Waiting for status';
    }

    position(axis) {
        if (!this.live || !['0', '1'].includes(this.reportUnits)) return NaN;
        const index = ACTUATOR_AXES.indexOf(axis);
        if ((axis === 'X' && Number(this.settings.settings['32']?.val) === 2) ||
            (index >= 3 && (Number(this.settings.settings['376']?.val) & (1 << index)))) return NaN;
        return this.rawPosition[index] * (this.reportUnits === '1' ? 25.4 : 1);
    }

    homed(axis) {
        const index = ACTUATOR_AXES.indexOf(axis);
        return this.live && index >= 0 && !!(this.homedMask & (1 << index));
    }

    ready(axis, homing = false) {
        if (!this.isEnabled() || !this.live || this.operation || this.hasJob()) return false;
        if (!ACTUATOR_AXES.includes(axis) || !Number.isFinite(this.rawPosition[ACTUATOR_AXES.indexOf(axis)])) return false;
        if (homing) {
            const flags = Number(this.settings.settings['22']?.val);
            return this.ws.isGrblHAL && (flags & 3) === 3 && ['Idle', 'Alarm'].includes(this.status);
        }
        return this.status === 'Idle' && this.homed(axis) && Number.isFinite(this.position(axis));
    }

    canMove(axis, config) {
        const { min, max, valid } = axisRange(config);
        const current = this.position(axis);
        return this.ready(axis) && valid && current >= min - POSITION_TOLERANCE && current <= max + POSITION_TOLERANCE;
    }

    move(axis, value, config, held = false) {
        const target = actuatorNumber(value);
        const { min, max, feed } = axisRange(config);
        if (!this.canMove(axis, config) || !Number.isFinite(target) || target < min || target > max) return false;
        if (Math.abs(target - this.position(axis)) < 0.0001) return false;
        this.send(`$J=G21 G90 G53 ${axis}${target} F${feed}`, { held, kind: 'jog' });
        return true;
    }

    canHome(axes) {
        return axes.length > 0 && axes.every(axis => this.ready(axis, true));
    }

    home(selection) {
        const axes = [...new Set(Array.isArray(selection) ? selection : [selection])];
        if (!this.canHome(axes)) return false;
        const [axis, ...remaining] = axes;
        this.homedMask &= ~(1 << ACTUATOR_AXES.indexOf(axis));
        this.send(`$H${axis}`, { held: false, kind: 'home', axis, remaining });
        return true;
    }

    async send(command, operation) {
        this.operation = operation;
        this.message = '';
        this.onChange();
        try {
            const result = await this.ws.sendCommandWithAck(command, { timeoutMs: operation.kind === 'home' ? 60000 : 5000 });
            if (this.operation !== operation) return;
            if (result?.response !== 'ok') {
                this.message = result?.response || 'Controller rejected the command';
                this.operation = null;
            } else if (operation.kind === 'home') {
                Promise.resolve(this.ws.sendRealtime('\x87')).catch(() => {});
            }
        } catch (error) {
            if (this.operation !== operation) return;
            this.message = error.message || 'Controller did not confirm the command';
            if (error.notSent) this.operation = null;
            else if (operation.kind === 'jog') this.stop();
        } finally {
            if (this.operation === operation) {
                if (operation.released) this.cancelJog();
                operation.acknowledged = true;
            }
            this.onChange();
        }
    }

    stop(heldOnly = false) {
        const operation = this.operation;
        if (operation?.kind !== 'jog' || (heldOnly && !operation.held) || operation.released) return;
        operation.released = true;
        this.cancelJog();
    }

    cancelJog() {
        if (!this.ws.isConnected) return;
        Promise.resolve(this.ws.sendRealtime('\x85')).catch(() => {
            this.message = 'Jog cancel could not be sent. Check the controller.';
            this.onChange();
        });
    }
}
