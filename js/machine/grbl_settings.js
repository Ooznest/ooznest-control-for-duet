import { registerModal } from '../ui/modal.js';
import { TOOLHEAD_SLOTS, getToolheadOptions } from './toolhead-options.js';

// Standard Grbl 1.1 settings do not include enumeration metadata.
// Reference: https://github.com/gnea/grbl/wiki/Grbl-v1.1-Configuration
const GRBL_SETTING_INFO = {
    0: ['Step pulse', 'us'], 1: ['Step idle delay', 'ms'],
    2: ['Step port invert', 'mask'], 3: ['Direction port invert', 'mask'],
    4: ['Step enable invert', 'boolean'], 5: ['Limit pins invert', 'boolean'],
    6: ['Probe pin invert', 'boolean'], 10: ['Status report', 'mask'],
    11: ['Junction deviation', 'mm'], 12: ['Arc tolerance', 'mm'],
    13: ['Report inches', 'boolean'], 20: ['Soft limits', 'boolean'],
    21: ['Hard limits', 'boolean'], 22: ['Homing cycle', 'boolean'],
    23: ['Homing direction invert', 'mask'], 24: ['Homing feed', 'mm/min'],
    25: ['Homing seek', 'mm/min'], 26: ['Homing debounce', 'ms'],
    27: ['Homing pull-off', 'mm'], 30: ['Maximum spindle speed', 'RPM'],
    31: ['Minimum spindle speed', 'RPM'], 32: ['Laser mode', 'boolean']
};
for (const [axisIndex, axis] of ['X', 'Y', 'Z'].entries()) {
    GRBL_SETTING_INFO[100 + axisIndex] = [`${axis} travel resolution`, 'steps/mm'];
    GRBL_SETTING_INFO[110 + axisIndex] = [`${axis} maximum rate`, 'mm/min'];
    GRBL_SETTING_INFO[120 + axisIndex] = [`${axis} acceleration`, 'mm/s^2'];
    GRBL_SETTING_INFO[130 + axisIndex] = [`${axis} maximum travel`, 'mm'];
}

export class GrblSettings {
    constructor(ws, term) {
        this.ws = ws;
        this.term = term;

        // Data Store
        this.groups = {};       // Map: id -> { id, label, parentId }
        this.settings = {};     // Map: id -> { id, val, label, unit, type, format, min, max, groupId, desc }
        this.pendingChanges = {}; // Map: id -> newValue
        this.settingChangeHistory = this._loadSettingChangeHistory();

        // UI State
        this.activeGroupId = null;
        this.applicationGroup = null;
        this.applicationMode = localStorage.getItem('ooznest_application_mode') === 'actuator' ? 'actuator' : 'cnc';
        this.actuatorCoordinates = localStorage.getItem('ooznest_actuator_coordinates') === 'travel' ? 'travel' : 'machine';
        this.searchQuery = "";
        this.tableContainer = null;
        this.renderTimeout = null;
        this.writing = false;
        this.controllerIdentity = {};
        this.connectionGeneration = 0;
        const resetIdentity = () => { this.controllerIdentity = {}; this.connectionGeneration++; };
        this.ws.on('disconnect', resetIdentity);
        this.ws.on('connect', resetIdentity);
        this.ws.on('line', line => {
            const info = line.match(/^\[(VER|BOARD):(.+)\]$/);
            if (info) this.controllerIdentity[info[1] === 'VER' ? 'firmware' : 'board'] = info[2];
        });
    }

    init(containerId) {
        this.tableContainer = document.getElementById(containerId);
        if (!this.tableContainer) return;
        this._applyApplicationMode();
        this.render();
    }

    setApplicationMode(mode) {
        if (mode !== 'cnc' && mode !== 'actuator') return;
        this.applicationMode = mode;
        localStorage.setItem('ooznest_application_mode', mode);
        this._applyApplicationMode();
        this.render();
    }

    _applyApplicationMode() {
        document.documentElement.dataset.applicationMode = this.applicationMode;
        window.dispatchEvent(new Event('resize'));
    }

    setActuatorCoordinates(mode) {
        if (!['machine', 'travel'].includes(mode) || this.actuatorCoordinates === mode) return;
        this.actuatorCoordinates = mode;
        localStorage.setItem('ooznest_actuator_coordinates', mode);
        window.dispatchEvent(new Event('actuator-coordinates-changed'));
    }

    resetControllerData() {
        if (this.renderTimeout) clearTimeout(this.renderTimeout);
        this.groups = {};
        this.settings = {};
        this.pendingChanges = {};
        this.activeGroupId = null;
        this.searchQuery = '';
    }

    hasLoadedData() {
        return Object.keys(this.groups).length > 0 || Object.keys(this.settings).length > 0;
    }

    syncEmptyState() {
        if (!this.tableContainer || this.hasLoadedData()) return;
        this.render();
    }

    _loadSettingChangeHistory() {
        try {
            const saved = JSON.parse(localStorage.getItem('ooznest_grbl_setting_history') || '[]');
            return Array.isArray(saved) ? saved.slice(0, 100) : [];
        } catch {
            return [];
        }
    }

    _saveSettingChangeHistory() {
        try {
            localStorage.setItem('ooznest_grbl_setting_history', JSON.stringify(this.settingChangeHistory));
        } catch (error) {
            console.warn('[GrblSettings] Unable to save setting change history:', error);
        }
    }

    recordSentCommand(command) {
        const match = String(command || '').trim().match(/^\$(\d+)=([^\s]+)$/);
        if (!match) return;

        const [, id, to] = match;
        const setting = this.settings[id];
        const from = setting?.val ?? 'Unknown';
        if (String(from) === to) return;

        this.settingChangeHistory.unshift({
            id,
            label: setting?.label || 'Unknown setting',
            from: String(this._reviewValue(id, from)),
            to: String(this._reviewValue(id, to)),
            timestamp: Date.now()
        });
        this.settingChangeHistory.splice(100);
        this._saveSettingChangeHistory();
    }

    getSettingChangeHistory() {
        return [...this.settingChangeHistory];
    }

    // --- Commands ---

    fetchSettings() {
        if (this.writing) return;
        if (Object.keys(this.pendingChanges).length) {
            this._reporter()?.showConfirm('Discard unsaved settings?',
                'Refresh reloads controller values and discards your unsaved edits.',
                () => this._fetchSettings(), undefined, 'Discard and Refresh');
            return;
        }
        this._fetchSettings();
    }

