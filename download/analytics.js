import { consentKey, noticeVersion, projectToken, readConsent, createAnalyticsTransport } from '../js/features/analytics-transport.js';

const transport = createAnalyticsTransport('downloads');
const heatmapKey = 'ooznest.download-heatmaps';
let opened = false;
let posthogClient;
let heatmapOwner;
window.downloadAnalytics = transport.capture;

const panel = document.createElement('section');
panel.className = 'analytics-choice';
panel.setAttribute('aria-label', 'Optional analytics');
panel.innerHTML = `<p><strong>Help improve Ooznest Control?</strong> Optional usage statistics help us improve the app and downloads.</p><p id="download-analytics-status" role="status"></p>
<details><summary>Analytics details</summary><p>We use PostHog in the EU to count visits, download choices and app use with a random installation ID. In the app, board models and a derived controller ID help recognise the same CNC across devices; the raw MAC stays on your device. PostHog receives your IP address. Download clicks do not tell us whether an installation completed. <a href="${new URL('privacy.html', import.meta.url).href}">Privacy policy</a></p></details>
<label><input type="checkbox" id="download-heatmaps"> Also allow click and scroll maps on download pages</label>
<p><button type="button" id="download-analytics-decline">Decline</button> <button type="button" id="download-analytics-allow">Allow analytics</button></p>`;
const settings = document.createElement('button');
settings.type = 'button';
settings.className = 'analytics-settings';
settings.textContent = 'Privacy settings';
document.body.append(panel, settings);
const maps = panel.querySelector('#download-heatmaps');
function heatmapsAllowed() {
    try { return localStorage.getItem(heatmapKey) === readConsent()?.installationId; } catch { return false; }
}
function reportVisit() {
    if (opened || !transport.capture('download page viewed', { route: document.body.dataset.platform ? 'direct' : 'landing' })) return;
    opened = true;
    transport.capture('$pageview', { $current_url: location.origin + location.pathname, $pathname: location.pathname });
}
function startHeatmaps() {
    if (!heatmapsAllowed() || readConsent()?.allowed !== true) return;
    if (posthogClient) {
        // A fresh consent ID must not reuse the SDK's previous identity.
        if (heatmapOwner !== readConsent().installationId) { location.reload(); return; }
        posthogClient.opt_in_capturing();
        return;
    }
    const script = document.createElement('script');
    script.src = 'https://eu-assets.i.posthog.com/static/array.js';
    script.onload = () => {
        if (!heatmapsAllowed() || readConsent()?.allowed !== true || !window.posthog) return;
        posthogClient = window.posthog;
        heatmapOwner = readConsent().installationId;
        posthogClient.init(projectToken, {
            api_host: 'https://eu.i.posthog.com', persistence: 'memory',
            bootstrap: { distinctID: readConsent().installationId },
            person_profiles: 'never', disable_session_recording: true,
            capture_pageview: false, capture_pageleave: true, enable_heatmaps: true,
            autocapture: { dom_event_allowlist: ['click'], css_selector_allowlist: ['.download-button', 'summary', '#retry'] },
            mask_all_text: true, mask_all_element_attributes: true,
            before_send: event => {
                if (!heatmapsAllowed() || readConsent()?.allowed !== true || heatmapOwner !== readConsent().installationId) return null;
                for (const key of ['$current_url', '$referrer']) {
                    if (!event.properties?.[key]) continue;
                    try { const url = new URL(event.properties[key]); event.properties[key] = url.origin + url.pathname; }
                    catch { delete event.properties[key]; }
                }
                Object.assign(event.properties, transport.context, { analytics_surface: 'downloads', app_edition: 'grblhal', analytics_schema_version: 2 });
                return event;
            }
        });
    };
    document.head.append(script);
}
function updateChoice(allowed) {
    try {
        const previous = readConsent();
        const installationId = allowed ? previous?.allowed ? previous.installationId : crypto.randomUUID() : undefined;
        localStorage.setItem(consentKey, JSON.stringify({ allowed, installationId, version: noticeVersion, recordedAt: new Date().toISOString() }));
        if (allowed && maps.checked) localStorage.setItem(heatmapKey, installationId);
        else localStorage.removeItem(heatmapKey);
    } catch { transport.cancel(); return; }
    if (!allowed) { transport.cancel(); opened = false; }
    else transport.resume();
    if (!allowed || !maps.checked) posthogClient?.opt_out_capturing();
    panel.hidden = true;
    reportVisit();
    startHeatmaps();
}
panel.querySelector('#download-analytics-decline').addEventListener('click', () => updateChoice(false));
panel.querySelector('#download-analytics-allow').addEventListener('click', () => updateChoice(true));
settings.addEventListener('click', () => {
    panel.hidden = false;
    maps.checked = heatmapsAllowed();
    panel.querySelector('#download-analytics-status').textContent = `Analytics is ${readConsent()?.allowed ? 'on' : 'off'}.`;
    panel.querySelector('#download-analytics-decline').focus();
});
window.addEventListener('storage', () => {
    if (readConsent()?.allowed !== true) transport.cancel();
    if (!heatmapsAllowed() || readConsent()?.allowed !== true) posthogClient?.opt_out_capturing();
});
panel.hidden = readConsent() !== null;
maps.checked = heatmapsAllowed();
reportVisit();
startHeatmaps();

document.addEventListener('click', event => {
    const link = event.target.closest('[data-analytics-download]');
    if (!link) return;
    transport.capture('download selected', {
        platform: link.dataset.analyticsDownload, architecture: link.dataset.architecture || 'unknown',
        release_version: link.dataset.releaseVersion || 'unknown', route: 'landing',
        destination: link.dataset.destination || 'github'
    });
});
