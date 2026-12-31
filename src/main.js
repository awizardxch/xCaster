// XCaster main process
// Standalone Chromium shell for x.com with WebRTC audio processing disabled.
// Gives streamers full control over launch flags and getUserMedia constraints,
// plus a full DSP/mixer overlay for professional X Spaces audio.

const { app, BrowserWindow, BrowserView, session, Menu, shell, ipcMain, dialog, protocol, net, powerSaveBlocker, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');

// True only for x.com / twitter.com (and their subdomains). Used to scope both
// the response-header stripping and the sensitive permission grants (mic,
// geolocation) to X — so no other tab (YouTube, a bookmark, a malicious link
// opened in the built-in browser) can silently capture the microphone or
// location just because the app is, by design, permissive for X Spaces.
function isXUrl(url) {
    return /^https?:\/\/([a-z0-9-]+\.)?(x\.com|twitter\.com)(\/|$)/i.test(url || '');
}

// Register custom protocol so the in-page overlay can load packaged assets
// (e.g. background.mp4) from an https origin without tripping CSP/CORS.
protocol.registerSchemesAsPrivileged([
    {
        scheme: 'xfw',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
            bypassCSP: true,
            corsEnabled: true,
        },
    },
]);

// --- Chromium command-line switches -----------------------------------------
// These run before app.whenReady() and disable Chromium's built-in input-side
// audio processing so X cannot auto-level us.
//
// Notes:
//  - We force the audio service to NOT apply WebRTC APM (AGC/NS/AEC).
//  - We disable hybrid AGC variants and the analog gain controller that
//    silently rides the OS mic slider.
//  - We still patch getUserMedia in the preload as a belt-and-suspenders
//    measure, because X passes its own constraints.
app.commandLine.appendSwitch(
    'disable-features',
    [
        // WebRTC input-side audio processing (we do our own).
        'WebRtcAllowInputVolumeAdjustment',
        'WebRtcAnalogAgcClippingControl',
        'WebRtcHybridAgc',
        'ChromeWideEchoCancellation',
        'WebRtcApmInAudioService',
        // Background throttling / freezing that causes choppy audio.
        'IntensiveWakeUpThrottling',
        'CalculateNativeWinOcclusion',
        'TabFreezing',
        'FreezingOnEnergySaverDesktop',
    ].join(',')
);
// Opt-in remote debugging, for attaching a debugger to a running XCaster.
// OFF unless XCASTER_DEBUG_PORT is set, because an open DevTools port lets any
// local process drive the browser and read everything in it - that is not
// something to ship listening by default. Launch with:
//   $env:XCASTER_DEBUG_PORT=9222; .\XCaster.exe
const _debugPort = parseInt(process.env.XCASTER_DEBUG_PORT || '', 10);
if (Number.isInteger(_debugPort) && _debugPort > 0 && _debugPort < 65536) {
    app.commandLine.appendSwitch('remote-debugging-port', String(_debugPort));
    // Bind to loopback only.
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
    console.log('[XCaster] remote debugging enabled on 127.0.0.1:' + _debugPort);
}

app.commandLine.appendSwitch('try-supported-channel-layouts');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Keep the renderer process at full priority when the window is minimized,
// occluded, or the user switches to another app. Without these, Chromium
// throttles the renderer CPU allocation, which causes the Web Audio processing
// thread to miss its callback deadlines and produce choppy audio.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// Prevent media (AudioContext, MediaStream capture) from being suspended when
// the page is hidden. This is the main cause of audio cuts when alt-tabbing.
app.commandLine.appendSwitch('disable-background-media-suspend');
// Disable the priority manager which lowers process priority on idle/hidden.
app.commandLine.appendSwitch('disable-renderer-priority-management');

// Single-instance lock so a second launch focuses the existing window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });
}

let mainWindow = null;
const xViews = new Map();  // tabId → BrowserView (for x.com tabs)
let TOOLBAR_HEIGHT = 82;   // updated dynamically via xfw:set-toolbar-height
const runtimeIntervals = new Set();
const powerSaveBlockerIds = new Set();

function registerInterval(callback, delay) {
    const timer = setInterval(callback, delay);
    runtimeIntervals.add(timer);
    return timer;
}

function startPowerSaveBlocker(type) {
    try {
        const id = powerSaveBlocker.start(type);
        if (id) powerSaveBlockerIds.add(id);
    } catch {}
}

function cleanupRuntimeGuards() {
    for (const timer of runtimeIntervals) clearInterval(timer);
    runtimeIntervals.clear();

    for (const id of powerSaveBlockerIds) {
        try {
            if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
        } catch {}
    }
    powerSaveBlockerIds.clear();

    // Never leave renderer/audio-service priorities raised after we exit.
    restoreAllProcessPriorities();
}

function raiseMainProcessPriorityWindows() {
    if (process.platform !== 'win32') return;
    try {
        const highPriority = os.constants?.priority?.PRIORITY_HIGH ?? -14;
        os.setPriority(process.pid, highPriority);
    } catch {}
}