    _fetchSettings() {
        if (!this.ws.isConnected || this.ws.duet || this.ws.isDuetSerial || this.writing) return;
        this.term.writeln(`\x1b[34m> Discovering ${this.ws.isGrblHAL ? 'grblHAL' : 'Grbl'} Settings...\x1b[0m`);

        // Reset Logic
        this.groups = {};
        this.settings = {};
        this.pendingChanges = {};
        this.activeGroupId = null;
        this.searchQuery = "";

        if (!this.ws.isGrblHAL) {
            this.ws.sendCommand('$$');
            return;
        }

        // 1. Get Groups ($EG)
        this.ws.sendCommand('$EG');

        // 2. Get Settings Structure ($ES)
        setTimeout(() => this.ws.sendCommand('$ES'), 200);

        // 3. Get Detailed Descriptions ($ESH)
        setTimeout(() => this.ws.sendCommand('$ESH'), 600);

        // 4. Get Values ($$)
        setTimeout(() => this.ws.sendCommand('$$'), 1000);
    }

    saveChanges() {
        if (this.writing) return;
        const ids = Object.keys(this.pendingChanges);
        if (ids.length === 0) {
            const reporter = window.reporter || (window.AlarmsAndErrors ? new window.AlarmsAndErrors(this.ws) : null);
            if (reporter) {
                reporter.showAlert('No Changes', 'No changes to save.');
            }
            return;
        }

        const reporter = window.reporter || (window.AlarmsAndErrors ? new window.AlarmsAndErrors(this.ws) : null);
        if (!reporter) {
            console.error('Reporter not available for modal');
            return;
        }
        const entries = ids.map(id => ({ id, value: String(this.pendingChanges[id]) }));
        const invalid = entries.filter(entry => this._validateSetting(entry.id, entry.value));
        if (invalid.length) {
            reporter.showAlert('Invalid settings', invalid.map(e => this._escape(`$${e.id}: ${this._validateSetting(e.id, e.value)}`)).join('<br>'));
            return;
        }
        this._showWriteReview('Save Settings', entries, [], {});
    }

