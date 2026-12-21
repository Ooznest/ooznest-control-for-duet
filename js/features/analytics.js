import { registerModal } from '../ui/modal.js';

import { consentKey, noticeVersion, readConsent, createAnalyticsTransport } from './analytics-transport.js';

const configured = true;
const modal = registerModal('analytics-consent');
const allow = document.getElementById('analytics-allow');
const decline = document.getElementById('analytics-decline');
const status = document.getElementById('analytics-status');
const transport = createAnalyticsTransport('app');
let reportedOpen = false;
const analyticsJobs = new Map();
const runtime = window.electron?.isElectron ? 'electron' : window.cordova ? 'cordova' : 'web';
let controller = {};
let controllerTimer;
let controllerGeneration = 0;
let lastControllerReport;

function controllerProperties() {
    if (!window.ws?.isConnected) return {};
    const choice = readConsent();
    if (choice?.allowed !== true) return {};
    const board = controller.board || 'unknown';
    const type = window.ws.type;
    const medium = ['usb', 'webserial'].includes(type) ? 'USB' : window.ws.analyticsNetworkMedium || 'unknown';
    return { ...controller.firmware, controller_board: board, connection_medium: medium,
        controller_id: controller.id || `installation:${choice.installationId}:${board}`,
        controller_identity_basis: controller.id ? 'mac_sha256' : 'installation_board' };
}