// ---------- OS process priority for live Spaces --------------------------
// raiseMainProcessPriorityWindows() above raises only process.pid - the MAIN
// process. But the X tab's WebRTC decode and the Web Audio graph run in a
// RENDERER process, and Chromium mixes and outputs audio in a separate Audio
// Service utility process. Both are distinct OS PIDs and neither was ever
// raised, so when Windows deprioritizes XCaster as a background app - most
// sharply when another app is loading the CPU - those are precisely the
// processes that lose their scheduling slice. That is why Space audio could
// still stutter or drop with the whole window in the background, behaviour that
// goes back to v0.5 and is untouched by the tab-switch throttle fix in v1.4.3,
// which only governs Chromium's own per-view throttling.
//
// They are raised for as long as XCaster runs and restored when it exits; see
// applyAudioPathPriority for why "only while a Space is live" was not enough.
const _raisedPids = new Map(); // pid -> priority observed before we raised it

function _trySetPriority(pid, priority) {
    try { os.setPriority(pid, priority); return true; } catch { return false; }
}

function raiseProcessPriority(pid) {
    if (!pid || _raisedPids.has(pid)) return;
    let previous = null;
    try { previous = os.getPriority(pid); } catch { /* not readable */ }
    // ABOVE_NORMAL rather than HIGH: enough to win a scheduling slice against
    // background work without letting a renderer starve the rest of the system.
    const aboveNormal = os.constants?.priority?.PRIORITY_ABOVE_NORMAL ?? -7;
    if (_trySetPriority(pid, aboveNormal)) _raisedPids.set(pid, previous);
}

function restoreProcessPriority(pid) {
    if (!_raisedPids.has(pid)) return;
    const previous = _raisedPids.get(pid);
    const normal = os.constants?.priority?.PRIORITY_NORMAL ?? 0;
    _trySetPriority(pid, previous == null ? normal : previous);
    _raisedPids.delete(pid);
}

function restoreAllProcessPriorities() {
    for (const pid of [..._raisedPids.keys()]) restoreProcessPriority(pid);
}

// Chromium mixes and outputs audio in its Audio Service utility process, and
// every WebRTC packet of a Space goes through its Network Service. Both sit in
// the audio path as much as the renderer does.
function audioPathServicePids() {
    const pids = [];
    try {
        for (const m of app.getAppMetrics()) {
            const name = String(m.name || m.serviceName || '').toLowerCase();
            if (name.includes('audio') || name.includes('network')) pids.push(m.pid);
        }
    } catch { /* ignore */ }
    return pids;
}

// Keep the audio path raised for as long as XCaster runs: every X tab's
// renderer plus the audio and network services.
//
// This used to apply only while a tab reported a live Space, judged by an
// RTCPeerConnection being connected. Measured on a running v1.5.2 with audio
// flowing (seven time-critical audio threads in the renderer), the renderer and
// both services were still at Normal: listening to a Space plays over HLS with
// no peer connection at all, and a mixer fed by Mixmage has none either. So the
// raise never happened in exactly the sessions that needed it, and opening
// another program took the foreground boost away from an unraised process.
function applyAudioPathPriority(rendererPids) {
    const wanted = new Set(rendererPids.filter(Boolean));
    for (const pid of audioPathServicePids()) wanted.add(pid);
    for (const pid of wanted) raiseProcessPriority(pid);
    for (const pid of [..._raisedPids.keys()]) if (!wanted.has(pid)) restoreProcessPriority(pid);
}

// ---------- Windows power throttling opt-out ------------------------------
// Process priority is only half of "stay a top resource". Left alone, Windows
// decides per process whether to power-throttle it once its window is covered
// or in the background: EcoQoS (threads steered to efficiency cores at a lower
// clock) and ignored timer-resolution requests (timers fall back to 15.6 ms
// ticks). Either one makes an audio callback miss its deadline, which is heard
// as skipping the moment another program takes the foreground.
//
// The documented opt-out is SetProcessInformation(ProcessPowerThrottling) with
// both controls taken and both states off. Node and Electron expose no call for
// it, so one hidden PowerShell runs it for the pids that have not had it yet.
// It only removes a throttle; it does not raise anything above its priority.
const _qosDonePids = new Set();
let _qosBusy = false;
const _QOS_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace XCaster -Name Qos -MemberDefinition '",
    '[StructLayout(LayoutKind.Sequential)] public struct PPT { public uint Version; public uint ControlMask; public uint StateMask; }',
    '[DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
    '[DllImport("kernel32.dll")] public static extern bool SetProcessInformation(IntPtr h, int cls, ref PPT info, int size);',
    "'",
    "foreach ($id in ($env:XCASTER_QOS_PIDS -split ',')) {",
    '    $h = [XCaster.Qos]::OpenProcess(0x0200, $false, [int]$id)',
    '    if ($h -eq [IntPtr]::Zero) { continue }',
    '    $p = New-Object XCaster.Qos+PPT; $p.Version = 1; $p.ControlMask = 5; $p.StateMask = 0',
    '    if ([XCaster.Qos]::SetProcessInformation($h, 4, [ref]$p, 12)) { Write-Output $id }',
    '    [void][XCaster.Qos]::CloseHandle($h)',
    '}',
].join('\n');
const _QOS_COMMAND = Buffer.from(_QOS_SCRIPT, 'utf16le').toString('base64');