    backup(options = {}) {
        if (Object.keys(this.pendingChanges).length && !options.confirmedLoadedValues) {
            if (options.prefix) {
                this.term.writeln('> Automatic settings backup skipped: unsaved edits exist. Save or discard them and take a manual backup first.');
                return null;
            }
            this._reporter()?.showConfirm('Back up loaded values?',
                'Unsaved edits are not included. Back up the last loaded controller values, or cancel and save/refresh first.',
                () => this.backup({ ...options, confirmedLoadedValues: true }), undefined, 'Back Up Loaded Values');
            return null;
        }
        const timestamp = new Date();
        const settings = {};
        for (const [id, s] of Object.entries(this.settings)) {
            settings[id] = s.val;
        }
        if (Object.keys(settings).length === 0) return null;

        const payload = {
            formatVersion: 2,
            scope: 'controller-settings-only',
            controller: { ...this.controllerIdentity, hostname: this.settings['300']?.val || null },
            timestamp: timestamp.toISOString(),
            settings
        };
        const data = JSON.stringify(payload, null, 2);
        const blob = new Blob([data], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const fileTimestamp = timestamp.toISOString().replace(/[:.]/g, '-');
        const prefix = options.prefix || 'grblhal_backup';
        a.download = `${prefix}_${fileTimestamp}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL?.(url);
        return { fileName: a.download, count: Object.keys(settings).length };
    }

    restore(file) {
        if (!file || this.writing) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const json = JSON.parse(e.target.result);
                if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid backup');
                const data = json.settings ?? json;
                if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid settings');
                const entries = [], skipped = [];
                for (const [id, val] of Object.entries(data)) {
                    const reason = this._validateSetting(id, val);
                    if (reason) skipped.push({ id, reason });
                    else entries.push({ id, value: String(val) });
                }
                this._showWriteReview('Restore Settings', entries, skipped, json.controller || {});
            } catch (err) {
                const reporter = window.reporter || (window.AlarmsAndErrors ? new window.AlarmsAndErrors(this.ws) : null);
                if (reporter) {
                    reporter.showAlert('Parse Error', 'Error parsing settings JSON file.');
                }
            }
        };
        reader.readAsText(file);
    }

    _reporter() { return window.reporter; }

    _escape(value) {
        return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    _validateSetting(id, value) {
        if (!/^\d+$/.test(id) || !Object.hasOwn(this.settings, id)) return 'Unknown setting';
        if (!['string', 'number'].includes(typeof value) || /[\r\n\x00-\x1f\x7f]/.test(String(value))) return 'Invalid value or command separator';
        const s = this.settings[id], type = s.type;
        if ([0, 1, 2, 3, 4, 5, 6].includes(type) || type === 'float' || type === 'mask') {
            const n = Number(value);
            if (!String(value).trim() || !Number.isFinite(n)) return 'Expected a finite number';
            if ([0, 1, 2, 3, 4, 5].includes(type) && !Number.isInteger(n)) return 'Expected an integer';
            if ([1, 2, 4].includes(type) && n < 0) return 'Mask cannot be negative';
            if (type === 0 && n !== 0 && n !== 1) return 'Expected 0 or 1';
            if (type === 3 && s.format && (n < 0 || n >= s.format.split(',').length)) return 'Invalid dropdown option';
            if (s.min !== undefined && s.min !== '' && n < Number(s.min)) return `Minimum is ${s.min}`;
            if (s.max !== undefined && s.max !== '' && n > Number(s.max)) return `Maximum is ${s.max}`;
        }
        return null;
    }

    _showWriteReview(title, entries, skipped, identity) {
        if (this.writing) return;
        if (!this.writeReviewRoot) {
            const root = document.createElement('div');
            root.id = 'settings-write-review';
            root.className = 'oz-modal hidden z-[1100] modal-radial-overlay';
            root.innerHTML = '<div class="oz-modal__dialog w-full max-w-2xl" data-modal-panel><div class="oz-modal__header"><h3></h3><button type="button" data-modal-close aria-label="Close settings review">×</button></div><div class="oz-modal__body"></div><div class="oz-modal__footer oz-modal__footer--actions"><button type="button" class="btn btn-secondary" data-modal-close>Cancel</button><button type="button" class="btn btn-primary" id="settings-write-confirm">Confirm</button></div></div>';
            document.body.appendChild(root);
            this.writeReviewRoot = root;
            this.writeReviewModal = registerModal(root);
        }
        const root = this.writeReviewRoot, escape = v => this._escape(v);
        const mismatch = Object.entries(identity).filter(([key, val]) => val && this.controllerIdentity[key] && val !== this.controllerIdentity[key]);
        const metadata = Object.entries(identity).map(([k, v]) => `${k}: ${v ?? 'unknown'}`).join(', ');
        const cell = value => `<td style="padding:8px;border-top:1px solid #dbe4e5;overflow-wrap:anywhere">${value}</td>`;
        const rows = entries.map(e => `<tr>${cell(`$${escape(e.id)} ${escape(this.settings[e.id].label || '')}`)}${cell(escape(this._reviewValue(e.id, this.settings[e.id].val)))}${cell(escape(this._reviewValue(e.id, e.value)))}</tr>`).join('');
        root.querySelector('h3').textContent = title;
        const backupDetails = title === 'Restore Settings' && metadata ? `<p style="margin-bottom:12px">${escape(metadata)}</p>` : '';
        root.querySelector('.oz-modal__body').innerHTML = `${backupDetails}${mismatch.length ? '<p style="margin-bottom:12px"><strong>This backup is from a different machine or firmware.</strong></p>' : ''}<div style="max-height:45vh;overflow:auto"><table class="w-full text-left" style="table-layout:fixed"><thead><tr><th style="width:50%;padding:8px">Setting</th><th style="padding:8px">Current</th><th style="padding:8px">New value</th></tr></thead><tbody>${rows}</tbody></table>${skipped.map(e => `<p>$${escape(e.id)}: ${escape(e.reason)}</p>`).join('')}</div>`;
        root.querySelectorAll('[data-modal-close]').forEach(b => { b.disabled = false; b.textContent = b.hasAttribute('aria-label') ? '×' : 'Cancel'; });
        const button = root.querySelector('#settings-write-confirm');
        button.hidden = false;
        button.textContent = title === 'Restore Settings' ? 'Restore Settings' : 'Save Settings';
        button.disabled = !entries.length;
        const generation = this.connectionGeneration;
        button.onclick = () => {
            if (generation !== this.connectionGeneration) {
                root.querySelector('.oz-modal__body').textContent = 'Connection changed. Close this review, Refresh and review the settings again.';
                button.disabled = true;
                return;
            }
            this._writeBatch(entries, root);
        };
        this.writeReviewModal.options.closeOnEscape = true;
        this.writeReviewModal.options.closeOnBackdrop = true;
        this.writeReviewModal.show();
    }

    _reviewValue(id, value) {
        return /password|passphrase|psk|secret/i.test(this.settings[id]?.label || '') || id === '75' ? '[hidden]' : value;
    }

    async _writeBatch(entries, root) {
        if (this.writing) return;
        const body = root.querySelector('.oz-modal__body');
        if (!this.ws.isConnected || (window.dro?.status && !['Idle', 'Alarm'].includes(window.dro.status))) {
            body.textContent = 'No values written. Connect to a safely stopped controller first.';
            return;
        }
        this.writing = true;
        root.querySelectorAll('button').forEach(b => { b.disabled = true; });
        this.writeReviewModal.options.closeOnEscape = false;
        this.writeReviewModal.options.closeOnBackdrop = false;
        const accepted = [], rejected = [], unknown = [];
        const generation = this.connectionGeneration;
        let attempted = 0;
        let stoppedReason = '';
        try {
            for (const entry of entries) {
                if (generation !== this.connectionGeneration || !this.ws.isConnected ||
                    (window.dro?.status && !['Idle', 'Alarm'].includes(window.dro.status))) break;
                const invalid = this._validateSetting(entry.id, entry.value);
                if (invalid) { rejected.push({ ...entry, response: invalid, notSent: true }); continue; }
                body.textContent = `Writing $${entry.id} (${++attempted} of ${entries.length}); waiting for controller acknowledgement…`;
                try {
                    const result = await this.ws.sendCommandWithAck(`$${entry.id}=${entry.value}`);
                    if (result.response === 'ok') {
                        accepted.push(entry);
                        this.settings[entry.id].val = entry.value;
                        if (String(this.pendingChanges[entry.id]) === entry.value) delete this.pendingChanges[entry.id];
                    } else {
                        rejected.push({ ...entry, response: result.response });
                        if (/^alarm:/i.test(result.response)) break;
                    }
                } catch (error) {
                    if (error.notSent) stoppedReason = `$${entry.id}: ${error.message}`;
                    else unknown.push({ ...entry, response: error.message });
                    break; // Never continue after losing acknowledgement alignment.
                }
            }
        } finally {
            this.writing = false;
            const notSent = entries.length - accepted.length - rejected.length - unknown.length;
            const summary = `${accepted.length} accepted; ${rejected.length} rejected; ${unknown.length} unconfirmed; ${notSent} not sent.`;
            const complete = accepted.length === entries.length;
            const cell = value => `<td style="padding:8px;border-top:1px solid #dbe4e5;overflow-wrap:anywhere">${value}</td>`;
            const rows = entries.map(entry => {
                const rejection = rejected.find(result => result.id === entry.id);
                const uncertain = unknown.find(result => result.id === entry.id);
                const saved = accepted.some(result => result.id === entry.id);
                const status = saved ? 'Accepted' : rejection ? 'Rejected' : uncertain ? 'Unconfirmed' : 'Not sent';
                const response = saved ? 'ok' : rejection?.response || uncertain?.response || '—';
                const command = `$${entry.id}=${this._reviewValue(entry.id, entry.value)}`;
                return `<tr>${cell(`<code>${this._escape(command)}</code>`)}${cell(status)}${cell(this._escape(response))}</tr>`;
            }).join('');
            body.innerHTML = `<p role="status" style="margin-bottom:12px"><strong>${complete ? 'All settings saved successfully.' : 'Some settings were not saved.'}</strong></p><div style="max-height:45vh;overflow:auto"><table class="w-full text-left" style="table-layout:fixed"><thead><tr><th style="padding:8px;width:40%">Command</th><th style="padding:8px;width:25%">Result</th><th style="padding:8px">Response</th></tr></thead><tbody>${rows}</tbody></table></div>${stoppedReason ? `<p style="margin-top:12px">${this._escape(stoppedReason)}</p>` : ''}${unknown.length ? '<p style="margin-top:12px">Unconfirmed commands may have reached the controller. Reconnect or Refresh and verify before retrying.</p>' : ''}${rejected.length || notSent ? '<p style="margin-top:12px">Rejected and unsent edits remain unsaved.</p>' : ''}`;
            this.term.writeln(`> Settings: ${summary}`);
            root.querySelectorAll('[data-modal-close]').forEach(b => { b.disabled = false; if (!b.hasAttribute('aria-label')) b.textContent = 'Close'; });
            root.querySelector('#settings-write-confirm').disabled = true;
            root.querySelector('#settings-write-confirm').hidden = true;
            this.writeReviewModal.options.closeOnEscape = true;
            this.writeReviewModal.options.closeOnBackdrop = true;
            this.render();
            if (this.ws.isConnected && !unknown.length && !stoppedReason) this.ws.sendCommand('$$');
        }
    }

    // --- Parser ---

    handleLine(line) {
        const info = line.match(/^\[(VER|BOARD):(.+)\]$/);
        if (info) this.controllerIdentity[info[1] === 'VER' ? 'firmware' : 'board'] = info[2];
        // 1. Groups
        if (line.startsWith('[SETTINGGROUP:')) {
            const content = line.slice(14, -1);
            const parts = content.split('|');
            const id = parts[0];

            this.groups[id] = {
                id: id,
                parentId: parts[1],
                label: parts[2]
            };

            if (this.activeGroupId === null) {
                this.activeGroupId = id;
            }
            return true;
        }

        // 2. Settings Structure
        if (line.startsWith('[SETTING:')) {
            const content = line.slice(9, -1);
            const parts = content.split('|');

            const id = parts[0];
            const type = parseInt(parts[4]);

            this.settings[id] = {
                id: id,
                groupId: parts[1] || '0',
                label: parts[2],
                unit: parts[3],
                type: type,
                format: parts[5],
                min: parts[6],
                max: parts[7],
                val: parts[8],
                desc: this.settings[id]?.desc || ''
            };

            // Force 744 and 745 to be axis bitmasks
            if (id === '744' || id === '745') {
                this.settings[id].type = 1; // 1 = Bitmask
                if (!this.settings[id].format) {
                    // Try to borrow axis names format from $23 (Homing dir invert), or default
                    this.settings[id].format = (this.settings['23'] && this.settings['23'].format)
                        ? this.settings['23'].format
                        : 'X,Y,Z,A,B,C';
                }
            }

            if (this.activeGroupId === null) this.activeGroupId = parts[1];

            this.debounceRender();
            return true;
        }

        // 3. Descriptions ($ESH)
        if (/^\d+\t/.test(line)) {
            const parts = line.trim().split(/\t+/);
            const id = parts[0];

            if (this.settings[id]) {
                const desc = parts.find(p => p.length > 20 && p.includes(' '));
                if (desc) this.settings[id].desc = desc;
            }
            return true;
        }

        // 4. Standard Values ($$)
        if (line.startsWith('$')) {
            const parts = line.split('=');
            if (parts.length === 2) {
                const id = parts[0].substring(1);
                if (isNaN(parseFloat(id))) return false;

                const val = parts[1].trim();

                if (this.settings[id]) {
                    this.settings[id].val = val;
                } else {
                    if (!this.ws.isGrblHAL) {
                        const [label, unit] = GRBL_SETTING_INFO[id] || [`Setting ${id}`, ''];
                        this.groups['0'] = { id: '0', parentId: null, label: 'Grbl Settings' };
                        if (this.activeGroupId === null) this.activeGroupId = '0';
                        this.settings[id] = { id, val, groupId: '0', label, unit, type: 'float' };
                    } else {
                        this.settings[id] = { id, val, groupId: '0', label: 'Unknown' };
                    }
                }

                this.debounceRender();
                return true;
            }
        }

        return false;
    }

    debounceRender() {
        if (this.renderTimeout) clearTimeout(this.renderTimeout);
        // Use a longer debounce so we don't block the UI thread constantly while reading hundreds of settings
        this.renderTimeout = setTimeout(() => {
            requestAnimationFrame(() => this.render());
        }, 500);
    }

    setActiveGroup(id) {
        console.log('[setActiveGroup]', id, 'pending:', Object.keys(this.pendingChanges).length);
        this.applicationGroup = id === 'application';
        if (!this.applicationGroup) this.activeGroupId = id;
        this.searchQuery = "";
        requestAnimationFrame(() => this.render());
    }

    setSearchQuery(query) {
        this.applicationGroup = null;
        this.searchQuery = query;
        this.render();
        setTimeout(() => {
            const input = document.getElementById('settings-search-input');
            if (input) {
                input.focus();
                const len = input.value.length;
                input.setSelectionRange(len, len);
            }
        }, 0);
    }

    // --- Helpers ---

    getGroupStats(groupId) {
        // Recursive search with cycle detection
        const getAllChildGroupIds = (pid, visited = new Set()) => {
            // Prevent infinite recursion if cycles exist
            if (visited.has(pid)) return [];
            visited.add(pid);

            let ids = [pid];
            // Filter children: must match parentId AND NOT be the parentId itself
            const children = Object.values(this.groups).filter(g => g.parentId == pid && g.id != pid);

            children.forEach(c => {
                ids = ids.concat(getAllChildGroupIds(c.id, visited));
            });
            return ids;
        };

        const allDescendants = getAllChildGroupIds(groupId);

        // Count direct subgroups (excluding self)
        const subgroupCount = Object.values(this.groups).filter(g => g.parentId == groupId && g.id != groupId).length;

        // Count all settings that belong to any group in the descendant tree
        const totalSettings = Object.values(this.settings).filter(s => allDescendants.includes(s.groupId)).length;

        return { subgroups: subgroupCount, settings: totalSettings };
    }

    // --- Rendering ---

    _emptyControllerSettings() {
        const isConnected = !!this.ws?.isConnected;
        const icon = isConnected ? 'sliders-horizontal' : 'plug-zap';
        const title = isConnected ? 'Settings Not Loaded' : 'Not Connected';
        const message = isConnected ? 'Click "Refresh" to load settings.' : 'Please connect to load settings...';

        return `
            <div class="flex items-center justify-center h-64">
                <div class="flex flex-col items-center gap-2 text-center text-grey">
                    <i data-lucide="${icon}" class="w-8 h-8 text-grey"></i>
                    <span class="font-bold text-secondary-dark">${title}</span>
                    <span class="text-xs text-grey">${message}</span>
                </div>
            </div>
        `;

    }

    render() {
        if (!this.tableContainer) return;

        // Restore Scroll Position Logic
        const sidebar = document.getElementById('settings-sidebar');
        const prevSidebarScroll = sidebar ? sidebar.querySelector('.overflow-y-auto').scrollTop : 0;

        // --- Prepare Data ---

        let settingsToDisplay = [];
        let displayTitle = "";
        let childGroups = [];
        const isRootGroup = group => group.id === '0' || group.label?.toLowerCase() === 'root';
        const groupLabel = group => isRootGroup(group) ? 'grblHAL Settings' : group.label;

        if (this.applicationGroup) {
            displayTitle = 'Ooznest Control Settings';
        } else if (this.searchQuery.trim().length > 0) {
            // SEARCH MODE
            const q = this.searchQuery.toLowerCase();
            settingsToDisplay = Object.values(this.settings).filter(s => {
                return s.id.includes(q) ||
                    (s.label && s.label.toLowerCase().includes(q)) ||
                    (s.desc && s.desc.toLowerCase().includes(q)) ||
                    String(s.val).toLowerCase().includes(q);
            });
            displayTitle = `Search Results (${settingsToDisplay.length})`;
        } else {
            // GROUP MODE
            const activeGroup = this.groups[this.activeGroupId];
            displayTitle = activeGroup ? groupLabel(activeGroup) : (this.activeGroupId === 'ungrouped' ? 'Other' : 'grblHAL Settings');

            // 1. Direct Settings
            settingsToDisplay = Object.values(this.settings).filter(s => s.groupId == this.activeGroupId);

            // 2. Subgroups
            childGroups = Object.values(this.groups)
                .filter(g => g.parentId == this.activeGroupId && g.id != this.activeGroupId)
                .sort((a, b) => parseInt(a.id) - parseInt(b.id));
        }

        settingsToDisplay.sort((a, b) => parseFloat(a.id) - parseFloat(b.id));
        const sortedGroups = Object.values(this.groups).sort((a, b) => parseInt(a.id) - parseInt(b.id));

        // --- Build HTML ---
        let html = `<div class="flex flex-row h-[calc(100vh-220px)] border border-grey-light rounded-lg bg-white overflow-hidden">`;

        // --- Left Sidebar ---
        html += `<div id="settings-sidebar" class="w-[140px] md:w-1/3 flex flex-col shrink-0">`;
        html += `
            <div class="p-0 sticky top-0 z-20">
                <div class="settings-sidebar-search-card">
                    <label for="settings-search-input" class="ooznest-label settings-sidebar-search-label">Search</label>
                    <div class="relative">
                        <input type="text" id="settings-search-input"
                            class="w-full pl-6 pr-2 py-2 text-[10px] md:text-xs border border-grey-light rounded bg-grey-bg focus:bg-white focus:border-primary outline-none transition-colors"
                            placeholder="Search settings..."
                            value="${this.searchQuery}"
                            oninput="window.grblSettings.setSearchQuery(this.value)">
                    </div>
                </div>
            </div>
            <div class="overflow-y-auto flex-1 bg-grey-bg p-2 md:p-3 space-y-2">
                <button type="button" onclick="window.grblSettings.setActiveGroup('application')"
                    class="settings-nav-item ${this.applicationGroup ? 'is-active' : ''} w-full text-left px-3 py-3 text-[10px] md:text-xs font-bold rounded-lg transition-all">
                    Ooznest Control Settings
                </button>
        `;

        if (!sortedGroups.some(isRootGroup)) {
            sortedGroups.unshift({ id: '0', label: 'grblHAL Settings' });
        }
        sortedGroups.forEach(g => {
            const isActive = !this.applicationGroup && (g.id == (this.activeGroupId ?? '0')) && (this.searchQuery === "");
            const isSubGroup = g.parentId && g.parentId !== '0';
            const indent = isSubGroup ? 'ml-4 md:ml-6 pl-4 md:pl-6' : '';
            const prefix = isSubGroup ? '- ' : '';
            const pendingCount = this._getPendingCount(g.id);
            html += `
                <button onclick="window.grblSettings.setActiveGroup('${g.id}')"
                    class="settings-nav-item ${isActive ? 'is-active' : ''} w-full text-left px-3 py-3 text-[10px] md:text-xs font-bold rounded-lg transition-all relative"
                    title="${groupLabel(g)}">
                    <span class="truncate ${pendingCount ? 'pr-6' : ''} ${indent}">${prefix}${groupLabel(g)}</span>
                    ${pendingCount > 0 ? `<span class="settings-nav-badge absolute right-2 top-1/2 -translate-y-1/2 text-[10px] md:text-xs font-bold px-1.5 py-0.5 rounded-full leading-none">${pendingCount}</span>` : ''}
                </button>
            `;
        });

        const hasUngrouped = Object.values(this.settings).some(s => !this.groups[s.groupId]);
        if (hasUngrouped) {
            const isActive = !this.applicationGroup && this.activeGroupId === 'ungrouped' && this.searchQuery === "";
            const pendingCount = this._getPendingCount('ungrouped');
            html += `
                <button onclick="window.grblSettings.setActiveGroup('ungrouped')"
                    class="settings-nav-item ${isActive ? 'is-active' : ''} w-full text-left px-3 py-3 text-[10px] md:text-xs font-bold rounded-lg transition-all relative mt-2">
                    <span class="truncate pr-6">Other</span>
                    ${pendingCount > 0 ? `<span class="settings-nav-badge absolute right-2 top-1/2 -translate-y-1/2 text-[10px] md:text-xs font-bold px-1.5 py-0.5 rounded-full leading-none">${pendingCount}</span>` : ''}
                </button>
            `;
        }
        html += `</div></div>`;

        // --- Right Panel ---
        html += `<div id="settings-main-panel" class="flex-1 overflow-y-auto bg-white relative w-0 flex flex-col min-h-0">`;

        // Header
        html += `
            <div class="px-4 py-2.5 border-b border-grey-light sticky top-0 z-20 flex items-center gap-2">
                ${this.searchQuery ? '<i data-lucide="search" style="width:14px;height:14px"></i>' : '<i data-lucide="folder" style="width:14px;height:14px"></i>'}
                <h3 class="font-bold text-secondary-dark text-xs uppercase tracking-wider truncate">${displayTitle}</h3>
            </div>
        `;

        // Content Area
        let hasContent = false;
        if (this.applicationGroup) {
            hasContent = true;
            html += `
                <table class="w-full text-left text-sm">
                    <thead class="bg-white text-grey uppercase text-[9px] md:text-[10px] tracking-wider border-b border-grey-light">
                        <tr>
                            <th scope="col" class="px-4 py-2 bg-surface">Description</th>
                            <th scope="col" class="px-4 py-2 bg-surface">Value</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-grey-light">
                        <tr class="hover:bg-grey-bg">
                            <td class="px-4 py-3 text-grey-dark font-bold text-xs">
                                <label for="application-mode">Mode</label>
                            </td>
                            <td class="px-4 py-3">
                                <select id="application-mode" class="oz-select oz-select--compact text-[10px] md:text-xs w-full"
                                    onchange="window.grblSettings.setApplicationMode(this.value)">
                                    <option value="cnc" ${this.applicationMode === 'cnc' ? 'selected' : ''}>CNC Mode</option>
                                    <option value="actuator" ${this.applicationMode === 'actuator' ? 'selected' : ''}>Actuator System Mode</option>
                                </select>
                            </td>
                        </tr>
                        ${this.applicationMode === 'actuator' ? `
                        <tr class="hover:bg-grey-bg">
                            <td class="px-4 py-3 text-grey-dark font-bold text-xs">
                                <label for="actuator-coordinates">Actuator Coordinates</label>
                            </td>
                            <td class="px-4 py-3">
                                <select id="actuator-coordinates" class="oz-select oz-select--compact text-[10px] md:text-xs w-full"
                                    onchange="window.grblSettings.setActuatorCoordinates(this.value)">
                                    <option value="machine" ${this.actuatorCoordinates === 'machine' ? 'selected' : ''}>Machine coordinates</option>
                                    <option value="travel" ${this.actuatorCoordinates === 'travel' ? 'selected' : ''}>Travel from home</option>
                                </select>
                            </td>
                        </tr>
                        ` : ''}
                    </tbody>
                </table>
            `;
        } else if (!this.applicationGroup && !this.hasLoadedData() && !this.searchQuery) {
            hasContent = true;
            html += this._emptyControllerSettings();
        }
        const subcategoryPanelClass = settingsToDisplay.length > 0
            ? 'p-4 bg-white border-b border-grey-light'
            : 'p-4 bg-white border-b border-grey-light flex-1';

        // 1. Render Subgroups (if any)
        if (childGroups.length > 0) {
            hasContent = true;
            html += `<div class="${subcategoryPanelClass}">`;
            html += `<h4 class="text-[10px] font-bold text-grey uppercase tracking-wider mb-2">Subcategories</h4>`;
            html += `<div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">`;

            childGroups.forEach(g => {
                const stats = this.getGroupStats(g.id);
                // "3 Subgroups • 45 Settings" or just "12 Settings"
                let metaText = `${stats.settings} ${stats.settings === 1 ? 'Setting' : 'Settings'}`;
                if (stats.subgroups > 0) metaText = `${stats.subgroups} Subgroups • ` + metaText;

                const subPending = this._getPendingCount(g.id);
                html += `
                    <button onclick="window.grblSettings.setActiveGroup('${g.id}')"
                        class="flex flex-col items-start p-3 bg-white border border-grey-light rounded-lg hover:border-primary hover:shadow-md hover:-translate-y-0.5 transition-all text-left group">
                        <span class="font-bold text-secondary-dark group-hover:text-primary-dark text-xs flex items-center gap-2">
                            <i data-lucide="folder" style="width:14px;height:14px"></i> ${groupLabel(g)}
                            ${subPending > 0 ? `<span class="bg-primary text-white text-[11px] font-bold px-1.5 py-0.5 rounded-full">${subPending}</span>` : ''}
                        </span>
                        <span class="text-[9px] font-bold text-grey uppercase mt-1">${metaText}</span>
                    </button>
                `;
            });
            html += `</div></div>`;
        }

        // 2. Render Settings Table (if any)
        if (settingsToDisplay.length > 0) {
            hasContent = true;
            html += `
                <table class="w-full text-left text-sm">
                    <thead class="bg-white text-grey uppercase text-[9px] md:text-[10px] tracking-wider border-b border-grey-light sticky top-0 z-10">
                        <tr>
                            <th class="px-1 md:px-4 py-2 w-8 md:w-16 bg-surface text-center md:text-left">$</th>
                            <th class="px-1 md:px-4 py-2 bg-surface w-auto">Description</th>
                            <th class="px-1 md:px-4 py-2 w-16 md:w-1/3 bg-surface">Value</th>
                            <th class="px-1 md:px-4 py-2 w-16 md:w-28 bg-surface whitespace-nowrap">Unit</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-grey-light">`;

            settingsToDisplay.forEach(s => {
                const isModified = this.pendingChanges[s.id] !== undefined;
                const displayValue = isModified ? this.pendingChanges[s.id] : s.val;
                const rowClass = isModified ? 'bg-yellow-50' : 'hover:bg-grey-bg';

                // Enrichment for Event Plugin settings ($760-$769)
                let enrichmentHtml = '';
                const idNum = parseInt(s.id);
                if (idNum >= 760 && idNum <= 769) {
                    enrichmentHtml = this._getEventPluginEnrichment(s);
                }

                html += `
                    <tr class="${rowClass} transition-colors group">
                        <td class="px-0.5 md:px-4 py-2 md:py-3 font-mono text-secondary-dark font-bold text-[10px] md:text-xs align-top text-center md:text-left break-all leading-tight">
                            <div class="pt-2 leading-tight">$${s.id}</div>
                        </td>
                        <td class="px-1 md:px-4 py-2 md:py-3 align-top">
                            <div class="pt-2 text-grey-dark font-bold text-[11px] md:text-xs leading-tight">${s.label}</div>
                            ${s.desc ? `<div class="hidden md:block text-[10px] text-grey mt-1 leading-tight max-w-md">${s.desc.replace(/\\n/g, '<br>')}</div>` : ''}
                            ${enrichmentHtml}
                        </td>
                        <td class="px-0.5 md:px-4 py-2 md:py-3 align-top">
                            ${this._renderInput(s, displayValue)}
                            ${isModified ? '<div class="text-[9px] md:text-[10px] text-primary-dark font-bold mt-0.5 text-right animate-pulse">Save?</div>' : ''}
                        </td>
                        <td class="px-0.5 md:px-4 py-2 md:py-3 text-[9px] md:text-xs text-grey align-top whitespace-nowrap leading-tight">
                            <div class="pt-2 leading-tight">${s.unit || '-'}</div>
                        </td>
                    </tr>
                `;
            });
            html += `</tbody></table>`;
        }

        // 3. True Empty State
        if (!hasContent) {
            html += `
                <div class="flex flex-col items-center justify-center h-64 text-grey opacity-50">
                    <i data-lucide="inbox" style="width:14px;height:14px"></i>
                    <p class="text-sm">No settings or subcategories found here.</p>
                </div>`;
        }

        html += `</div></div>`; // End Panel & Main Flex

        this.tableContainer.innerHTML = html;

        // Restore Scroll Positions
        const newSidebar = document.getElementById('settings-sidebar');
        if (newSidebar && !this.searchQuery) {
            const sbContainer = newSidebar.querySelector('.overflow-y-auto');
            if (sbContainer) sbContainer.scrollTop = prevSidebarScroll;
        }

        this._updateSaveButton();
        if (window.lucide) window.lucide.createIcons();
    }

