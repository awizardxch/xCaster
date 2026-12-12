// XCaster preload.
// Injects overlay.css + overlay.js into the page's MAIN world. CSS is added
// via a <style> tag (allowed by 'unsafe-inline' style-src in most cases, and
// the main process also strips CSP headers as a guarantee). JS is injected
// using webFrame.executeJavaScript which is NOT subject to the page CSP, so
// the gear button + audio graph always appear even if the host site is strict.

const { webFrame, contextBridge } = require('electron');
const fs = require('fs');
const net = require('net');
const path = require('path');

// Mixmage direct link (Aux 1 → "Mixmage (direct link)"). Mixmage serves its mix on a local pipe:
// packets of a 16-byte header ("MXL1", sample rate, frames, channels; little-endian u32) and then
// frames × channels float32, interleaved. Reading it here skips the virtual cable and the Windows
// output and input it costs. Reconnects every 2 s while Mixmage is closed.
const MIXMAGE_PIPE = process.env.MIXMAGE_LINK_PIPE || '\\\\.\\pipe\\mixmage-link';
const mixmage = { sock: null, timer: null, onAudio: null, onState: null, buf: Buffer.alloc(0) };

function mixmageConnect() {
    clearTimeout(mixmage.timer);
    if (!mixmage.onAudio) return;
    const sock = net.connect(MIXMAGE_PIPE);
    mixmage.sock = sock;
    mixmage.buf = Buffer.alloc(0);
    sock.on('connect', () => { try { mixmage.onState && mixmage.onState('connected'); } catch {} });
    sock.on('data', (d) => {
        let buf = mixmage.buf.length ? Buffer.concat([mixmage.buf, d]) : d;
        while (buf.length >= 16) {
            if (buf.toString('ascii', 0, 4) !== 'MXL1') { sock.destroy(); return; }
            const frames = buf.readUInt32LE(8);
            const channels = buf.readUInt32LE(12);
            const len = 16 + frames * channels * 4;
            if (buf.length < len) break;
            const rate = buf.readUInt32LE(4);
            const data = new Float32Array(frames * channels);
            for (let i = 0; i < data.length; i++) data[i] = buf.readFloatLE(16 + i * 4);
            try { mixmage.onAudio && mixmage.onAudio(data, rate, channels); } catch {}
            buf = buf.subarray(len);
        }
        mixmage.buf = Buffer.from(buf);
    });
    const retry = () => {
        if (mixmage.sock !== sock) return;
        mixmage.sock = null;
        try { mixmage.onState && mixmage.onState('waiting'); } catch {}
        if (mixmage.onAudio) mixmage.timer = setTimeout(mixmageConnect, 2000);
    };
    sock.on('error', retry);
    sock.on('close', retry);
}

try {
    contextBridge.exposeInMainWorld('xfwMixmageLink', {
        open(onAudio, onState) {
            mixmage.onAudio = onAudio;
            mixmage.onState = onState;
            if (!mixmage.sock) mixmageConnect();
        },
        close() {
            mixmage.onAudio = null;
            mixmage.onState = null;
            clearTimeout(mixmage.timer);
            const s = mixmage.sock;
            mixmage.sock = null;
            if (s) s.destroy();
        },
    });
} catch (err) { console.warn('[XCaster] Mixmage link bridge failed', err); }

const cssText = (() => {
    try { return fs.readFileSync(path.join(__dirname, 'overlay.css'), 'utf8'); } catch { return ''; }
})();
const jsText = (() => {
    try { return fs.readFileSync(path.join(__dirname, 'overlay.js'), 'utf8'); } catch { return ''; }
})();

let injected = false;

function injectStyle() {
    try {
        // This runs at document_start, where BOTH document.head and
        // document.documentElement can still be null - which threw
        // "Cannot read properties of null (reading 'appendChild')" on every
        // page load. The later DOMContentLoaded/load calls re-run this, so
        // simply bail out and let one of those land it.
        const mount = document.head || document.documentElement;
        if (!mount) return;
        if (cssText && !document.getElementById('xfw-style')) {
            const style = document.createElement('style');
            style.id = 'xfw-style';
            style.textContent = cssText;
            mount.appendChild(style);
        }
    } catch (err) { console.warn('[XCaster] style inject failed', err); }
}

async function injectScript() {
    if (injected || !jsText) return;
    try {
        // executeJavaScript runs in the main world and bypasses page CSP.
        await webFrame.executeJavaScript(jsText, false);
        injected = true;
        console.info('[XCaster] overlay injected');
    } catch (err) {
        console.warn('[XCaster] executeJavaScript failed, falling back to <script> tag', err);
        try {
            const script = document.createElement('script');
            script.textContent = jsText;
            (document.head || document.documentElement).appendChild(script);
            injected = true;
        } catch (e) {
            console.warn('[XCaster] <script> fallback also failed', e);
        }
    }
}

function inject() {
    injectStyle();
    injectScript();
}

inject();
document.addEventListener('DOMContentLoaded', inject, { once: true });
window.addEventListener('load', inject, { once: true });