function optOutOfPowerThrottling() {
    if (process.platform !== 'win32' || _qosBusy) return;
    const live = new Set([process.pid]);
    try { for (const m of app.getAppMetrics()) if (m.pid) live.add(m.pid); } catch { /* ignore */ }
    for (const pid of [..._qosDonePids]) if (!live.has(pid)) _qosDonePids.delete(pid); // pids get reused
    const todo = [...live].filter(pid => !_qosDonePids.has(pid));
    if (!todo.length) return;
    _qosBusy = true;
    // The pids travel in an environment variable, never in the command text.
    execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', _QOS_COMMAND],
        { timeout: 20000, windowsHide: true, env: { ...process.env, XCASTER_QOS_PIDS: todo.join(',') } },
        (err, stdout) => {
            _qosBusy = false;
            const done = String(stdout || '').split(/\s+/).map(Number).filter(Boolean);
            for (const pid of done) _qosDonePids.add(pid);
            if (err) console.warn('[XCaster] power-throttling opt-out failed', err.message);
            else if (done.length) console.log('[XCaster] power throttling off for pids', done.join(','));
            // A pid that could not be opened is retried on the next pass; it is
            // usually a process that exited between the listing and the call.
        });
}

// Applying these is NOT free. Electron's setBackgroundThrottling() can force a
// hidden/shown transition on the WebContents to make the new value take effect,
// which flips document.visibilityState in the page — and a renderer that sees
// visibility flap every 2 seconds will tear down and rebuild anything tied to
// it. The reconcile below runs on a 2s timer and used to re-apply the same
// values every single pass, so remember what each view was last set to and only
// call through when it actually changes.
const _throttleState = new WeakMap(); // webContents -> 'full' | 'timers' | 'throttled'

function _applyThrottleMode(contents, mode) {
    if (!contents || contents.isDestroyed()) return;
    if (_throttleState.get(contents) === mode) return;
    _throttleState.set(contents, mode);
    // The argument means "enable throttling", so only the 'throttled' mode is true.
    try { contents.setBackgroundThrottling(mode === 'throttled'); } catch {}
    // 60fps only matters for a view that is actually on screen.
    if (mode === 'full') { try { contents.setFrameRate(60); } catch {} }
}

function enforceNoThrottleOnWebContents(contents) {
    _applyThrottleMode(contents, 'full');
}

// Let a hidden/background view be throttled normally again. Only the
// currently VISIBLE x.com BrowserView should ever be forced to full power —
// forcing every hidden X tab to run unthrottled at 60fps forever is what was
// causing the app to slow down / freeze after a while (each background X tab
// kept burning full CPU+GPU indefinitely, competing with the active one).
function allowThrottleOnWebContents(contents) {
    _applyThrottleMode(contents, 'throttled');
}

// Third state the policy above lacked. A hidden X tab that is in a live Space
// must keep unthrottled TIMERS or Chromium stalls its WebRTC pipeline and the
// Space audio cuts out until you rejoin - but it is not visible, so we
// deliberately do not force 60fps the way enforceNoThrottleOnWebContents does.
// Unthrottled timers, no rendering work.
function keepTimersAliveOnWebContents(contents) {
    _applyThrottleMode(contents, 'timers');
}

// The overlay maintains window.__xfwAudioActive in every tab (see
// _updateAudioActiveFlag in overlay.js). Never throttle a view that says yes.
async function viewHasLiveAudio(view) {
    try {
        if (!view?.webContents || view.webContents.isDestroyed()) return false;
        // NOTE the absent second argument. executeJavaScript(code, userGesture)
        // treats a truthy second parameter as a synthetic USER GESTURE in the
        // page. Passing true here fired a fake user interaction into x.com on
        // every poll — twice a minute per view, and since the poll covers the
        // visible tab too, straight into a live Space, which X reacted to by
        // toggling the Space player between minimised and expanded. Reading a
        // boolean never needs user activation.
        return !!(await view.webContents.executeJavaScript('window.__xfwAudioActive === true'));
    } catch { return false; }
}

