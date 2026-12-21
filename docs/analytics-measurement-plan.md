# Adoption and retention measurement

## What the current data can tell us

Live PostHog audit, using the last 30 days at the time of this change:

| Measure | Observed |
| --- | ---: |
| Consenting installation/browser IDs with an app-open event | 48 |
| Web IDs | 36 |
| Electron IDs | 8 |
| Cordova IDs | 4 |
| IDs with a successful controller connection | 15 |
| IDs with an observed job start | 1 |
| Recorded download choices | 0; download instrumentation was absent |

The stock active-users card showed 36 because it counted pageviews, not all app opens. It has been renamed. One installation has observed job starts, and no job cohort is old enough for a full week-two or month-two measurement. There is not enough evidence to estimate customer abandonment.

These are consenting installations, **not identified people, machines sold, or customers**. Multiple devices, browsers, cleared storage, or fresh consent can create multiple IDs for one person. Missing consent, offline use, older builds and tracking gaps create undercounts. Older test events cannot reliably be removed retrospectively. New events mark development hosts and schema version 2 so reports can exclude development traffic.

## Questions and definitions

| Question | Measure | Interpretation |
| --- | --- | --- |
| How large is the active audience? | Distinct IDs with `app opened` or `app active day`, over 7/30 days, split by runtime/OS/edition/version | Active consenting installations; never label as customers |
| Are visitors choosing a download? | `download page viewed` then `download selected` on the same browser ID | Choices, not completed downloads or installations |
| Do installations become useful? | First observed app-open to a job start within 7 days | Only IDs with a full 7-day observation window enter the conversion denominator |
| Where does activation stall? | Opened, successful connection, first job, confirmed completion | Stage reach is not an ordered funnel conversion rate |
| Do people keep machining? | Job starts in days 7–13 and 30–59 after their first observed job | Wait 14/60 days before including an installation in the respective denominator |
| Who uses it heavily? | Job starts per consenting installation over 90 days; 0, 1–4, 5–9, 10–24, 25+ | Zero observed starts does not establish abandonment |
| Do jobs succeed? | Correlate starts and outcomes with `job_id` and `start_observed` | Stream acknowledgement is separate from confirmed controller completion; disconnection is lost observation |
| Which features deserve work? | Existing tool, probing, jogging, viewer, firmware and diagnostic events, split by active installations | Count distinct users of a feature as well as total actions; repeated actions are not broader adoption |

First observed use is not installation date or machine purchase date. Cohorts cannot establish how many new machine purchasers stop after two months without a consented purchase/activation link. There is no deterministic browser-to-native-install conversion link: identities are not passed through installers, and devices are not fingerprinted. Same-origin web app/download pages can share the existing consenting ID.

## Tracking added

- `/download/` pageviews and download choices, including platform, architecture, release version, web-app/Play/GitHub destination and direct/landing route.
- Shared consent-gated EU transport and same-origin ID/session handling. No tracking before consent or after withdrawal. Direct links still download immediately; first-time direct visitors without consent remain uncounted.
- `app first observed` and one `app active day` per UTC date with observed app activity. No background heartbeat.
- Correlated job events with random job IDs and observed duration; no filenames or program contents.
- `job stream finished` means commands were acknowledged. `job completed` with `completion_basis=controller_idle_after_stream` means the existing API runner observed subsequent Idle. Local streams and SD Idle transitions remain unconfirmed outcomes; no physical completion is guessed.
- Successful `configuration applied` with machine family/size, spindle category and probe category. No Wi-Fi credentials or machine addresses.

Changes to installed applications become available when those applications update. Historical omissions cannot be backfilled.

## Dashboard reports

