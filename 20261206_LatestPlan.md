# EstimationStation latest plan

Status as of December 6, 2026. This consolidates the project plans, implementation records, and portfolio reviews in `EstimationStation` and `../Docs`. Status reflects the local checkout and documented history. The installed IONOS build and live backup coverage remain unverified.

All 26 implementation items are complete in local Git. EstimationStation compiled with zero warnings and errors after restoring from the public NuGet feed. The later regression pass adds automated coverage for that checklist and the mobile lobby, reduced textures, and shared Razor partials. Neither repository was pushed or deployed as part of this work.

## Current state

| Status | What the evidence shows |
| --- | --- |
| **December 5 build 221, committed as the implementation baseline** | Room settings are mirrored in **Settings → Other**, with count-up mode also available under **Timer & Clock**. Automatic count-up works with or without an active story. Manual mode shares start, pause, and reset. Avatar fights randomize sides and first strikes, resolve ties randomly, and award Chaos to the underdog. Baseline commit `d75223c` includes the pre-existing timer test. [What's New and settings markup](Views/Shared/_Layout.cshtml), [Battle client](wwwroot/js/battle.js) |
| **November build 220 and follow-ups, locally committed** | The room-icon fix, same-browser rejoin identity, and settings-lock enforcement for whiteboard clear and shared scene settings landed in `9760c2a`. The next commits added Permissions-Policy and a partial CSP, updated test dependencies, and disabled Kestrel's Server header. The November handoff records that its work had yet to be pushed or uploaded at the time. [November session log](../Docs/SessionChanges20261104.md), [Application setup](Program.cs) |
| **Ceremony Suite complete in the September implementation record** | Feature 11 lists P1–P8 and retro R1–R8 as delivered in build 218. It adds persistent round history, recap and CSV export, a reference deck, absentee pre-votes, phased retros with actions and Jira push, timed stand-ups, Connections, estimate predictions, and a team pet. Feature 10 shipped configurable daily puzzles with first setup locking the shared configuration for the UTC day. Feature 11 extends that model to the eighth game. [Feature 11 and shipped deviations](../Docs/Reviewed/EstimationStation/Feature11_Fable5.md#deviations-from-this-plan-as-shipped-2026-09-10-build-9102026-218), [Feature 10](../Docs/Reviewed/EstimationStation/Feature10_Fable5.md) |
| **Room Scene implemented, with verification gaps** | Features 6–9 cover persistent scene layout and room media, Three.js and materials, Room Designer, lazy loading, avatar movement and seating, reconnect behavior, and explicit layout editing. Feature 6's follow-up records InputManager, hover highlights, and A* routing as live-tested, and touch/gamepad controls as code-complete pending hardware checks. Feature 9 marks P1 and P2 done, records a live verification for P6, and explicitly leaves live testing outstanding for P3–P5 and P7–P10. [Feature 6 follow-up](Feature6_Fable5.md#deferred-items-session-2026-06-10-second-live-tested-session--everything-except-c2), [Feature 7](../Docs/Reviewed/EstimationStation/Feature7_Fable5.md), [Feature 8](../Docs/Reviewed/EstimationStation/Feature8_Fable5.md), [Feature 9](Feature9_Fable5.md) |
| **July corrective review implemented** | `c8ada4f` records implementation of A1–A4, B1–B9 and C1–C6, including chair and participant cleanup, vote parsing and validation, snapshots under lock, room eviction, sound keys, and 3D cache versioning. The separate observations in sections D and E are historical review context and should be checked against current code before opening work. [July code review](REVIEW-2026-07-08.md) |

Before the 26-item implementation, the build 221 checkout passed all 17 hub tests on December 6, including the manual-timer test. Build 219 separately documents the pre-vote link dialog fix that the Feature 11 implementation record also describes. [Hub tests](EstimationStation.Tests/HubSecurityTests.cs), [What's New](Views/Shared/_Layout.cshtml)

## December implementation checklist

This queue covers the 26 security and functionality implementation changes. The subsequent regression work is recorded below.

1. [x] Room media authorization (`de0d719`)
2. [x] Publish exclusions for runtime data (`a6dc7cc`)
3. [x] Trusted proxy configuration (`383ebe8`). Configure `ForwardedHeaders:KnownProxies` or `KnownNetworks` on hosts with non-loopback proxies.
4. [x] HTTP request-body limits (`9672e38`)
5. [x] Reserved room-name validation (`f98a534`)
6. [x] Replace inline event handlers (`36b3838`)
7. [x] Safe DOM rendering (`0b4b6a3`)
8. [x] Stricter Content Security Policy (`cdec8b2`). Inline event attributes are blocked. The nonce-based script policy defaults to report-only and can be enforced with `Security:EnforceScriptPolicy`.
9. [x] Game and timer-theme renames (`5bf60f4`)
10. [x] Mobile room and voting controls (`f00bccb`)
11. [x] Planning-only mode (`6269a07`)
12. [x] Faster lobby startup (`da22486`)
13. [x] Room setup export and import (`a624781`)
14. [x] Shared image crop controls (`e554298`). Seasonal backgrounds use the same dialog in item 15.
15. [x] Seasonal backgrounds and theme builder (`c25f293`)
16. [x] Collaborative room icon editor (`8489ce6`)
17. [x] Humanoid room avatars (`fcabfb7`). The original glTF model uses the existing joint animation and falls back to the robot if it cannot load.
18. [x] Additional chair models (`e0dba63`)
19. [x] Room-scene rendering improvements (`022e912`). Standard retains the existing rendering settings. High adds finer shadows and window lighting; Reduced lowers resolution and disables shadows.
20. [x] Room presets (`5993c6d`)
21. [x] Slack and Teams results posting (`9ea9e63`)
22. [x] Printable room QR cards (`218f2d1`)
23. [x] Browser push (`13d1d87`). Set `WebPush:Subject`, `PublicKey` and `PrivateKey` to enable opt-in alerts.
24. [x] ReflectionStation integration (`fc2fcdb`)
25. [x] AlwaysPuzzled (`b5a2eaa` in EstimationStation, `6e3d3aa` in AlwaysPuzzled). The solo companion consumes the eight-game daily feed and saves progress in the browser. Its original offline puzzles remain available. [Daily feed](Controllers/DailyPuzzlesController.cs), [Companion game pack](../AlwaysPuzzled/wwwroot/daily-pack.js)
26. [x] GitHub Issues import (`fdd5d85`)

## December 6 regression coverage

The local .NET and headless Edge run passed all 66 cases with no failures or skips. The Windows folder publish check also passed.

| Checks | Automated coverage |
|---|---|
| Security and release | Room media authorization, Windows reserved names, trusted proxies, request limits and independent API and SignalR quotas, nonce enforcement, escaped story titles, protected layout edits, and Windows publish contents. [HTTP tests](EstimationStation.Tests/HttpRegressionTests.cs), [Publish check](EstimationStation.Tests/Verify-Publish.ps1) |
| Browser and Room Scene | Phone-sized Create and Join forms, PIN invites and recent rooms, mobile Stories and voting, enforced CSP with the Razor partials, deferred audio, renamed games and timer themes, avatar and seasonal cropping, 2D and 3D layout edit mode, model and texture loading, and browser-saved room presets. [Browser tests](EstimationStation.Tests/BrowserRegressionTests.cs) |
| Shared room workflows | Timers, reconnect and late join, seats, planning-only rooms, room setup import and export, collaborative icons, battle outcomes, CSV export, absentee voting, retros, standups, and file and media cleanup with restart recovery. [Room tests](EstimationStation.Tests/RoomWorkflowTests.cs), [Persistence tests](EstimationStation.Tests/PersistenceRegressionTests.cs) |
| Integrations | Printable QR cards, GitHub issue import, Slack and Teams request payloads, encrypted Web Push delivery requests, ReflectionStation links, and the eight-game AlwaysPuzzled feed, progress storage, and UTC rollover. Outbound service requests use local test responses. [Integration tests](EstimationStation.Tests/IntegrationRegressionTests.cs), [Browser tests](EstimationStation.Tests/BrowserRegressionTests.cs) |

Restore from the public feed with `dotnet restore EstimationStation.Tests/EstimationStation.Tests.csproj --source https://api.nuget.org/v3/index.json`. Run the suite with `dotnet test EstimationStation.Tests/EstimationStation.Tests.csproj --no-restore`. The browser tests use installed Edge on Windows, or Playwright Chromium when Edge is unavailable. Set `ESTIMATION_TEST_BROWSER_CHANNEL` to select a different installed Playwright channel. The AlwaysPuzzled browser test reads the sibling checkout. Run the Windows publish check with `./EstimationStation.Tests/Verify-Publish.ps1`.

## Later code-only follow-ups

- Jira story imports run one at a time per room with a five-second cooldown. Issues already linked from the same Jira site are skipped.
- The Room Scene re-encodes new PNG, JPEG, GIF and WebP uploads, rejects invalid or oversized decoded images, and measures storage against the resulting file. Existing uploads and the video path remain available.
- To enable creation from an estimation room, deploy the matching ReflectionStation update and configure the same secret of at least 32 characters on both apps as `ReflectionIntegration__SharedKey`. EstimationStation uses its configured `CompanionSites__ReflectionStation` HTTPS address. Keep the shared key in deployment settings. A room shares the public board code, and the host opens a private, one-time facilitator link.
- Contact shading is optional under **High** quality in the 3D Room Scene. Astronaut and Fox are available in the Room Designer character selector and use the existing joint animations.

Local verification passed 72 EstimationStation tests, 93 ReflectionStation tests, and both Windows x86 folder publishes.

## Review findings and follow-ups

### 1. Verify the live backup and the publish package

- **ESTIMA-3 / 4 / 30.** Confirm that the scheduled server backup covers both `rooms` and `_assets`, record the last successful run, and restore a room JSON file and its media together in a scratch environment. The portfolio tracker marks AlwaysBackedUp as built inside AlwaysWorking, with nightly scheduling and restore. It gives no EstimationStation-specific run or restore evidence. Keep the existing IONOS data paths until a migration is approved. [Site review](../Docs/Reviewed/Docs/site-estimationstation.html#first), [Backup tracker](../Docs/progress/progress.json#L478)
- The local Windows folder publish check verifies that `rooms`, `_assets`, `Backups`, and `App_Data` are excluded. Confirm which build IONOS serves and preserve the live data folders during any upload. [Publish check](EstimationStation.Tests/Verify-Publish.ps1), [Folder publish profile](Properties/PublishProfiles/FolderProfile.pubxml), [November handoff](../Docs/SessionChanges20261104.md)
- **Group K is covered by automated tests.** The suite exercises the 30-day cutoff, room and media deletion, active and unsaved rooms, and restart recovery of scenes, stories, and retro history with disposable files. [Original K plan](plans/FEATURE-PLAN-6.0-K.md), [Persistence tests](EstimationStation.Tests/PersistenceRegressionTests.cs)

### 2. Deferred browser and multiplayer acceptance

- The automated checks exercise sidebar and Settings → Other timer mirroring, automatic rounds, manual start/pause/reset, late join, reconnect, layout locks, battle fairness, idle movement traffic, and orbit restoration after leaving Walk. The manual Feature 9 pass still covers blocked movement, camera behavior at walls and corners, the full toolbar interaction sequence, and touch and gamepad controls on actual devices. [Browser tests](EstimationStation.Tests/BrowserRegressionTests.cs), [Feature 9 acceptance criteria](Feature9_Fable5.md)
- The automated ceremony checks cover CSV export, late join after reveal, absentee votes, retro visibility, shared stand-up timing, and the companion's UTC day transition. Live IONOS behavior, the production backup restore, and third-party delivery remain unverified. [Ceremony Suite](../Docs/Reviewed/EstimationStation/Feature11_Fable5.md)

### 3. Security and release follow-ups

- **ESTIMA-8 / 9 / 10 / 13 / 15 / 32.** Current source has room creation budgets, media authorization and quotas, HTTP and SignalR limits, reserved-name checks, and configurable proxy trust. Full script enforcement remains a deployment switch after browser acceptance. Broader hub throttling and upload image re-encoding are optional follow-ups. [Site review](../Docs/Reviewed/Docs/site-estimationstation.html#sec), [Media controller](Controllers/MediaController.cs), [Application setup](Program.cs)
- **ESTIMA-6 / 14 / 26–29.** Source and attribution inventory, and privacy-page work, remain outside the 26-item batch. The public game and timer names flagged in October were updated. Group AL supplies local country flags. [Licence and privacy findings](../Docs/Reviewed/Docs/site-estimationstation.html#legal), [Current credits](wwwroot/OPEN-SOURCE-CREDITS.txt), [Privacy page](Views/Home/Privacy.cshtml), [Local flag plan](../Docs/Reviewed/EstimationStation/plans/FEATURE-PLAN-6.0-AL.md)
- **ESTIMA-7 / 16 / 31 / 34 / 35.** The October count of 62 modified files is historical. The repo now has the hub test suite, and shared SiteStats persists keys under `App_Data/keys` in source. Verify the rebuilt deployment picks up that library. Fill the README with the sibling `Shared` dependency, local test and publish instructions, and room-data locations. Review what is safe to archive from `dict` once its inputs are recorded. [November session log](../Docs/SessionChanges20261104.md), [October findings](../Docs/Reviewed/Docs/site-estimationstation.html#eng), [README](README.md), [Project reference](EstimationStation.csproj)

### 4. Decide the scope of the mobile and interface work

- **J and ESTIMA-17–24 / 40.** The mobile implementation adds swipe dismissal, larger vote targets, PIN keyboards, and Lite mode. The October review also proposes a smaller phone lobby, simpler Create/Join navigation, theme-variable fixes, and accessibility improvements. The broader restyle remains an owner decision. [Mobile plan](plans/FEATURE-PLAN-6.0-J.md), [Site review](../Docs/Reviewed/Docs/site-estimationstation.html#look), [November questions](../Docs/SessionChanges20261104.md)
- The lobby now uses a cached control script and starts saved audio on interaction. Remaining layout extraction and a branding or hostname change are separate proposals. The portfolio review identifies `estimation.mjdalways.com` as the historical live hostname and calls for a redirect if the name changes. [Site review](../Docs/Reviewed/Docs/site-estimationstation.html#look), [Hub review](../Docs/Reviewed/Docs/site-mjdalwayswebsite.html), [Portfolio review](../Docs/Reviewed/Docs/global.html)

## Deferred features and ideas

| Item | Scope and status |
| --- | --- |
| **Room Scene follow-ups** | Further effects such as selective bloom and more character styles remain future ideas. The December work includes reduced textures, optional contact shading, and four characters. [Feature 6 follow-up and appendices](Feature6_Fable5.md) |
| **Integration follow-ups** | A room host can create and share a ReflectionStation board when both deployments are configured. Consolidating the apps remains a separate idea. The v6 plan shelves Azure DevOps and Linear. [Feature ideas](../Docs/Reviewed/Docs/site-estimationstation.html#feat), [Shared opportunities](../Docs/Reviewed/Docs/site-shared.html), [v6 decisions](FEATURE-PLAN-6.0.md) |

## Source reconciliation and patch conventions

- Use the v6 tracker and later scene records for AE/AE11, AI, AJ, AK, AL, AM, AN and AQ. The older subplans and the portfolio scan contain stale headers, unchecked acceptance boxes or superseded proposals. The 2026-11-03 document move put reviewed specs under `Docs/Reviewed/EstimationStation` and kept open drafts in the app repo. Feature 11 has a complete delivery record, including all eight retro steps. The original plan, Gemini brainstorm and v5 implementation notes explain the origin of the fun and Jira features. [v6 tracker](FEATURE-PLAN-6.0.md), [Document review and move log](../Docs/OverallPlan-Step9-Plan.md#L611), [Portfolio tracker and ESTIMA IDs](../Docs/OverallPlan20261102.md#L834), [Original feature plan](OLD_IGNORE/FEATURE-PLAN.md), [Gemini notes](../Docs/Reviewed/EstimationStation/docs/GeminiModel.md)
- Two older v5 status questions are resolved in current source. N3 reveal ordering is a room-level setting, and V2 story titles have tooltips in the narrow sidebar. [Reveal ordering](Hubs/PokerHub.cs), [Story rendering](wwwroot/js/room.js)
- Keep user-facing patches small and add a dated **What's New** entry with the next build number. Rebuild or restart `dotnet run` after JavaScript changes so static asset fingerprints update. For shared-room work, verify that a late joiner receives the same state as clients who saw the live updates. Use independent browser sessions and foreground each client for movement checks. [Project instructions](.github/copilot-instructions.md), [Feature 9 test recipe](Feature9_Fable5.md), [Feature 11 conventions](../Docs/Reviewed/EstimationStation/Feature11_Fable5.md)
