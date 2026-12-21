// Shared consent and transport for the app and its download pages.
export const consentKey = 'ooznest.analytics-consent';
export const noticeVersion = 9;
export const projectToken = 'phc_CrMGPrEUx5fGfBEGsYUGUAMhqeK53peawNxrwYSTByHd';

export function readConsent() {
    try {
        const choice = JSON.parse(localStorage.getItem(consentKey));
        if (choice?.version === noticeVersion && typeof choice.allowed === 'boolean' &&
            (!choice.allowed || typeof choice.installationId === 'string')) return choice;
    } catch { /* Analytics stays off when consent cannot be read. */ }
    return null;
}

export function createAnalyticsTransport(surface) {
    const pending = new Set();
    let session;
    let blocked = false;
    const runtime = window.electron?.isElectron ? 'electron' : window.cordova ? 'cordova' : 'web';
    const agent = navigator.userAgent;
    const os = /Android/i.test(agent) ? 'Android' : /iPhone|iPad|iPod/i.test(agent) ||
        (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1) ? 'iOS'
        : /Windows/i.test(agent) ? 'Windows' : /Macintosh/i.test(agent) ? 'macOS'
        : /Linux/i.test(agent) ? 'Linux' : 'Other';
    const environment = runtime !== 'web' || ['control.ooznest.co.uk', 'ooznest.github.io'].includes(location.hostname)
        ? 'production' : 'development';
    function capture(event, properties = {}) {
        const choice = readConsent();
        if (blocked || choice?.allowed !== true) return false;
        const now = Date.now();
        try {
            const stored = JSON.parse(sessionStorage.getItem('ooznest.analytics-session'));
            if (stored) session = stored;
        } catch { /* A memory-only session is sufficient when storage is blocked. */ }
        if (!session || session.owner !== choice.installationId || now - session.lastSeen >= 30 * 60 * 1000) {
            session = { id: crypto.randomUUID(), owner: choice.installationId };
        }
        session.lastSeen = now;
        try { sessionStorage.setItem('ooznest.analytics-session', JSON.stringify(session)); } catch {}
        const request = new AbortController();
        pending.add(request);
        const geo = event === 'app opened' || event === '$pageview';
        void fetch('https://eu.i.posthog.com/i/v0/e', {
            method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer',
            signal: request.signal, keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: projectToken, event, properties: {
                ...properties, app_edition: 'grblhal',
                app_version: document.title.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/)?.[1],
                analytics_schema_version: 2, analytics_surface: surface, environment, runtime, os,
                distinct_id: choice.installationId, $session_id: session.id, $os: os,
                $process_person_profile: geo, $geoip_disable: !geo
            } })
        }).catch(() => {}).finally(() => pending.delete(request));
        return true;
    }
    function cancel() {
        blocked = true;
        for (const request of pending) request.abort();
        session = undefined;
        try { sessionStorage.removeItem('ooznest.analytics-session'); } catch {}
    }
    return { capture, cancel, context: { environment, runtime, os }, resume() { blocked = false; } };
}