async function reportController() {
    if (readConsent()?.allowed !== true || !window.ws?.isConnected) return;
    const generation = controllerGeneration;
    const owner = readConsent().installationId;
    const mac = controller.mac;
    if (mac && !controller.id && crypto.subtle) {
        try {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ooznest-controller:v1:${mac}`));
            if (generation !== controllerGeneration || mac !== controller.mac || readConsent()?.installationId !== owner) return;
            controller.id = 'mac:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        } catch { /* Without secure hashing, use the installation fallback. Never send the MAC. */ }
    }
    if (generation !== controllerGeneration || readConsent()?.installationId !== owner) return;
    const properties = controllerProperties();
    const key = JSON.stringify(properties);
    if (properties.controller_id && key !== lastControllerReport && capture('controller observed', properties)) lastControllerReport = key;
}

window.resetAnalyticsController = () => {
    clearTimeout(controllerTimer);
    controllerGeneration++;
    controller = {};
    lastControllerReport = undefined;
};
window.reportAnalyticsControllerLine = line => {
    if (!window.ws?.isConnected) return;
    const board = line.match(/^\[BOARD:([A-Za-z0-9][A-Za-z0-9 ._()+/@-]{0,95})\]$/i);
    const mac = line.match(/^\[MAC:((?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})\]$/i);
    if (board) controller.board = board[1].trim();
    if (mac) {
        const normalized = mac[1].replace(/-/g, ':').toLowerCase();
        if (normalized !== '00:00:00:00:00:00' && normalized !== 'ff:ff:ff:ff:ff:ff') {
            if (controller.mac !== normalized) controller.id = undefined;
            controller.mac = normalized;
        }
    }
    if (board || mac || line.startsWith('[VER:')) {
        clearTimeout(controllerTimer);
        controllerTimer = setTimeout(() => void reportController(), 500);
    }
};

function reportOpen() {
    if (reportedOpen || !capture('app opened')) return;
    reportedOpen = true;
    if (runtime === 'web' && ['https:', 'http:'].includes(location.protocol)) {
        capture('$pageview', { $current_url: location.origin + location.pathname, $pathname: location.pathname });
    }
}

function capture(event, properties = {}) {
    if (readConsent()?.allowed !== true) return false;
    properties = { ...properties, ...controllerProperties(), app_edition: 'duet' };
    const source = properties.source;
    if (event === 'job started') analyticsJobs.set(source, { id: crypto.randomUUID(), started: Date.now() });
    if (event.startsWith('job ') || event === 'SD job returned idle') {
        const job = analyticsJobs.get(source);
        properties = { ...properties, job_id: job?.id, start_observed: !!job,
            duration_seconds: job ? Math.max(0, Math.round((Date.now() - job.started) / 1000)) : undefined };
    }
    if (!transport.capture(event, properties)) return false;
    // Record meaningful active days without sending a background heartbeat.
    if (event !== '$pageview') {
        const choice = readConsent();
        const day = new Date().toISOString().slice(0, 10);
        try {
            const key = 'ooznest.analytics-milestones';
            let state = JSON.parse(localStorage.getItem(key));
            if (state?.owner !== choice.installationId) state = { owner: choice.installationId };
            if (!state.firstOpen) {
                transport.capture('app first observed');
                state.firstOpen = day;
            }
            if (state.activeDay !== day) {
                transport.capture('app active day');
                state.activeDay = day;
            }
            localStorage.setItem(key, JSON.stringify(state));
        } catch { /* Missing local milestones must not block the app. */ }
    }
    if (['job completed', 'job stream finished', 'job aborted', 'job observation lost', 'SD job returned idle'].includes(event)) analyticsJobs.delete(source);
    return true;
}

window.appAnalytics = capture;
let lastFirmwareReport;
window.reportAnalyticsFirmware = (family, version, buildSource) => {
    const firmwareVersion = typeof version === 'string' &&
        /^(?:\d{8}|\d+(?:\.\d+){1,3}[a-z]?(?:[-+]\d{8}|-?(?:beta|rc)\d+)?)$/i.test(version)
        ? version : 'unknown';
    const properties = { controller_family: family, firmware_version: firmwareVersion, build_source: buildSource };
    controller.firmware = properties;
    const key = JSON.stringify(properties);
    if (lastFirmwareReport !== key && capture('controller firmware detected', properties)) lastFirmwareReport = key;
};

document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-analytics-tool]');
    if (!button || button.disabled) return;
    capture('tool action selected', { tool: button.dataset.analyticsTool });
});

function showConsent() {
    const enabled = configured && readConsent()?.allowed === true;
    status.textContent = configured
        ? `Analytics is ${enabled ? 'on' : 'off'}.`
        : 'Analytics is currently unavailable.';
    decline.textContent = enabled ? 'Turn off analytics' : 'Decline analytics';
    allow.disabled = !configured || enabled;
    modal.show();
}

function saveConsent(allowed) {
    if (allowed && allow.disabled) return;
    const previous = readConsent();
    if (!allowed) {
        controllerGeneration++;
        controller.id = undefined;
        lastControllerReport = undefined;
        transport.cancel();
        reportedOpen = false;
        analyticsJobs.clear();
    }
    try {
        if (!allowed) {
            localStorage.removeItem(consentKey);
            localStorage.removeItem('ooznest.analytics-milestones');
        }
        localStorage.setItem(consentKey, JSON.stringify({
            allowed,
            installationId: allowed ? previous?.allowed ? previous.installationId : crypto.randomUUID() : undefined,
            version: noticeVersion,
            recordedAt: new Date().toISOString()
        }));
    } catch {
        transport.cancel();
        status.textContent = 'Could not save your choice. Analytics is off for this session.';
        reportedOpen = true;
        return;
    }
    modal.hide();
    if (allowed) { transport.resume(); reportOpen(); void reportController(); }
}

modal.root.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    const controls = [document.getElementById('analytics-details-toggle'), document.getElementById('analytics-privacy-policy'), decline, allow]
        .filter(control => !control.disabled);
    const current = controls.indexOf(document.activeElement);
    const step = event.shiftKey ? -1 : 1;
    controls[(current + step + controls.length) % controls.length].focus();
});
document.getElementById('analytics-settings-button').addEventListener('click', showConsent);
decline.addEventListener('click', () => saveConsent(false));
allow.addEventListener('click', () => saveConsent(true));
window.addEventListener('storage', (event) => {
    if ((event.key === consentKey || event.key === null) && readConsent()?.allowed !== true) {
        transport.cancel();
        controllerGeneration++;
        controller.id = undefined;
        lastControllerReport = undefined;
    }
});

if (configured && !readConsent()) showConsent();
reportOpen();