[Adoption and retention dashboard](https://eu.posthog.com/project/344031/dashboard/1102897):

- [Active installations by platform](https://eu.posthog.com/project/344031/insights/BDJCFlL7)
- [Activation stage reach](https://eu.posthog.com/project/344031/insights/5FSyn7ZA)
- [First job within 7 days](https://eu.posthog.com/project/344031/insights/6rWBoFbZ)
- [Week-two and month-two job retention](https://eu.posthog.com/project/344031/insights/yBvj6zXW)
- [Jobs per installation](https://eu.posthog.com/project/344031/insights/KB6SPf2a)
- [Download choices](https://eu.posthog.com/project/344031/insights/l35RTglZ)

SQL reports have explicit date windows; the dashboard date override does not change those literals. Cohort reports use all available job/open history. Review both counts and percentages; one return among two eligible installations is not a stable population estimate. Do not compare pre-change completion events with confirmed schema-2 outcomes as though the definitions were identical.

## Heatmaps

Heatmaps answer where download visitors click and scroll, not whether machining use lasts. The download page offers a separate unchecked choice. Only that choice loads the PostHog web SDK; session recording is disabled, text/attributes are masked, and URL query strings/fragments are removed. The app shell, G-code editor and machine settings do not use this SDK.

The project heatmap capture URLs list `https://control.ooznest.co.uk/download/` and `https://ooznest.github.io/ooznest-control/download/`. A meaningful map needs consenting visits after deployment; an empty map before then is expected. No paid plan was enabled.

GitHub Pages and `control.ooznest.co.uk` have separate deployments. The live domain uses the Git-connected Cloudflare Worker `ooznest-control`. Cloudflare marked analytics commit `7572255` as skipped; that commit and the preceding analytics commits used `[skip ci]`. Do not use that flag for app changes that need to reach the live domain. A successful Pages deployment alone does not confirm the live domain was updated; verify its deployed analytics module too.

## Checks and remaining limits

43 focused tests cover consent denial/withdrawal/storage failure, identity/session handling, milestone/job correlation, masked heatmap opt-in, download routing, configuration settings and job behavior. Browser checks cover the download layout and privacy controls. A real consented local-browser test delivered `$pageview`, `download page viewed`, `download selected` and SDK `$pageleave` events to PostHog; all were visibly marked `environment=development`. Test consent was withdrawn afterwards. No real machine was moved for analytics testing.

Next analysis should wait for updated-build coverage and a useful job sample, then compare activation and retention by platform, controller edition and app version. Investigate missing outcome coverage before publishing a job-success percentage. This change does not synchronize the separate Duet repository.

## Controller adoption, added after the installation audit

Connection responses now capture `[BOARD:...]` and `[MAC:...]` before other response handlers consume them. After notice-version-9 consent, a normalized valid MAC is hashed locally with SHA-256 using the fixed `ooznest-controller:v1:` namespace. Only the resulting `mac:<digest>` goes to PostHog; the raw MAC remains in connection memory and is never persisted by analytics. The same reported MAC produces the same controller ID across platforms. This is pseudonymous, not anonymous, and renewed consent can associate the same controller with a fresh installation ID.

`controller observed` and subsequent app events carry `controller_board`, `controller_id` and `controller_identity_basis`. They retain the installation's existing `distinct_id`: CNC identities do not merge people profiles. Disconnect/reconnect clears connection identity, and async hash results from a previous connection or consent are discarded.

Without a valid MAC or Web Crypto hashing, the fallback is installation UUID plus board model, labelled `installation_board`. Multiple identical USB-only boards on one installation may merge; one board used on several devices may split. Missing board models are `unknown`. No physical identity is invented. Keep these estimates separate from MAC-derived CNC counts, including possible overlap when identity coverage improves during an observation window.

- [Active CNCs, identified and estimated](https://eu.posthog.com/project/344031/insights/Ck8xM7eb), on Adoption and Executive dashboards.
- [Controller board models in use](https://eu.posthog.com/project/344031/insights/tdGVEoYt), on Adoption, Executive and Engineering dashboards.

Both reports cover the last 30 days, exclude marked development events, and start collecting only with the new code and fresh consent. Board counts describe controller models, not necessarily the CNC machine manufacturer. There is no historical controller-ID backfill. Five additional tests exercise the actual response parser, consistent MAC normalization, USB-only fallback, consent, missing hashing, repeated info queries and disconnect/withdrawal during hashing. Physical devices and native packages have not been tested for this addition.

## Shared overview and early CNC actions

The former Executive dashboard is now [Ooznest Control Overview](https://eu.posthog.com/project/344031/dashboard/1106348). Its first tab groups active installation/CNC totals, Ooznest versus other boards, Ooznest USB/Wi-Fi/Ethernet use, early CNC actions, stream versus SD jobs, viewer preferences, other board models, firmware versions, and approximate country/city audience. Detail belongs on secondary tabs, rather than separate executive/engineering views.

`machine command outcome` uses the existing correlated `command-result` replies for homing (`$H` and single-axis variants), jogging (`$J=`), and work-coordinate setting (`G10 L20`). Only action category and reply outcome are sent; no command text, positions or feed rates. The overview calls these **Homing**, **Jogging**, **Setting stock zero**, and **Starting jobs**: practical-use indicators, not a mandatory sequence or a skill score. Protocol acknowledgement is evidence of the command, not independent proof of physical movement or stock accuracy. Job starts keep their existing event. No historic home/zero outcomes are invented.

Controller context now includes USB/network medium and cached firmware properties, so board-specific connection and firmware reports can correlate them after identification. Old events without board metadata remain Unknown rather than being classified as third-party boards. Overview SQL windows use 30 days and exclude marked development traffic. CNC IDs include explicitly approximate installation/board fallbacks where noted; they are not identified people.

Saved overview insights: board mix `FVHvD5Xx`, Ooznest connections `7lbcwXd3`, early actions `OF47A8Ws`, job source `XqO8NvZ0`, viewer choices `FVbTMSry`, other boards `c4PunSFn`, latest firmware per observed ID `MZ9FOisG`, identified CNC total `o8UdjI9r`, and city audience `rwR2PC7p`.