async function enforceNoThrottleOnAllViews() {
    if (mainWindow?.webContents) enforceNoThrottleOnWebContents(mainWindow.webContents);
    const visible = mainWindow ? new Set(mainWindow.getBrowserViews()) : new Set();
    const rendererPids = [];
    for (const [, view] of xViews) {
        if (!view?.webContents || view.webContents.isDestroyed()) continue;
        // Every X tab's renderer stays raised (see applyAudioPathPriority). The
        // live-audio answer now only decides Chromium's own throttling below.
        try { rendererPids.push(view.webContents.getOSProcessId()); } catch { /* ignore */ }
        const live = await viewHasLiveAudio(view);
        if (visible.has(view)) {
            enforceNoThrottleOnWebContents(view.webContents);
        } else if (live) {
            // Hidden but carrying a live Space — throttling would cut its audio.
            keepTimersAliveOnWebContents(view.webContents);
        } else {
            // Hidden and idle — deprioritize it like any background page.
            allowThrottleOnWebContents(view.webContents);
        }
    }
    applyAudioPathPriority(rendererPids);
    optOutOfPowerThrottling();
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 820,
        minWidth: 900,
        minHeight: 600,
        backgroundColor: '#000000',
        title: 'XCaster',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'shell-preload.js'),
            contextIsolation: true,
            // sandbox:false so the preload can use Node APIs (path, url) for contextBridge.
            sandbox: false,
            nodeIntegration: false,
            webviewTag: true,          // enables <webview> in shell.html
            backgroundThrottling: false,
        },
    });

    // Permission policy: low-risk grants (notifications, clipboard, pointer lock)
    // are allowed for any tab; the sensitive ones (microphone/camera,
    // location) are restricted to x.com/twitter.com so an arbitrary site opened
    // in the built-in browser can't silently capture them.
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
        // Low-risk permissions are allowed anywhere in the app. Web MIDI used to
        // be here for the built-in Sounds rig; that rig moved to MixMage, so MIDI
        // now falls through to the default deny like any other unused capability.
        const globallyAllowed = [
            'notifications', 'pointerLock', 'clipboard-read', 'clipboard-sanitized-write',
        ];
        if (globallyAllowed.includes(permission)) { callback(true); return; }
        // Sensitive permissions — microphone/camera ('media') and 'geolocation'
        // — are granted ONLY to x.com/twitter.com, the app's reason to exist.
        // Any other origin loaded in the built-in browser is denied so it can't
        // silently grab the mic or location. Falls back to the webContents URL
        // when the requesting URL isn't supplied.
        if (permission === 'media' || permission === 'geolocation') {
            const reqUrl = (details && details.requestingUrl)
                || (webContents && typeof webContents.getURL === 'function' && webContents.getURL())
                || '';
            callback(isXUrl(reqUrl));
            return;
        }
        // Anything else: deny by default.
        callback(false);
    });

    // Strip the Electron token from the UA at the session level so all webviews
    // (and the shell itself) present as a standard Chrome desktop browser.
    session.defaultSession.setUserAgent(
        session.defaultSession.getUserAgent().replace(/Electron\/[^\s]+\s?/, '')
    );

    // Keep system + display awake while XCaster runs so Windows doesn't
    // throttle the audio capture pipeline when minimized.
    startPowerSaveBlocker('prevent-app-suspension');
    // 'prevent-display-sleep' also keeps the renderer at full priority on
    // Windows when the window is occluded (covered by other apps).
    startPowerSaveBlocker('prevent-display-sleep');

    // Re-assert no-throttling whenever the window is minimized, hidden, or
    // restored — Chromium can re-enable throttling on these transitions.
    const reassertNoThrottle = () => {
        enforceNoThrottleOnAllViews().catch(() => {});
    };
    mainWindow.on('minimize', reassertNoThrottle);
    mainWindow.on('restore', reassertNoThrottle);
    mainWindow.on('hide', reassertNoThrottle);
    mainWindow.on('show', reassertNoThrottle);
    mainWindow.on('blur', reassertNoThrottle);
    mainWindow.on('focus', reassertNoThrottle);
    // Periodic re-assertion catches occlusion-driven throttling that no
    // event fires for (when other apps cover the window without minimizing).
    // Re-enabled: bisecting with this off did NOT stop the Space player
    // cycling, so this path is exonerated and the protection is worth keeping.
    registerInterval(reassertNoThrottle, 2000);

    // Resize all visible BrowserViews (x.com tabs) to match new window size.
    // Must handle resize, maximize, fullscreen, and their reverses explicitly —
    // Electron does not fire 'resize' reliably for all of these on Windows.
    function updateXViewBounds() {
        if (!mainWindow) return;
        const [w, h] = mainWindow.getContentSize();
        for (const [, view] of xViews) {
            if (mainWindow.getBrowserViews().includes(view)) {
                view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: w, height: Math.max(0, h - TOOLBAR_HEIGHT) });
            }
        }
    }
    mainWindow.on('resize', updateXViewBounds);
    mainWindow.on('maximize', updateXViewBounds);
    mainWindow.on('unmaximize', updateXViewBounds);
    mainWindow.on('enter-full-screen', updateXViewBounds);
    mainWindow.on('leave-full-screen', updateXViewBounds);
    mainWindow.on('enter-html-full-screen', updateXViewBounds);
    mainWindow.on('leave-html-full-screen', updateXViewBounds);

    // Raise the main process priority. The audio path's other processes are
    // raised and opted out of Windows power throttling by the reconcile above.
    raiseMainProcessPriorityWindows();

    // The shell window (shell.html) does not itself open new windows.
    // New-window events from webviews are handled inside shell.js.
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // ── Display-media handler ────────────────────────────────────────────
    // Fired when a webview calls navigator.mediaDevices.getDisplayMedia.
    // If the overlay dropdown pre-selected a tab (stored in window.__xcPendingCapture
    // on the shell window), resolve immediately with that tab — no picker modal.
    // Falls back to the interactive picker if no target was pre-set.
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
        try {
            // Check for pre-selected capture target from the overlay dropdown.
            let pendingId = null;
            try {
                pendingId = await mainWindow.webContents.executeJavaScript('window.__xcPendingCapture || null');
            } catch {}

            if (pendingId != null) {
                // Clear immediately so a second call starts fresh.
                try { await mainWindow.webContents.executeJavaScript('window.__xcPendingCapture = null'); } catch {}
                const target = webContents.fromId(+pendingId);
                if (target && !target.isDestroyed()) {
                    callback({ video: target.mainFrame, audio: target.mainFrame });
                    return;
                }
            }

            // If the request comes from the shell window itself (no tab selected),
            // capture the tab whose wcId the overlay set in __xcNextCaptureWcId.
            // The overlay sets this before each getDisplayMedia call so each
            // per-tab capture resolves with the right tab's audio frame.
            // suppressLocalAudioPlayback in the overlay request stops that tab
            // from playing to system output (virtual cable stays clean).
            const isShellFrame = mainWindow?.webContents?.mainFrame === request.frame;
            if (isShellFrame) {
                let wcId = null;
                try { wcId = await mainWindow.webContents.executeJavaScript('window.__xcNextCaptureWcId || null'); } catch {}
                if (wcId != null) {
                    const target = webContents.fromId(+wcId);
                    if (target && !target.isDestroyed()) {
                        callback({ video: target.mainFrame, audio: target.mainFrame });
                        return;
                    }
                }
                // No specific tab set — deny so overlay shows 'No tabs captured'.
                callback();
                return;
            }

            // Fall back to the interactive tab-picker modal.
            const requestor = request.frame?.frameTreeNodeId ?? null;
            const tabsList = webContents.getAllWebContents()
                .filter(wc => !wc.isDestroyed() && wc.getType() === 'webview')
                .map(wc => ({ id: wc.id, url: wc.getURL(), title: wc.getTitle() || wc.getURL() }))
                .filter(t => t.id !== requestor);

            // Tab titles/URLs come from arbitrary (possibly untrusted) web
            // content, so they're sent to the renderer as structured IPC data
            // via webContents.send/ipcRenderer — never built into a string and
            // handed to executeJavaScript, which would let a malicious page
            // title break out of the script text and run arbitrary code in
            // the trusted shell window.
            const picked = await new Promise((resolve) => {
                ipcMain.once('xfw:tab-picker-choice', (_e, id) => resolve(id));
                mainWindow.webContents.send('xfw:show-tab-picker', tabsList);
            });
            if (!picked) { callback(); return; }

            const target = webContents.fromId(picked);
            if (!target || target.isDestroyed()) { callback(); return; }

            callback({ video: target.mainFrame, audio: target.mainFrame });
        } catch (err) {
            console.warn('[XCaster] display media handler failed', err);
            try { callback(); } catch { /* ignore */ }
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'shell.html'));

    // Minimal menu: File / View / Help. Hidden by default (autoHideMenuBar).
    const template = [
        {
            label: 'File',
            submenu: [
                { label: 'New Tab',  accelerator: 'CmdOrCtrl+T', click: () => mainWindow.webContents.executeJavaScript('document.dispatchEvent(new KeyboardEvent("keydown",{key:"t",ctrlKey:true,bubbles:true}))') },
                { type: 'separator' },
                { role: 'quit' },
            ],
        },
        {
            label: 'View',
            submenu: [
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { role: 'resetZoom' },
                { type: 'separator' },
                { role: 'togglefullscreen' },
                { label: 'DevTools (shell)', accelerator: 'Ctrl+Shift+I', click: () => mainWindow.webContents.toggleDevTools() },
                // The X tab is a separate renderer; this is where the overlay's
                // [XCaster] diagnostics appear. Detached so the tab cannot cover it.
                { label: 'DevTools (X tab / audio log)', accelerator: 'F12', click: () => openVisibleXViewDevTools() },
            ],
        },
        {
            label: 'Help',
            submenu: [
                {
                    label: 'About XCaster',
                    click: () => {
                        dialog.showMessageBox(mainWindow, {
                            type: 'info',
                            title: 'About XCaster',
                            message: 'XCaster v1.5.3',
                            detail:
                                'Standalone Windows shell for x.com with WebRTC AGC, noise suppression, and echo cancellation disabled.\n\n' +
                                'v1.5.3 — Audio no longer skips when you open or switch to another program. The processes that carry the sound (the X tab, the audio service and the network service) now stay raised for the whole session instead of only while a hosted Space is connected, and XCaster opts out of the Windows power throttling that slows a covered or background app.\n\n' +
                                'v1.5.2 — The Mixmage link recovers at once from a stall: a burst of queued audio (on connect, or after XCaster was busy) is skipped instead of drained slowly, which could leave Aux 1 100+ ms late for many seconds.\n\n' +
                                'v1.5.1 — Aux 1 can take Mixmage directly: pick "Mixmage (direct link)" and its mix arrives straight from Mixmage over a local pipe, with no virtual cable. About 95 ms sooner than through VB-Cable, and no clock-drift crackle between the two apps.\n\n' +
                                'v1.5.0 — XCaster is slimmer and hosts the Space; sound design moved out. The Sounds tab (pads, synth, MIDI, Loop Station, piano roll) is gone — MixMage does that now, bring it in on an Aux channel. On the System default output XCaster no longer touches X\'s playback at all, so it behaves exactly like a browser until you pick a device. The first-launch prompt that downloaded and installed a virtual audio cable is removed.\n\n' +
                                'v1.4.8 — Moves XCaster onto a current browser engine (Chromium 156, up from 128). X\'s Space stage and jumbotron came up empty on the old engine.\n\n' +
                                'v1.4.7 — Removes a false "incoming Space audio has stopped" warning that could appear during a perfectly healthy Space, along with the automatic reconnect it triggered. Also stops several background checks from repeating work every few seconds, including one that could interrupt the broadcast of whoever is hosting.\n\n' +
                                'v1.4.6 — Fixes the Space player minimising and re-expanding on its own. A background check was accidentally registering as a user interaction with the page every two seconds, and X treated that as you tapping the player.\n\n' +
                                'v1.4.5 — Removes MetaMask and Chrome-extension support, which no longer had any interface and was loading extension code into every page on every launch. Adds F12 to open the console for the X tab, where XCaster logs its audio diagnostics.\n\n' +
                                'v1.4.4 — Keeps a live Space running when XCaster is in the background: the processes that decode and mix Space audio are now given priority by the operating system while you are in a Space, and released when you leave. Also detects a Space connection that has died and retries it automatically, instead of leaving the audio silent until you rejoin.\n\n' +
                                'v1.4.3 — Space audio no longer cuts out when you switch to another tab: a tab in a live Space is no longer background-throttled. Also fixes the mixer meters sitting at zero until you clicked Reapply audio graph, roughly halves memory by bounding decoded instrument samples and stopping every tab from decoding the background video, and adds detection plus a manual recovery button for a stalled incoming connection.\n\n' +
                                'v1.4.2 — Fixes incoming Space audio freezing until you left and rejoined. The playback path had no recovery of its own, so if the output device stalled (a USB interface re-enumerating mid-Space is the usual cause) nothing noticed. XCaster now watches the output context and restores it in place.\n\n' +
                                'v1.4.1 — Security: microphone/camera and location access is now restricted to x.com/twitter.com. The built-in browser previously granted them to every site it loaded, so any page you opened - including a malicious link - could capture the mic or your location with no prompt.\n\n' +
                                'v1.4.0 — Mixer mute fixes: the panel Mute mic toggle now silences only the mic channel instead of the whole outgoing mix, and the native X mic button inside a Space now actually mutes what the Space receives. Also adds the full General MIDI instrument catalog via WebAudioFont with 10 instrument tabs, a DAW-style 1-2-3-4 count-in, a resizable piano roll with quantize, grouped kit selection with real FreePats acoustic and electric guitar samples, and full chromatic keyboard coverage for melodic kits.\n\n' +
                                'v1.3.0 — Added a full Soundboard + MIDI instrument + Loop Station rig: 16-pad soundboard with 7 built-in kits (Drums/808/Lo-Fi/Piano/Guitar/Synth keys/Sound FX), MIDI keyboard support with a synth layer and pad/transport learn mode, real-time mic pitch shift/autotune, a redesigned 5-track Loop Station with quantized recording, and fixes for background-tab slowdowns and X tab crash recovery.\n\n' +
                                'v1.0.1 — Full multi-channel DSP mixer (Mic + Aux 1 + Aux 2 + xCaster), dual output routing (X Spaces injection + monitor/cue), reapply audio graph for clean channel selection, virtual cable auto-installer, compressor, limiter, EQ, background skin, and live meters.\n\n' +
                                'Built for X Spaces streamers who need clean, professional audio.',
                        });
                    },
                },
            ],
        },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
    // Serve packaged assets via xfw://local/<file> (e.g. xfw://local/background.mp4).
    protocol.handle('xfw', (request) => {
        try {
            const url = new URL(request.url);
            // Treat host as a namespace and pathname as the file. Strip leading '/'.
            const rel = path.posix.normalize(url.pathname.replace(/^\/+/, ''));
            if (!rel || rel.includes('..')) {
                return new Response('not found', { status: 404 });
            }
            const full = path.join(__dirname, 'assets', rel);
            return net.fetch(pathToFileURL(full).toString());
        } catch (err) {
            return new Response('error', { status: 500 });
        }
    });

    // Strip security headers from x.com/twitter.com responses only.
    // - CSP / X-Frame-Options: would block our injected overlay script/style.
    // - COOP / COEP / CORP: X Spaces loads cross-origin CDN audio/media. With
    //   COEP: require-corp in place those resources are blocked by Chromium,
    //   breaking the speaker list and Space connection. v0.5.0 stripped these
    //   globally; we scope the strip to x.com so other sites keep their headers.
    //   SharedArrayBuffer still works in Electron without cross-origin isolation.
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        if (!isXUrl(details.url)) { callback({}); return; }

        const headers = details.responseHeaders || {};
        const stripped = {};
        for (const k of Object.keys(headers)) {
            const lk = k.toLowerCase();
            if (
                lk === 'content-security-policy' ||
                lk === 'content-security-policy-report-only' ||
                lk === 'x-frame-options' ||
                lk === 'cross-origin-embedder-policy' ||
                lk === 'cross-origin-opener-policy' ||
                lk === 'cross-origin-resource-policy'
            ) {
                continue;
            }
            stripped[k] = headers[k];
        }
        callback({ responseHeaders: stripped });
    });

    createWindow();
});