    _updateSaveButton() {
        const btn = document.querySelector('#settings-toolbar .btn-primary');
        if (!btn) return;
        const count = Object.keys(this.pendingChanges).length;
        btn.innerHTML = count > 0
            ? `<i data-lucide="save" style="width:14px;height:14px"></i> Save (${count})`
            : `<i data-lucide="save" style="width:14px;height:14px"></i> Save`;
        btn.disabled = count === 0;
        if (window.lucide) window.lucide.createIcons();
    }

    _getEventPluginEnrichment(s) {
        // Cross-reference Event Plugin settings ($760-$769) with pin data from troubleshooting
        const trouble = window.troubleshooting;
        if (!trouble || !trouble.pinDefsByPin || Object.keys(trouble.pinDefsByPin).length === 0) return '';

        const val = s.val;
        if (!val || val === '-1' || val === '') return '';

        // Check if the value is a pin number
        const pinDef = trouble.pinDefsByPin[val];
        if (!pinDef) return '';

        // Check if this function is already assigned to another pin
        const assignedElsewhere = Object.entries(trouble.pinDefsByPin)
            .filter(([pin, def]) => pin !== val && def.label === pinDef.label)
            .map(([pin]) => `P${pin}`);

        let html = `<div class="flex flex-wrap gap-1 mt-1.5 text-[10px]">`;
        html += `<span class="font-bold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">${pinDef.hw}</span>`;
        html += `<span class="font-bold px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200">P${val}</span>`;
        if (pinDef.func) {
            html += `<span class="font-bold px-1.5 py-0.5 rounded bg-green-50 text-green-700 border border-green-200">${pinDef.func}</span>`;
        }
        if (pinDef.label !== s.label) {
            html += `<span class="text-grey italic">as ${pinDef.label}</span>`;
        }
        if (assignedElsewhere.length) {
            html += `<span class="font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">Also assigned: ${assignedElsewhere.join(', ')}</span>`;
        }
        html += '</div>';
        return html;
    }

    _getOptionDisplayLabel(setting, index, label) {
        if (index === 0 && String(setting.id) === '709') {
            return 'PWM Laser';
        }
        if (index === 0 && (String(setting.id) === '9' || setting.label === 'PWM spindle options')) {
            return 'Variable Speed PWM/0-10v Spindle';
        }
        return label;
    }

    _renderInput(s, val) {
        // 0: Boolean
        if (s.type === 0 || s.type === 'bool') {
            const checked = (val == '1' || val === 'on' || val === true);
            return `
                <div class="flex justify-end md:justify-start">
                <label class="inline-flex items-center cursor-pointer">
                    <input type="checkbox" class="sr-only peer"
                        oninput="window.grblSettings.update('${s.id}', this.checked ? 1 : 0)"
                        ${checked ? 'checked' : ''}>
                    <div class="relative w-7 md:w-9 h-4 md:h-5 bg-grey-light peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 md:after:h-4 after:w-3 md:after:w-4 after:transition-all peer-checked:bg-green-600"></div>
                </label>
                </div>
            `;
        }

        // 1: Bitmask (Checkbox List)
        if (s.type === 1 || s.type === 'mask') {
            const intVal = parseInt(val) || 0;
            if (!s.format) return `<input type="number" class="input-field h-7 md:h-8 px-1 text-xs" value="${val}" oninput="window.grblSettings.update('${s.id}', this.value)">`;

            const options = s.format.split(',');
            // Stacked vertical on mobile
            let html = `<div class="flex flex-col gap-1 border border-grey-light rounded p-1 bg-grey-bg">`;

            options.forEach((label, index) => {
                if (!label || label.toUpperCase() === 'N/A') return;
                const displayLabel = this._getOptionDisplayLabel(s, index, label);
                const bitMask = 1 << index;
                const isSet = (intVal & bitMask) !== 0;

                html += `
                    <label class="inline-flex items-center gap-1 cursor-pointer hover:bg-white rounded px-0.5 transition-colors">
                        <input type="checkbox" class="rounded text-primary focus:ring-primary h-3 w-3 border-grey-light"
                            onchange="window.grblSettings.updateMask('${s.id}', ${bitMask}, this.checked)"
                            ${isSet ? 'checked' : ''}>
                        <span class="text-[9px] md:text-[11px] text-grey-dark leading-none pt-0.5 truncate">${displayLabel}</span>
                    </label>
                `;
            });
            html += `</div>`;
            return html;
        }

        // 2: Exclusive bitfield (like bitmask but bit 0 gates all others)
        if (s.type === 2) {
            const intVal = parseInt(val) || 0;
            if (!s.format) return `<input type="number" class="input-field h-7 md:h-8 px-1 text-xs" value="${val}" oninput="window.grblSettings.update('${s.id}', this.value)">`;

            const options = s.format.split(',');
            const bit0Set = (intVal & 1) !== 0;
            let html = `<div class="flex flex-col gap-1 border border-grey-light rounded p-1 bg-grey-bg">`;

            options.forEach((label, index) => {
                if (!label || label.toUpperCase() === 'N/A') return;
                const displayLabel = this._getOptionDisplayLabel(s, index, label);
                const bitMask = 1 << index;
                const isSet = (intVal & bitMask) !== 0;
                const disabled = index > 0 && !bit0Set ? 'disabled' : '';

                html += `
                    <label class="inline-flex items-center gap-1 cursor-pointer hover:bg-white rounded px-0.5 transition-colors ${disabled ? 'opacity-40' : ''}">
                        <input type="checkbox" class="rounded text-primary focus:ring-primary h-3 w-3 border-grey-light"
                            onchange="window.grblSettings.updateMask('${s.id}', ${bitMask}, this.checked)"
                            ${isSet ? 'checked' : ''} ${disabled}>
                        <span class="text-[9px] md:text-[11px] text-grey-dark leading-none pt-0.5 truncate">${displayLabel}</span>
                    </label>
                `;
            });
            html += `</div>`;
            return html;
        }

        // 4: Axis mask (Checkbox List for X, Y, Z, A, B, C)
        if (s.type === 4) {
            const intVal = parseInt(val) || 0;
            let labels;
            if (s.format) {
                if (/^\d+$/.test(s.format)) {
                    labels = ['X', 'Y', 'Z', 'A', 'B', 'C'].slice(0, parseInt(s.format));
                } else {
                    labels = s.format.split(',').map(l => l.trim());
                }
            } else {
                labels = ['X', 'Y', 'Z', 'A', 'B', 'C'];
            }
            let html = `<div class="flex flex-col gap-1 border border-grey-light rounded p-1 bg-grey-bg">`;
            labels.forEach((label, index) => {
                if (!label || label.toUpperCase() === 'N/A') return;
                const bitMask = 1 << index;
                const isSet = (intVal & bitMask) !== 0;
                html += `
                    <label class="inline-flex items-center gap-1 cursor-pointer hover:bg-white rounded px-0.5 transition-colors">
                        <input type="checkbox" class="rounded text-primary focus:ring-primary h-3 w-3 border-grey-light"
                            onchange="window.grblSettings.updateMask('${s.id}', ${bitMask}, this.checked)"
                            ${isSet ? 'checked' : ''}>
                        <span class="text-[9px] md:text-[11px] text-grey-dark leading-none pt-0.5 truncate font-mono font-bold">${label}</span>
                    </label>
                `;
            });
            html += `</div>`;
            return html;
        }

        // Toolhead aliases share controller indexes; only their keys differ in the UI.
        if (s.type === 3 && s.format && TOOLHEAD_SLOTS.some(slot => slot.id === String(s.id))) {
            const options = this._availableToolheadOptions(s);
            const alias = this._toolheadAliases?.[s.id];
            let saved = window.store?.get('machine.toolheads');
            try { if (typeof saved === 'string') saved = JSON.parse(saved); } catch { saved = null; }
            const slot = { '395': 'primary', '511': 'secondary', '512': 'additional' }[String(s.id)];
            const profile = saved?.[slot]?.profile || (slot === 'primary' ? saved?.spindle : null);
            const selected = options.find(option => option.key === alias && String(option.value) === String(val))
                || options.find(option => option.profile === profile && String(option.value) === String(val))
                || options.find(option => String(option.value) === String(val));
            let html = `<select class="oz-select oz-select--compact text-[10px] md:text-xs w-full" oninput="window.grblSettings.updateToolhead('${s.id}', this.value)">`;
            for (const option of options) {
                html += `<option value="${option.key}" ${option === selected ? 'selected' : ''}>${this._escapeHtml(option.name)}</option>`;
            }
            return html + '</select>';
        }

        // 3: Enum (Select)
        if (s.type === 3 && s.format) {
            const options = s.format.split(',');
            let html = `<select class="oz-select oz-select--compact text-[10px] md:text-xs w-full" oninput="window.grblSettings.update('${s.id}', this.value)">`;

            options.forEach((label, index) => {
                html += `<option value="${index}" ${val == index ? 'selected' : ''}>${label}</option>`;
            });
            html += `</select>`;
            return html;
        }

        // 5: Integer; 6: Decimal
        if (s.type === 5 || s.type === 6 || s.type === 'float' || !s.type) {
            return `
                <input type="number" class="input-field h-7 md:h-8 text-[11px] md:text-xs font-mono w-full px-1"
                    value="${val}"
                    step="${s.type === 5 ? '1' : 'any'}"
                    ${s.min ? `min="${s.min}"` : ''}
                    ${s.max ? `max="${s.max}"` : ''}
                    oninput="window.grblSettings.update('${s.id}', this.value)">
            `;
        }

        // Fallback String
        return `
            <input type="text" class="input-field h-7 md:h-8 text-[11px] md:text-xs font-mono w-full px-1"
                value="${val}"
                oninput="window.grblSettings.update('${s.id}', this.value)">
        `;
    }