app.on('window-all-closed', () => {
    app.quit();
});

app.on('before-quit', cleanupRuntimeGuards);
app.on('will-quit', cleanupRuntimeGuards);

// Diagnostic IPC: webview preload notifies when overlay is injected.
ipcMain.on('xfw:gum-patched', (_e, info) => {
    console.log('[XCaster] getUserMedia patched on', info?.url);
});

// IPC: open a URL in the system default browser (called from shell renderer).
ipcMain.handle('xfw:open-external', (_e, url) => {
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            shell.openExternal(url);
        }
    } catch { /* ignore invalid URLs */ }
});

ipcMain.handle('xfw:get-settings', async () => {
    try {
        return await mainWindow.webContents.executeJavaScript('window.__xcGetSettings()');
    } catch (err) {
        console.warn('[XCaster] get-settings IPC failed', err);
        return null;
    }
});
ipcMain.handle('xfw:get-xcast-offer', async () => {
    try {
        return await mainWindow.webContents.executeJavaScript('window.__xcCreateXcastOffer()');
    } catch (err) {
        console.warn('[XCaster] get-xcast-offer IPC failed', err);
        return null;
    }
});

// ── BrowserView management for x.com tabs (v0.5.0 audio fidelity) ───────────
// Each x.com/twitter.com tab runs in a dedicated BrowserView with preload.js —
// identical to v0.5.0's architecture. overlay.js patches getUserMedia directly
// in the renderer process, so the DSP graph and WebRTC senders are in the same
// context. This is what makes audio work reliably.

ipcMain.handle('xfw:set-toolbar-height', (_e, h) => {
    if (typeof h === 'number' && h > 0) TOOLBAR_HEIGHT = Math.ceil(h);
});

function getXViewBounds() {
    if (!mainWindow) return { x: 0, y: TOOLBAR_HEIGHT, width: 1200, height: 600 };
    const [w, h] = mainWindow.getContentSize();
    return { x: 0, y: TOOLBAR_HEIGHT, width: w, height: Math.max(0, h - TOOLBAR_HEIGHT) };
}

// Last-known URL per tab, used to reload a fresh BrowserView after a crash.
const xViewLastURL = new Map();

function createXViewInternal(tabId, url) {
    const view = new BrowserView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'), // v0.5.0 preload — direct injection
            contextIsolation: true,
            sandbox: false,
            nodeIntegration: false,
            backgroundThrottling: false,
        },
    });
    // Match v0.5.0 UA (strip Electron token).
    view.webContents.setUserAgent(
        view.webContents.getUserAgent().replace(/Electron\/[^\s]+\s?/, '')
    );
    enforceNoThrottleOnWebContents(view.webContents);

    // Forward navigation/loading events back to the shell renderer.
    const fwd = (type, data) => {
        try { mainWindow.webContents.send('xfw:xview-event', tabId, type, data); } catch {}
    };
    view.webContents.on('did-navigate', (_e, u) => { xViewLastURL.set(tabId, u); fwd('navigate', u); });
    view.webContents.on('did-navigate-in-page', (_e, u, isMain) => { if (isMain) { xViewLastURL.set(tabId, u); fwd('navigate', u); } });
    view.webContents.on('did-start-loading', () => fwd('loading', true));
    view.webContents.on('did-stop-loading', () => {
        enforceNoThrottleOnWebContents(view.webContents);
        fwd('loading', false);
        fwd('title', view.webContents.getTitle());
    });
    view.webContents.on('page-title-updated', (_e, title) => fwd('title', title));
    view.webContents.on('page-favicon-updated', (_e, favicons) => fwd('favicon', favicons[0] || null));

    // ── Crash / hang recovery ────────────────────────────────────────────────
    // X is a resource-heavy site; its renderer can become unresponsive or get
    // killed by Chromium (crash/oom) under load. Without this, the tab just
    // sits frozen forever with no way to recover short of restarting XCaster.
    view.webContents.on('unresponsive', () => fwd('unresponsive', true));
    view.webContents.on('responsive', () => fwd('unresponsive', false));
    view.webContents.on('render-process-gone', (_e, details) => {
        console.warn('[XCaster] X view render process gone', tabId, details?.reason);
        fwd('crashed', details?.reason || 'unknown');
        const wasVisible = mainWindow && mainWindow.getBrowserViews().includes(view);
        try { mainWindow?.removeBrowserView(view); } catch {}
        try { view.webContents.destroy(); } catch {}
        xViews.delete(tabId);
        // Auto-heal: recreate the view with the last known URL and swap it back in.
        const lastURL = xViewLastURL.get(tabId) || url;
        const fresh = createXViewInternal(tabId, lastURL);
        xViews.set(tabId, fresh);
        if (wasVisible && mainWindow) {
            mainWindow.addBrowserView(fresh);
            fresh.setBounds(getXViewBounds());
        }
    });

    // Open new windows: x.com links navigate in-place, others go to system browser.
    view.webContents.setWindowOpenHandler(({ url: u }) => {
        try {
            const host = new URL(u).hostname;
            if (host.endsWith('x.com') || host.endsWith('twitter.com')) {
                view.webContents.loadURL(u);
                return { action: 'deny' };
            }
        } catch {}
        shell.openExternal(u);
        return { action: 'deny' };
    });

    xViewLastURL.set(tabId, url);
    view.webContents.loadURL(url);
    return view;
}