    _escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    }

    _toolheadOptions(setting) {
        return getToolheadOptions(setting.format.split(',').map((name, value) => ({ name: name.trim(), value })));
    }

    _availableToolheadOptions(setting) {
        const assigned = new Set();
        for (const { id } of TOOLHEAD_SLOTS) {
            if (id === String(setting.id)) continue;
            const other = this.settings[id];
            if (!other?.format) continue;
            const value = this.pendingChanges[id] ?? other.val;
            const option = this._toolheadOptions(other).find(option => String(option.value) === String(value));
            if (option && option.kind !== 'disabled') assigned.add(option.source);
        }
        const current = this.pendingChanges[setting.id] ?? setting.val;
        return this._toolheadOptions(setting).filter(option => option.kind === 'disabled'
            || String(option.value) === String(current) || !assigned.has(option.source));
    }

    updateToolhead(id, key) {
        const option = this._availableToolheadOptions(this.settings[id]).find(option => option.key === key);
        if (!option) return;
        this._toolheadAliases ||= {};
        this._toolheadAliases[id] = option.key;
        this.update(id, String(option.value));
        this.render();
    }

    _getPendingCount(groupId) {
        let count = 0;
        for (const sid of Object.keys(this.pendingChanges)) {
            if (this.settings[sid] && String(this.settings[sid].groupId) === String(groupId)) {
                count++;
            }
        }
        return count;
    }

    _updateSidebarBadges() {
        const sidebar = document.getElementById('settings-sidebar');
        if (!sidebar) return;
        const buttons = sidebar.querySelectorAll('button');
        buttons.forEach(btn => {
            const match = btn.getAttribute('onclick')?.match(/setActiveGroup\('(\w+)'\)/);
            if (!match) return;
            const groupId = match[1];
            const count = this._getPendingCount(groupId);
            const existingBadge = btn.querySelector('.absolute.right-1');
            if (count > 0) {
                if (existingBadge) {
                    existingBadge.textContent = String(count);
                } else {
                    const badge = document.createElement('span');
                    badge.className = 'absolute right-1 top-1/2 -translate-y-1/2 bg-primary text-white text-[10px] md:text-xs font-bold px-1.5 py-0.5 rounded-full leading-none';
                    badge.textContent = String(count);
                    btn.appendChild(badge);
                }
            } else {
                if (existingBadge) existingBadge.remove();
            }
        });
    }

    update(id, newVal) {
        if (String(this.settings[id].val) !== String(newVal)) {
            this.pendingChanges[id] = newVal;
        } else {
            delete this.pendingChanges[id];
        }
        this._updateSaveButton();
        this._updateSidebarBadges();
    }

    updateMask(id, bitMask, isChecked) {
        let currentVal = parseInt(
            this.pendingChanges[id] !== undefined ? this.pendingChanges[id] : this.settings[id].val
        ) || 0;

        if (isChecked) {
            currentVal |= bitMask;
        } else {
            currentVal &= ~bitMask;
        }

        this.update(id, currentVal);
    }
}