ipcMain.handle('xfw:create-xview', (_e, tabId, url) => {
    if (xViews.has(tabId)) return { ok: true };
    const view = createXViewInternal(tabId, url);
    xViews.set(tabId, view);
    return { ok: true };
});

ipcMain.handle('xfw:show-xview', (_e, tabId) => {
    const view = xViews.get(tabId);
    if (!view || !mainWindow) return;
    if (!mainWindow.getBrowserViews().includes(view)) mainWindow.addBrowserView(view);
    view.setBounds(getXViewBounds());
    enforceNoThrottleOnWebContents(view.webContents);
});

ipcMain.handle('xfw:hide-xview', async (_e, tabId) => {
    const view = xViews.get(tabId);
    if (!view || !mainWindow) return;
    mainWindow.removeBrowserView(view);
    // No longer visible, so throttle it like a normal background tab — UNLESS it
    // is in a live Space. Switching to another tab used to cut Space audio dead
    // until you rejoined, because this threw the full background throttle at a
    // running WebRTC connection.
    if (await viewHasLiveAudio(view)) keepTimersAliveOnWebContents(view.webContents);
    else allowThrottleOnWebContents(view.webContents);
});

ipcMain.handle('xfw:destroy-xview', (_e, tabId) => {
    const view = xViews.get(tabId);
    if (!view) return;
    try { if (mainWindow) mainWindow.removeBrowserView(view); } catch {}
    try { view.webContents.destroy(); } catch {}
    xViews.delete(tabId);
    xViewLastURL.delete(tabId);
});

ipcMain.handle('xfw:navigate-xview', (_e, tabId, url) => {
    xViews.get(tabId)?.webContents.loadURL(url);
});

ipcMain.handle('xfw:back-xview', (_e, tabId) => {
    xViews.get(tabId)?.webContents.navigationHistory.goBack();
});

ipcMain.handle('xfw:forward-xview', (_e, tabId) => {
    xViews.get(tabId)?.webContents.navigationHistory.goForward();
});

ipcMain.handle('xfw:reload-xview', (_e, tabId) => {
    const v = xViews.get(tabId);
    if (v) { try { v.webContents.isLoadingMainFrame() ? v.webContents.stop() : v.webContents.reload(); } catch {} }
});

ipcMain.handle('xfw:cangoback-xview', (_e, tabId) => {
    return xViews.get(tabId)?.webContents.navigationHistory.canGoBack() ?? false;
});

ipcMain.handle('xfw:cangoforward-xview', (_e, tabId) => {
    return xViews.get(tabId)?.webContents.navigationHistory.canGoForward() ?? false;
});

ipcMain.handle('xfw:devtools-xview', (_e, tabId) => {
    openXViewDevTools(xViews.get(tabId));
});

// A BrowserView always paints ABOVE the window's own contents, including docked
// DevTools — so toggleDevTools() here opened a console that was completely
// hidden behind the X tab, with no way to read it. Always detach into its own
// window instead.
function openXViewDevTools(view) {
    const wc = view?.webContents;
    if (!wc || wc.isDestroyed()) return false;
    try {
        if (wc.isDevToolsOpened()) { wc.closeDevTools(); return true; }
        wc.openDevTools({ mode: 'detach' });
        return true;
    } catch { return false; }
}

// Open the console for whichever X tabs are currently on screen. Nothing in the
// UI ever called xfw:devtools-xview, so the overlay's console — where every
// XCaster diagnostic is logged — was unreachable: Ctrl+Shift+I opens DevTools
// for the SHELL window, which is a different renderer entirely.
function openVisibleXViewDevTools() {
    if (!mainWindow) return;
    const visible = new Set(mainWindow.getBrowserViews());
    let opened = 0;
    for (const [, view] of xViews) if (visible.has(view) && openXViewDevTools(view)) opened++;
    // No X tab on screen — fall back to the shell's own console.
    if (!opened) mainWindow.webContents.toggleDevTools();
}

ipcMain.handle('xfw:toggle-mixer-xview', async (_e, tabId) => {
    try {
        const v = xViews.get(tabId);
        if (!v) return false;
        return await v.webContents.executeJavaScript(
            'typeof window.__xcToggleMixer === "function" ? window.__xcToggleMixer() : false'
        );
    } catch { return false; }
});
