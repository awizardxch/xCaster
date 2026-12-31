// XCaster in-page overlay.
// Injected by preload into the page's main world via a <script> tag at
// document_start, so this code runs BEFORE x.com's scripts cache a reference
// to navigator.mediaDevices.getUserMedia.
//
// Responsibilities:
//   1) Build a Web Audio processing graph for the mic:
//        source -> HPF -> EQ(low/mid/high) -> Compressor -> Limiter -> Gain
//      and expose the processed stream's track via getUserMedia so X uses it.
//   2) Force AGC/NS/EC OFF on the raw mic capture (browser-side processing).
//   3) Route X's playback (every <audio>/<video>) to a chosen output device.
//      This is the "speaker mixer" — playback is direct, never mixed into the
//      mic graph, so no feedback path exists. On "System default" playback is
//      not touched at all (see outputRoutingOn).
//   4) Render a settings overlay with tabs (Mic / Aux / xCaster / Speakers /
//      Processing / Presets / FX / Skin), live meters and per-parameter sliders.
//
// Sound generation (pads, synth, MIDI, looper) is NOT here: that lives in
// MixMage. XCaster hosts the Space and mixes inputs; bring MixMage in on an
// Aux channel.
//
// Settings persist in localStorage under 'xfw.settings'. Defaults aim at a
// loud, consistent voice signal that gives X's server-side leveler nothing
// to react to.

(function () {
    if (window.__xcInstalled) return;
    window.__xcInstalled = true;

    // ---------- defaults & persistence -------------------------------------
    const STORAGE_KEY = 'xfw.settings.v4';
    const DEFAULTS = {
        // I/O — three independent input channels (mic + aux1 + aux2) summed pre-DSP.
        inputDeviceId: 'default',           // mic (headset)
        auxDeviceId: 'none',                // aux 1 — desktop audio
        aux2DeviceId: 'none',               // aux 2 — external receiver/mixer
        outputDeviceId: 'default',          // playback / monitor (headset)
        broadcastDeviceId: 'none',          // broadcast out — route full mix here (e.g. virtual cable input)
        // Per-channel mixer
        micGainDb: 0,
        micMuted: false,
        auxGainDb: 0,
        auxMuted: false,
        aux2GainDb: 0,
        aux2Muted: false,
        // xCaster channel — captures audio from another in-app tab via
        // getDisplayMedia. Stream is acquired on demand (not from a device id).
        xcastEnabled: false,
        xcastSourceLabel: '',
        xcastGainDb: 0,
        xcastMuted: false,
        xcastMonitor: true,
        xcastCue: false,
        // Browser-side capture toggles — independent per input channel.
        // Keep all OFF for a flat signal we process ourselves.
        micAutoGainControl: false,
        micNoiseSuppression: false,
        micEchoCancellation: false,
        auxAutoGainControl: false,
        auxNoiseSuppression: false,
        auxEchoCancellation: false,
        aux2AutoGainControl: false,
        aux2NoiseSuppression: false,
        aux2EchoCancellation: false,
        // Per-channel headset monitor (route channel to your headphones).
        // Mic monitor defaults OFF to avoid latency/feedback in your ear.
        micMonitor: false,
        auxMonitor: true,
        aux2Monitor: true,
        // Cue (PFL) — routes channel ONLY to monitor, not to broadcast mix.
        // Used to preload/audition audio without sending it to the Space.
        micCue: false,
        auxCue: false,
        aux2Cue: false,
        // Processing chain
        bypass: false,
        hpfHz: 30,
        eqLowDb: 0,
        eqMidDb: 0,
        eqHighDb: 0,
        compThresholdDb: -16,
        compRatio: 2,
        compAttackMs: 20,
        compReleaseMs: 250,
        compKneeDb: 6,
        limThresholdDb: -1,
        limReleaseMs: 100,
        outputGainDb: 1,
        // UI / skin
        bgEnabled: true,
        bgOpacity: 0.9,         // X content opacity (0.3 - 1.0)
        bgTint: 0,              // black tint between video and content (0 - 0.8)
        fabPos: null,           // {x, y} or null = default (bottom-right)
        panelPos: null,         // {x, y} or null = default (anchored to fab)
        // FX / Autotune
        autotuneEnabled: false,
        pitchShiftSemitones: 0, // -12 to +12
        autotuneAuto: false,    // false = manual shift, true = snap-to-scale
        autotuneKey: 0,         // 0=C, 1=C#, 2=D … 11=B
        autotuneStrength: 1.0,  // 0–1 how hard to correct
    };

    function loadSettings() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
        } catch { return { ...DEFAULTS }; }
    }
    function saveSettings(s) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch {}
    }
    let settings = loadSettings();

    // PAGE → SHELL: mute messages only (no tab-list IPC needed).
    function _shellSend(msg) {
        try {
            if (!window.__xfwOutbox) window.__xfwOutbox = [];
            window.__xfwOutbox.push(msg);
        } catch {}
    }

    // ---------- audio graph ------------------------------------------------
    // Three input channels (mic, aux1, aux2) -> per-channel Gain -> summing
    // bus -> DSP chain -> MediaStreamDestination handed to X.
    let audioCtx = null;
    let micRawStream = null, auxRawStream = null, aux2RawStream = null;
    let micSrcNode = null, auxSrcNode = null, aux2SrcNode = null;
    // xCaster channel — arrays so we can capture every tab simultaneously.
    let xcastRawStreams = [];  // one MediaStream per captured tab
    let xcastSrcNodes  = [];  // corresponding MediaStreamSourceNodes
    const _capturedWcIds = new Set(); // wcIds currently being captured
    let micGainNode = null, auxGainNode = null, aux2GainNode = null, xcastGainNode = null;
    let micMixSend = null, auxMixSend = null, aux2MixSend = null, xcastMixSend = null;
    let micMonitorGain = null, auxMonitorGain = null, aux2MonitorGain = null, xcastMonitorGain = null;
    let monitorDest = null;
    let monitorAudioEl = null;
    let mixBus = null;
    let hpf = null, eqLow = null, eqMid = null, eqHigh = null;
    let comp = null, limiter = null, makeup = null;
    let processedDest = null;
    let processedStream = null;
    let xBroadcastCtx = null;       // dedicated AudioContext for broadcast out device
    let xBroadcastCtxSink = null;   // last sinkId applied to xBroadcastCtx
    let broadcastSrcNode = null;    // source node inside xBroadcastCtx
    let inputAnalyser = null;
    let outputAnalyser = null;
    let micAnalyser = null, auxAnalyser = null, aux2Analyser = null, xcastAnalyser = null;

    // Track every AudioContext the page creates so we can rebind their sink
    // when the user changes the speaker selection.
    const __xfwContexts = new Set();

    // ── Pitch Shifter / Autotune ──────────────────────────────────────────────
    // Loaded as an AudioWorklet via a Blob URL so no separate file is needed.
    const _PITCH_WORKLET_SRC = `
'use strict';
class XCasterPitch extends AudioWorkletProcessor {
  constructor() {
    super();
    const N=2048,HOP=512,OVL=4;
    this.N=N; this.HOP=HOP; this.OVL=OVL;
    this.ratio=1.0; this.enabled=false;
    this.autoMode=false; this.scaleKey=0; this.strength=1.0;
    this.scaleDef=[0,2,4,5,7,9,11]; // major by default
    this.win=new Float32Array(N);
    for(let i=0;i<N;i++) this.win[i]=0.5*(1-Math.cos(2*Math.PI*i/N));
    this.lp=new Float32Array(N); this.sp=new Float32Array(N);
    this.inRing=new Float32Array(N*2); this.inWr=0; this.sinceHop=0; this.tot=0;
    this.outBuf=new Float32Array(N*4); this.outWr=0; this.outRd=0; this.outAvail=0;
    this.re=new Float32Array(N); this.im=new Float32Array(N);
    this.smoothPitch=0; this.SMOOTH=0.85;
    this.port.onmessage=({data:d})=>{
      if(d.ratio   !=null)this.ratio    =+d.ratio;
      if(d.enable  !=null)this.enabled  =!!d.enable;
      if(d.auto    !=null)this.autoMode =!!d.auto;
      if(d.key     !=null)this.scaleKey =+d.key;
      if(d.scale   !=null)this.scaleDef =d.scale;
      if(d.strength!=null)this.strength =+d.strength;
      if(d.reset   )     {this.lp.fill(0);this.sp.fill(0);}
    };
  }
  _fft(re,im,inv){
    const n=re.length;
    for(let i=1,j=0;i<n;i++){
      let b=n>>1;for(;j&b;b>>=1)j^=b;j^=b;
      if(i<j){let t=re[i];re[i]=re[j];re[j]=t;t=im[i];im[i]=im[j];im[j]=t;}
    }
    for(let len=2;len<=n;len<<=1){
      const ang=(inv?2:-2)*Math.PI/len;
      const wr=Math.cos(ang),wi=Math.sin(ang);
      for(let i=0;i<n;i+=len){
        let cr=1,ci=0;
        for(let j=0;j<len>>1;j++){
          const h=i+j+(len>>1);
          const vr=re[h]*cr-im[h]*ci,vi=re[h]*ci+im[h]*cr;
          re[h]=re[i+j]-vr;im[h]=im[i+j]-vi;
          re[i+j]+=vr;im[i+j]+=vi;
          const nr=cr*wr-ci*wi;ci=cr*wi+ci*wr;cr=nr;
        }
      }
    }
    if(inv)for(let i=0;i<n;i++){re[i]/=n;im[i]/=n;}
  }
  _detectPitch(frame){
    const M=Math.min(1024,frame.length);
    const minLag=Math.ceil(sampleRate/1100),maxLag=Math.min(M-2,Math.floor(sampleRate/60));
    let e=0;for(let i=0;i<M;i++)e+=frame[i]*frame[i];
    if(e/M<5e-5||maxLag<minLag)return 0;
    let best=0,bestLag=-1;
    for(let lag=minLag;lag<=maxLag;lag++){
      let r=0;for(let i=0;i<M-lag;i++)r+=frame[i]*frame[i+lag];
      r/=(M-lag);
      if(r>best){best=r;bestLag=lag;}
    }
    return(bestLag<0||best<e/M*0.3)?0:sampleRate/bestLag;
  }
  _snapToScale(midiF){
    const key=this.scaleKey,scale=this.scaleDef;
    const nr=Math.round(midiF);
    const nOct=((nr-key)%12+12)%12;
    let best=scale[0],bestD=Infinity;
    for(const s of scale){let d=((s-nOct)%12+12)%12;if(d>6)d=12-d;if(d<bestD){bestD=d;best=s;}}
    const corr=((best-nOct)%12+12)%12;
    return nr+(corr>6?corr-12:corr);
  }
  _vocoder(frame,ratio){
    const n=this.N,hop=this.HOP,pi2=6.283185307;
    const re=this.re,im=this.im;
    for(let i=0;i<n;i++){re[i]=frame[i]*this.win[i];im[i]=0;}
    this._fft(re,im,false);
    const rO=new Float32Array(n),iO=new Float32Array(n);
    const lp=this.lp,sp=this.sp;
    for(let k=0;k<=(n>>1);k++){
      const mag=Math.sqrt(re[k]*re[k]+im[k]*im[k]);
      const ph=Math.atan2(im[k],re[k]);
      let dp=ph-lp[k]-pi2*k*hop/n;
      lp[k]=ph;
      dp-=pi2*Math.round(dp/pi2);
      const freq=k+dp*n/(pi2*hop);
      const ok=Math.round(k*ratio);
      if(ok>=0&&ok<=(n>>1)){
        sp[ok]+=freq*ratio*pi2*hop/n;
        rO[ok]+=mag*Math.cos(sp[ok]);
        iO[ok]+=mag*Math.sin(sp[ok]);
        if(ok>0&&ok<(n>>1)){rO[n-ok]=rO[ok];iO[n-ok]=-iO[ok];}
      }
    }
    this._fft(rO,iO,true);
    const out=new Float32Array(n);
    for(let i=0;i<n;i++)out[i]=rO[i]*this.win[i];
    return out;
  }
  process(inputs,outputs){
    const inp=inputs[0]?.[0],out=outputs[0]?.[0];
    if(!inp||!out)return true;
    if(!this.enabled){out.set(inp.subarray(0,out.length));return true;}
    const n=this.N,hop=this.HOP,rLen=this.inRing.length,oLen=this.outBuf.length;
    for(let i=0;i<inp.length;i++){this.inRing[this.inWr]=inp[i];this.inWr=(this.inWr+1)%rLen;}
    this.sinceHop+=inp.length;this.tot+=inp.length;
    if(!this.ready&&this.tot>=n)this.ready=true;
    while(this.ready&&this.sinceHop>=hop){
      const frame=new Float32Array(n);
      const fs=(this.inWr-n+rLen)%rLen;
      for(let i=0;i<n;i++)frame[i]=this.inRing[(fs+i)%rLen];
      let ratio=this.ratio;
      if(this.autoMode){
        const p=this._detectPitch(frame);
        if(p>0){
          this.smoothPitch=this.smoothPitch?this.SMOOTH*this.smoothPitch+(1-this.SMOOTH)*p:p;
          const midi=12*Math.log2(this.smoothPitch/440)+69;
          const target=this._snapToScale(midi);
          ratio=Math.pow(2,(target-midi)*this.strength/12);
        }else{this.smoothPitch*=this.SMOOTH;ratio=1.0;}
      }
      const result=(Math.abs(ratio-1)<0.002)?frame:this._vocoder(frame,ratio);
      for(let i=0;i<n;i++)this.outBuf[(this.outWr+i)%oLen]+=result[i];
      this.outWr=(this.outWr+hop)%oLen;
      this.outAvail+=hop;
      this.sinceHop-=hop;
    }
    const norm=2.0/this.OVL;
    const toOut=Math.min(out.length,this.outAvail);
    for(let i=0;i<toOut;i++){const p=(this.outRd+i)%oLen;out[i]=this.outBuf[p]*norm;this.outBuf[p]=0;}
    for(let i=toOut;i<out.length;i++)out[i]=0;
    this.outRd=(this.outRd+toOut)%oLen;
    this.outAvail-=toOut;
    return true;
  }
}
registerProcessor('xcaster-pitch',XCasterPitch);
`;

    // ── Mixmage direct link ───────────────────────────────────────────────
    // Aux 1 can take Mixmage's mix straight from its pipe (see preload.js) instead of a virtual cable.
    // The worklet keeps a short buffer and steers its read speed a little, so the two apps' audio
    // clocks drifting apart never drop or repeat a chunk (the crackle a cable hop can make).
    const _MIXMAGE_WORKLET_SRC = `
class XcasterMixmage extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1 << 16;
    this.L = new Float32Array(this.size);
    this.R = new Float32Array(this.size);
    this.w = 0; this.r = 0;
    this.target = 1024;      // frames held back: Mixmage sends in bursts of about 10 ms
    this.avg = 0; this.playing = false; this.base = 1;
    this.low = 1e9; this.underruns = 0; this.lastUnderruns = 0; this.t = 0;
    this.port.onmessage = (e) => {
      const d = e.data.data, ch = e.data.channels || 2;
      this.base = e.data.rate / sampleRate;
      const n = d.length / ch, m = this.size - 1;
      for (let i = 0; i < n; i++) {
        const k = (this.w + i) & m;
        this.L[k] = d[i * ch];
        this.R[k] = ch > 1 ? d[i * ch + 1] : d[i * ch];
      }
      this.w += n;
      if (this.w - this.r > this.size / 2) this.r = this.w - this.target;  // fell far behind: catch up
    };
  }
  process(inputs, outputs) {
    const out = outputs[0], oL = out[0], oR = out[1] || out[0], n = oL.length, m = this.size - 1;
    const fill = this.w - this.r;
    if (!this.playing) {
      if (fill < this.target) { oL.fill(0); oR.fill(0); return true; }
      this.playing = true; this.avg = fill;
    }
    // Far more than the target held (a stall, or a burst on connect): skip ahead to the target
    // rather than drain it at 0.3% speed, which would leave the link late for many seconds.
    if (fill > this.target * 2 + 960) { this.r = this.w - this.target; this.avg = this.target; }
    this.avg += (fill - this.avg) * 0.005;
    const err = (this.avg - this.target) / this.target;
    const ratio = this.base * (1 + Math.max(-0.003, Math.min(0.003, err * 0.004)));
    for (let i = 0; i < n; i++) {
      if (this.w - this.r < 2) { oL[i] = 0; oR[i] = 0; continue; }
      const p = Math.floor(this.r), f = this.r - p, a = p & m, b = (p + 1) & m;
      oL[i] = this.L[a] + (this.L[b] - this.L[a]) * f;
      oR[i] = this.R[a] + (this.R[b] - this.R[a]) * f;
      this.r += ratio;
    }
    if (this.w - this.r < 2) { this.playing = false; this.underruns++; this.target = Math.min(4800, this.target + 256); }  // ran dry: a little more margin
    this.low = Math.min(this.low, fill);
    if ((this.t += n) >= sampleRate) {
      // A steady second with room to spare gives margin back, so a rough start (an app loading)
      // does not leave the link slow for good.
      if (this.underruns === this.lastUnderruns && this.low > 512) this.target = Math.max(768, this.target - Math.min(256, (this.low - 384) / 2));
      this.lastUnderruns = this.underruns;
      this.port.postMessage({ stats: { target: this.target, low: this.low, avg: Math.round(this.avg), underruns: this.underruns, block: n } });
      this.t = 0; this.low = 1e9;
    }
    return true;
  }
}
registerProcessor('xcaster-mixmage', XcasterMixmage);
`;
    let _mixmageModule = null;
    let mixmageNode = null;
    let mixmageState = 'waiting';

    async function mixmageLinkNode(ctx) {
        if (mixmageNode) return mixmageNode;
        const bridge = window.xfwMixmageLink;
        if (!bridge) { console.warn('[XCaster] Mixmage link bridge missing'); return null; }
        if (!_mixmageModule) {
            const url = URL.createObjectURL(new Blob([_MIXMAGE_WORKLET_SRC], { type: 'application/javascript' }));
            _mixmageModule = ctx.audioWorklet.addModule(url).catch((err) => { _mixmageModule = null; throw err; });
        }
        await _mixmageModule;
        const node = new AudioWorkletNode(ctx, 'xcaster-mixmage', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        bridge.open(
            (data, rate, channels) => node.port.postMessage({ data, rate, channels }, [data.buffer]),
            (state) => { mixmageState = state; console.info('[XCaster] Mixmage link', state); populateInputs().catch(() => {}); },
        );
        mixmageNode = node;
        return node;
    }

    function mixmageLinkClose() {
        try { window.xfwMixmageLink && window.xfwMixmageLink.close(); } catch {}
        if (mixmageNode) { try { mixmageNode.disconnect(); } catch {} mixmageNode = null; }
        mixmageState = 'waiting';
    }

    let _pitchWorkletURL = null;
    let _pitchWorkletPromise = null;
    let _pitchWorkletLoaded = false;
    let pitchNode = null;

    function ensurePitchWorklet(ctx) {
        if (!_pitchWorkletURL) {
            try {
                const blob = new Blob([_PITCH_WORKLET_SRC], { type: 'application/javascript' });
                _pitchWorkletURL = URL.createObjectURL(blob);
            } catch (e) { return Promise.reject(e); }
        }
        if (!_pitchWorkletPromise) {
            _pitchWorkletPromise = ctx.audioWorklet.addModule(_pitchWorkletURL)
                .then(() => {
                    _pitchWorkletLoaded = true;
                    console.info('[XCaster] pitch worklet loaded');
                    // If autotune is enabled and graph was already built, rebuild now.
                    if (settings.autotuneEnabled && processedDest) {
                        buildGraph();
                        replaceTracksOnActivePCs();
                    }
                })
                .catch(err => {
                    console.warn('[XCaster] pitch worklet failed', err);
                    _pitchWorkletPromise = null;
                    _pitchWorkletURL = null;
                });
        }
        return _pitchWorkletPromise;
    }

    function updatePitchNode() {
        if (!pitchNode) return;
        const semitones = settings.pitchShiftSemitones || 0;
        pitchNode.port.postMessage({
            ratio:    settings.autotuneAuto ? 1.0 : Math.pow(2, semitones / 12),
            enable:   settings.autotuneEnabled,
            auto:     settings.autotuneAuto,
            key:      settings.autotuneKey || 0,
            scale:    settings.autotuneAuto ? _AUTOTUNE_SCALES.chromatic : undefined,
            strength: settings.autotuneStrength || 1.0,
        });
    }

    const _AUTOTUNE_SCALES = {
        chromatic: [0,1,2,3,4,5,6,7,8,9,10,11],
        major:     [0,2,4,5,7,9,11],
        minor:     [0,2,3,5,7,8,10],
        pentatonic:[0,2,4,7,9],
    };
    const _NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

    // Remember the sink each context is already on. This used to call setSinkId
    // unconditionally, and applySinkToAllContexts() runs it across EVERY
    // AudioContext the page has made — including x.com's own, because we patch
    // the AudioContext constructor to track them all. The sink scan fires every
    // 2s once the mixer has been opened, so X's Space audio context was being
    // told to re-route its output twice a minute forever.
    //
    // setSinkId is not a no-op when the value is unchanged: it tears down and
    // re-establishes the context's output. Doing that repeatedly to the context
    // X plays a Space through interrupts playback, and X responds by rebuilding
    // the Space player — which is the window collapsing and reappearing, and
    // occasionally dropping out of the Space altogether.
    const _ctxSink = new WeakMap(); // AudioContext -> sinkId last applied to it

    function applySinkToAudioContext(ctx) {
        if (!ctx) return;
        const id = currentSinkId();
        const prev = _ctxSink.get(ctx);
        if (prev === id) return; // already routed there
        // A context we have never touched is already on the system default.
        // Leave it alone, exactly as a browser would, until a device is chosen.
        if (prev === undefined && id === 'default') return;
        // Prefer AudioContext.setSinkId (Chromium 110+); fall back silently.
        if (typeof ctx.setSinkId === 'function') {
            _ctxSink.set(ctx, id);
            try { window.__xfwLogSink && window.__xfwLogSink('page AudioContext', id); } catch { /* ignore */ }
            try {
                const arg = id === 'default' ? '' : id;
                Promise.resolve(ctx.setSinkId(arg)).catch(err => {
                    _ctxSink.delete(ctx); // let a transient failure be retried
                    console.warn('[XCaster] AudioContext.setSinkId failed', err);
                });
            } catch (err) {
                _ctxSink.delete(ctx);
                console.warn('[XCaster] AudioContext.setSinkId threw', err);
            }
        }
    }

    function applySinkToAllContexts() {
        for (const ctx of __xfwContexts) applySinkToAudioContext(ctx);
    }

    // Save the native constructor BEFORE our patch wraps it.
    // xOutputCtx must be created with this so we fully control setSinkId timing.
    const _NativeAudioContext = window.AudioContext || window.webkitAudioContext;

    // Save the native RTCPeerConnection BEFORE we patch it below.
    // xcast relay peer connections must use this so they are never added to
    // __xfwPCs and never trigger replaceTracksOnActivePCs (which would call
    // replaceTrack on X Spaces' live sender and cause an audible cut).
    const RealPC = window.RTCPeerConnection;

    // Patch AudioContext so any context the page or our overlay creates is
    // routed to the selected output device. Without this, WebRTC remote
    // audio paths that go through ctx.destination land on system default
    // regardless of any <audio> element's setSinkId — that's the leak that
    // lets your aux/mic pick up X's incoming Space audio.
    (function patchAudioContext() {
        const RealAC = window.AudioContext || window.webkitAudioContext;
        if (!RealAC) return;

        function wrap(Original) {
            function Patched(...args) {
                const c = new Original(...args);
                __xfwContexts.add(c);
                applySinkToAudioContext(c);
                if (typeof c.addEventListener === 'function') {
                    c.addEventListener('statechange', () => {
                        if (c.state === 'closed') __xfwContexts.delete(c);
                    });
                }
                return c;
            }
            Patched.prototype = Original.prototype;
            return Patched;
        }
        if (window.AudioContext) window.AudioContext = wrap(window.AudioContext);
        if (window.webkitAudioContext) window.webkitAudioContext = wrap(window.webkitAudioContext);
    })();

    function ensureAudioContext() {
        if (!audioCtx) {
            // 'playback' uses a larger buffer than 'interactive', which keeps
            // audio glitch-free when the renderer is briefly throttled (window
            // minimized/occluded). The added ~20ms latency is invisible for X.
            audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
            // Now there is an audio graph worth keeping scheduled when occluded.
            setTimeout(maybeStartWorkerKeepalive, 0);
            // Auto-resume whenever Chromium suspends the context (focus loss,
            // device switch, OS audio session change, etc.)
            audioCtx.addEventListener('statechange', () => {
                if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
            });
            // Silent keepalive: a zero-gain ConstantSourceNode keeps the Chromium
            // audio rendering thread scheduled even when the window is minimized.
            // Without it, background CPU throttling starves the DSP callbacks.
            installAudioKeepalive(audioCtx);
            // Pre-load the pitch worklet so it is ready when autotune is first enabled.
            ensurePitchWorklet(audioCtx).catch(() => {});
        }
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        return audioCtx;
    }

    function installAudioKeepalive(ctx) {
        try {
            const src = ctx.createConstantSource();
            const silence = ctx.createGain();
            silence.gain.value = 0;
            src.connect(silence);
            silence.connect(ctx.destination);
            src.start();
        } catch { /* not critical */ }
    }

    async function acquireDevice(deviceId, captureOpts) {
        // Raw capture for any input. captureOpts overrides per-channel toggles.
        const audioConstraints = {
            autoGainControl: !!(captureOpts && captureOpts.autoGainControl),
            noiseSuppression: !!(captureOpts && captureOpts.noiseSuppression),
            echoCancellation: !!(captureOpts && captureOpts.echoCancellation),
        };
        if (deviceId && deviceId !== 'default') {
            audioConstraints.deviceId = { exact: deviceId };
        }
        return __xfwOriginalGUM.call(navigator.mediaDevices, { audio: audioConstraints });
    }

    function buildGraph() {
        const ctx = ensureAudioContext();
        // Always build — even with zero sources we need processedDest.stream so
        // the WebRTC relay has a live (possibly silent) track ready for X before
        // the user opens the mixer or adds any sources.

        // Tear down existing wiring on every node we touch.
        try { micSrcNode && micSrcNode.disconnect(); } catch {}
        try { auxSrcNode && auxSrcNode.disconnect(); } catch {}
        try { aux2SrcNode && aux2SrcNode.disconnect(); } catch {}
        for (const n of xcastSrcNodes) { try { n.disconnect(); } catch {} }
        try { micGainNode && micGainNode.disconnect(); } catch {}
        try { auxGainNode && auxGainNode.disconnect(); } catch {}
        try { aux2GainNode && aux2GainNode.disconnect(); } catch {}
        try { xcastGainNode && xcastGainNode.disconnect(); } catch {}
        try { micMixSend && micMixSend.disconnect(); } catch {}
        try { auxMixSend && auxMixSend.disconnect(); } catch {}
        try { aux2MixSend && aux2MixSend.disconnect(); } catch {}
        try { xcastMixSend && xcastMixSend.disconnect(); } catch {}
        try { micMonitorGain && micMonitorGain.disconnect(); } catch {}
        try { auxMonitorGain && auxMonitorGain.disconnect(); } catch {}
        try { aux2MonitorGain && aux2MonitorGain.disconnect(); } catch {}
        try { xcastMonitorGain && xcastMonitorGain.disconnect(); } catch {}
        try { mixBus && mixBus.disconnect(); } catch {}

        // Per-channel input gains (with mute) and meters.
        micGainNode = ctx.createGain();
        micGainNode.gain.value = settings.micMuted ? 0 : dbToLin(settings.micGainDb);
        auxGainNode = ctx.createGain();
        auxGainNode.gain.value = settings.auxMuted ? 0 : dbToLin(settings.auxGainDb);
        aux2GainNode = ctx.createGain();
        aux2GainNode.gain.value = settings.aux2Muted ? 0 : dbToLin(settings.aux2GainDb);
        xcastGainNode = ctx.createGain();
        xcastGainNode.gain.value = settings.xcastMuted ? 0 : dbToLin(settings.xcastGainDb);
        micAnalyser = ctx.createAnalyser(); micAnalyser.fftSize = 1024;
        auxAnalyser = ctx.createAnalyser(); auxAnalyser.fftSize = 1024;
        aux2Analyser = ctx.createAnalyser(); aux2Analyser.fftSize = 1024;
        xcastAnalyser = ctx.createAnalyser(); xcastAnalyser.fftSize = 1024;

        // Summing bus where all channels meet before the DSP chain.
        mixBus = ctx.createGain();
        mixBus.gain.value = 1;

        // Headset monitor bus — separate destination so we can hear channels
        // in our headphones without sending the monitor mix back to X.
        monitorDest = ctx.createMediaStreamDestination();
        // Mix-send gains: when cue is ON, this gain is 0 — channel is heard in
        // monitor only and never reaches the broadcast mix.
        micMixSend = ctx.createGain();
        micMixSend.gain.value = settings.micCue ? 0 : 1;
        auxMixSend = ctx.createGain();
        auxMixSend.gain.value = settings.auxCue ? 0 : 1;
        aux2MixSend = ctx.createGain();
        aux2MixSend.gain.value = settings.aux2Cue ? 0 : 1;
        xcastMixSend = ctx.createGain();
        xcastMixSend.gain.value = settings.xcastCue ? 0 : 1;
        micMonitorGain = ctx.createGain();
        micMonitorGain.gain.value = (settings.micMonitor || settings.micCue) ? 1 : 0;
        auxMonitorGain = ctx.createGain();
        auxMonitorGain.gain.value = (settings.auxMonitor || settings.auxCue) ? 1 : 0;
        aux2MonitorGain = ctx.createGain();
        aux2MonitorGain.gain.value = (settings.aux2Monitor || settings.aux2Cue) ? 1 : 0;
        xcastMonitorGain = ctx.createGain();
        xcastMonitorGain.gain.value = (settings.xcastMonitor || settings.xcastCue) ? 1 : 0;
        micMixSend.connect(mixBus);
        auxMixSend.connect(mixBus);
        aux2MixSend.connect(mixBus);
        xcastMixSend.connect(mixBus);
        micMonitorGain.connect(monitorDest);
        auxMonitorGain.connect(monitorDest);
        aux2MonitorGain.connect(monitorDest);
        xcastMonitorGain.connect(monitorDest);

        // Pitch / autotune node — inserted between mic source and mic gain.
        if (pitchNode) { try { pitchNode.disconnect(); } catch {} pitchNode = null; }
        if (settings.autotuneEnabled && _pitchWorkletLoaded) {
            try {
                pitchNode = new AudioWorkletNode(ctx, 'xcaster-pitch', {
                    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
                });
                updatePitchNode();
            } catch (e) {
                console.warn('[XCaster] pitch node create failed', e);
                pitchNode = null;
            }
        }

        if (micSrcNode) {
            if (pitchNode) {
                micSrcNode.connect(pitchNode);
                pitchNode.connect(micGainNode);
            } else {
                micSrcNode.connect(micGainNode);
            }
            micSrcNode.connect(micAnalyser);
            micGainNode.connect(micMixSend);
            micGainNode.connect(micMonitorGain);
        }
        if (auxSrcNode) {
            auxSrcNode.connect(auxGainNode);
            auxSrcNode.connect(auxAnalyser);
            auxGainNode.connect(auxMixSend);
            auxGainNode.connect(auxMonitorGain);
        }
        if (aux2SrcNode) {
            aux2SrcNode.connect(aux2GainNode);
            aux2SrcNode.connect(aux2Analyser);
            aux2GainNode.connect(aux2MixSend);
            aux2GainNode.connect(aux2MonitorGain);
        }
        if (xcastSrcNodes.length) {
            // Pre-mix all tab captures into one bus before the channel gain.
            const xcastPreMix = audioCtx.createGain();
            xcastPreMix.gain.value = 1;
            for (const src of xcastSrcNodes) src.connect(xcastPreMix);
            xcastPreMix.connect(xcastGainNode);
            xcastPreMix.connect(xcastAnalyser);
            xcastGainNode.connect(xcastMixSend);
            xcastGainNode.connect(xcastMonitorGain);
        }

        // High-pass filter — kills rumble, AC hum harmonics, breath thumps.
        hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = settings.hpfHz;
        hpf.Q.value = 0.707;

        // 3-band EQ. Low = shelf @120, Mid = peaking @1k, High = shelf @8k.
        eqLow = ctx.createBiquadFilter();
        eqLow.type = 'lowshelf';
        eqLow.frequency.value = 120;
        eqLow.gain.value = settings.eqLowDb;

        eqMid = ctx.createBiquadFilter();
        eqMid.type = 'peaking';
        eqMid.frequency.value = 1000;
        eqMid.Q.value = 0.9;
        eqMid.gain.value = settings.eqMidDb;

        eqHigh = ctx.createBiquadFilter();
        eqHigh.type = 'highshelf';
        eqHigh.frequency.value = 8000;
        eqHigh.gain.value = settings.eqHighDb;

        // Main compressor (musical, voice-friendly).
        comp = ctx.createDynamicsCompressor();
        comp.threshold.value = settings.compThresholdDb;
        comp.ratio.value = settings.compRatio;
        comp.attack.value = settings.compAttackMs / 1000;
        comp.release.value = settings.compReleaseMs / 1000;
        comp.knee.value = settings.compKneeDb;

        // Brick-wall limiter — ratio 20:1, fast attack, short release.
        limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = settings.limThresholdDb;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = settings.limReleaseMs / 1000;
        limiter.knee.value = 0;

        // Output makeup gain.
        makeup = ctx.createGain();
        makeup.gain.value = dbToLin(settings.outputGainDb);

        // Analysers for meters.
        inputAnalyser = ctx.createAnalyser(); inputAnalyser.fftSize = 1024;
        outputAnalyser = ctx.createAnalyser(); outputAnalyser.fftSize = 1024;

        // Destination producing the processed MediaStream we hand to X.
        processedDest = ctx.createMediaStreamDestination();

        if (settings.bypass) {
            mixBus.connect(inputAnalyser);
            mixBus.connect(outputAnalyser);
            mixBus.connect(processedDest);
        } else {
            mixBus.connect(inputAnalyser);
            mixBus
                .connect(hpf)
                .connect(eqLow)
                .connect(eqMid)
                .connect(eqHigh)
                .connect(comp)
                .connect(limiter)
                .connect(makeup);
            makeup.connect(outputAnalyser);
            makeup.connect(processedDest);
        }

        processedStream = processedDest.stream;

        // Pipe the monitor MediaStream directly into xOutputCtx so it plays out
        // the user's selected output device. Done async after ensureXOutputCtx
        // has set the sink, so first sample lands on the right device.
        attachMonitorToOutput(monitorDest.stream);
        // Route the fully processed mix to the broadcast output device (virtual cable).
        // Always on — independent of per-channel monitor toggles and cue state.
        attachBroadcastToOutput(processedDest.stream);
    }

    let monitorSrcNode = null; // node inside xOutputCtx
    async function attachMonitorToOutput(stream) {
        try {
            const ctx = await ensureXOutputCtx();
            if (monitorSrcNode) { try { monitorSrcNode.disconnect(); } catch {} }
            monitorSrcNode = ctx.createMediaStreamSource(stream);
            monitorSrcNode.connect(ctx.destination);
            console.info('[XCaster] monitor bus attached to output device');
        } catch (err) {
            console.warn('[XCaster] attachMonitorToOutput failed', err);
        }
    }

    // Broadcast out — routes the fully processed mix to a separate device
    // (e.g. virtual cable input) at all times, independent of monitor toggles.
    // X Spaces receives this via CABLE Output selected as the mic in X's UI.
    async function ensureXBroadcastCtx() {
        const id = settings.broadcastDeviceId;
        if (!id || id === 'none') return null;
        if (!xBroadcastCtx || xBroadcastCtx.state === 'closed') {
            xBroadcastCtx = new _NativeAudioContext({ latencyHint: 'playback' });
            xBroadcastCtxSink = null;
        }
        if (xBroadcastCtx.state === 'suspended') await xBroadcastCtx.resume().catch(() => {});
        if (id !== xBroadcastCtxSink && typeof xBroadcastCtx.setSinkId === 'function') {
            try {
                await xBroadcastCtx.setSinkId(id === 'default' ? '' : id);
                xBroadcastCtxSink = id;
            } catch (err) {
                console.warn('[XCaster] xBroadcastCtx.setSinkId failed', err);
            }
        }
        return xBroadcastCtx;
    }

    async function attachBroadcastToOutput(stream) {
        if (!stream) return;
        try {
            const ctx = await ensureXBroadcastCtx();
            if (!ctx) return; // no broadcast device selected
            if (broadcastSrcNode) { try { broadcastSrcNode.disconnect(); } catch {} }
            broadcastSrcNode = ctx.createMediaStreamSource(stream);
            broadcastSrcNode.connect(ctx.destination);
            console.info('[XCaster] broadcast mix attached to broadcast device');
        } catch (err) {
            console.warn('[XCaster] attachBroadcastToOutput failed', err);
        }
    }

    function applyMixerLive() {
        // Mic mute is a CHANNEL mute: it zeroes the mic channel gain only.
        // It must NOT touch the WebRTC sender track — that track carries the
        // whole mix (mic + aux 1 + aux 2 + xCaster), so disabling it
        // here would silence every channel instead of just the mic.
        // Muting the whole outgoing feed is X's own in-Space mic button; see
        // setXBroadcastMuted() / bridgeXMuteTrack().
        if (micGainNode) micGainNode.gain.value = settings.micMuted ? 0 : dbToLin(settings.micGainDb);
        if (auxGainNode) auxGainNode.gain.value = settings.auxMuted ? 0 : dbToLin(settings.auxGainDb);
        if (aux2GainNode) aux2GainNode.gain.value = settings.aux2Muted ? 0 : dbToLin(settings.aux2GainDb);
        if (xcastGainNode) xcastGainNode.gain.value = settings.xcastMuted ? 0 : dbToLin(settings.xcastGainDb);
        if (micMixSend) micMixSend.gain.value = settings.micCue ? 0 : 1;
        if (auxMixSend) auxMixSend.gain.value = settings.auxCue ? 0 : 1;
        if (aux2MixSend) aux2MixSend.gain.value = settings.aux2Cue ? 0 : 1;
        if (xcastMixSend) xcastMixSend.gain.value = settings.xcastCue ? 0 : 1;
        // Cue forces monitor on so you can hear the cued channel.
        if (micMonitorGain) micMonitorGain.gain.value = (settings.micMonitor || settings.micCue) ? 1 : 0;
        if (auxMonitorGain) auxMonitorGain.gain.value = (settings.auxMonitor || settings.auxCue) ? 1 : 0;
        if (aux2MonitorGain) aux2MonitorGain.gain.value = (settings.aux2Monitor || settings.aux2Cue) ? 1 : 0;
        if (xcastMonitorGain) xcastMonitorGain.gain.value = (settings.xcastMonitor || settings.xcastCue) ? 1 : 0;
    }

    function applySettingsLive() {
        if (!audioCtx) return;
        if (hpf) hpf.frequency.value = settings.hpfHz;
        if (eqLow) eqLow.gain.value = settings.eqLowDb;
        if (eqMid) eqMid.gain.value = settings.eqMidDb;
        if (eqHigh) eqHigh.gain.value = settings.eqHighDb;
        if (comp) {
            comp.threshold.value = settings.compThresholdDb;
            comp.ratio.value = settings.compRatio;
            comp.attack.value = settings.compAttackMs / 1000;
            comp.release.value = settings.compReleaseMs / 1000;
            comp.knee.value = settings.compKneeDb;
        }
        if (limiter) {
            limiter.threshold.value = settings.limThresholdDb;
            limiter.release.value = settings.limReleaseMs / 1000;
        }
        if (makeup) makeup.gain.value = dbToLin(settings.outputGainDb);
    }

    function dbToLin(db) { return Math.pow(10, db / 20); }

    // How long (ms) to wait after a track goes muted before triggering a
    // rebuild. A short silence is normal during device handoff; only rebuild
    // if it persists, which means the OS revoked access or the device vanished.
    const MUTE_GRACE_MS = 2000;

    // Attach mute/ended listeners to every audio track in a stream so that
    // when Windows grabs the device exclusively (another app, audio session
    // change, etc.) and the track goes muted, we auto-recover without the
    // user needing to toggle the device selector.
    function watchStream(stream, rebuildFn) {
        if (!stream) return;
        let pending = false;
        for (const track of stream.getAudioTracks()) {
            let muteTimer = null;
            track.addEventListener('mute', () => {
                if (pending) return;
                muteTimer = setTimeout(() => {
                    muteTimer = null;
                    if (!pending && (track.muted || track.readyState === 'ended')) {
                        pending = true;
                        Promise.resolve(rebuildFn()).finally(() => { pending = false; });
                    }
                }, MUTE_GRACE_MS);
            });
            track.addEventListener('unmute', () => {
                clearTimeout(muteTimer);
                muteTimer = null;
            });
            track.addEventListener('ended', () => {
                clearTimeout(muteTimer);
                muteTimer = null;
                if (!pending) {
                    pending = true;
                    Promise.resolve(rebuildFn()).finally(() => { pending = false; });
                }
            });
        }
    }

    async function ensureProcessedStream() {
        const ctx = ensureAudioContext();
        // Await resume so the graph isn't built on a suspended context.
        // This is safe here because getUserMedia is always triggered by a
        // user gesture (joining a Space), which allows AudioContext.resume().
        if (ctx.state === 'suspended') {
            try { await ctx.resume(); } catch {}
        }
        if (!micRawStream) {
            try { micRawStream = await acquireDevice(settings.inputDeviceId, {
                autoGainControl: settings.micAutoGainControl,
                noiseSuppression: settings.micNoiseSuppression,
                echoCancellation: settings.micEchoCancellation,
            }); }
            catch (err) { console.warn('[XCaster] mic acquire failed', err); }
        }
        if (micRawStream && !micSrcNode) {
            micSrcNode = audioCtx.createMediaStreamSource(micRawStream);
            watchStream(micRawStream, () => rebuildMic());
        }
        if (settings.auxDeviceId === 'mixmage') {
            if (!auxSrcNode) {
                try { auxSrcNode = await mixmageLinkNode(audioCtx); }
                catch (err) { console.warn('[XCaster] Mixmage link failed', err); }
            }
        } else if (settings.auxDeviceId && settings.auxDeviceId !== 'none' && !auxRawStream) {
            try { auxRawStream = await acquireDevice(settings.auxDeviceId, {
                autoGainControl: settings.auxAutoGainControl,
                noiseSuppression: settings.auxNoiseSuppression,
                echoCancellation: settings.auxEchoCancellation,
            }); }
            catch (err) { console.warn('[XCaster] aux acquire failed', err); }
        }
        if (auxRawStream && !auxSrcNode) {
            auxSrcNode = audioCtx.createMediaStreamSource(auxRawStream);
            watchStream(auxRawStream, () => rebuildAux());
        }
        if (settings.aux2DeviceId && settings.aux2DeviceId !== 'none' && !aux2RawStream) {
            try { aux2RawStream = await acquireDevice(settings.aux2DeviceId, {
                autoGainControl: settings.aux2AutoGainControl,
                noiseSuppression: settings.aux2NoiseSuppression,
                echoCancellation: settings.aux2EchoCancellation,
            }); }
            catch (err) { console.warn('[XCaster] aux2 acquire failed', err); }
        }
        if (aux2RawStream && !aux2SrcNode) {
            aux2SrcNode = audioCtx.createMediaStreamSource(aux2RawStream);
            watchStream(aux2RawStream, () => rebuildAux2());
        }
        buildGraph();
        return processedStream;
    }

    async function rebuildMic() {
        try { if (micRawStream) micRawStream.getTracks().forEach(t => t.stop()); } catch {}
        micRawStream = null; micSrcNode = null;
        await ensureProcessedStream();
        replaceTracksOnActivePCs();
    }
    async function rebuildAux() {
        try { if (auxRawStream) auxRawStream.getTracks().forEach(t => t.stop()); } catch {}
        auxRawStream = null; auxSrcNode = null;
        if (settings.auxDeviceId !== 'mixmage') mixmageLinkClose();
        if (!settings.auxDeviceId || settings.auxDeviceId === 'none') {
            buildGraph(); replaceTracksOnActivePCs(); return;
        }
        await ensureProcessedStream();
        replaceTracksOnActivePCs();
    }
    async function rebuildAux2() {
        try { if (aux2RawStream) aux2RawStream.getTracks().forEach(t => t.stop()); } catch {}
        aux2RawStream = null; aux2SrcNode = null;
        if (!settings.aux2DeviceId || settings.aux2DeviceId === 'none') {
            buildGraph(); replaceTracksOnActivePCs(); return;
        }
        await ensureProcessedStream();
        replaceTracksOnActivePCs();
    }

    // ── xCaster channel ────────────────────────────────────────────────────
    // Captures audio from every tab via getDisplayMedia (one call per tab).
    // suppressLocalAudioPlayback stops the tab from playing to system audio,
    // so the virtual cable / Aux1 never see the tab's audio.
    // All tab streams are pre-mixed into the xCaster channel gain/DSP chain.

    async function requestXcastDisplayStream() {
        try {
            return await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: {
                    suppressLocalAudioPlayback: true,
                    autoGainControl: false,
                    noiseSuppression: false,
                    echoCancellation: false,
                },
            });
        } catch (err) {
            console.warn('[XCaster] suppress-local capture failed, retrying', err);
            return navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        }
    }

    async function captureTab(wcId) {
        if (_capturedWcIds.has(wcId)) return; // already captured
        _capturedWcIds.add(wcId);
        const ctx = ensureAudioContext();
        // Tell main.js which tab to resolve this specific getDisplayMedia call with.
        window.__xcNextCaptureWcId = wcId;
        try {
            const stream = await requestXcastDisplayStream();
            for (const t of stream.getVideoTracks()) { try { t.stop(); } catch {} }
            const audioTracks = stream.getAudioTracks();
            if (!audioTracks.length) { _capturedWcIds.delete(wcId); return; }
            const rawStream = new MediaStream(audioTracks);
            const srcNode = ctx.createMediaStreamSource(rawStream);
            xcastRawStreams.push(rawStream);
            xcastSrcNodes.push(srcNode);
            audioTracks[0].addEventListener('ended', () => {
                _capturedWcIds.delete(wcId);
                const i = xcastSrcNodes.indexOf(srcNode);
                if (i !== -1) {
                    try { srcNode.disconnect(); } catch {}
                    try { rawStream.getTracks().forEach(t => t.stop()); } catch {}
                    xcastSrcNodes.splice(i, 1);
                    xcastRawStreams.splice(i, 1);
                }
                settings.xcastEnabled = xcastSrcNodes.length > 0;
                settings.xcastSourceLabel = xcastSrcNodes.length > 0 ? xcastSrcNodes.length + ' tab(s)' : '';
                saveSettings(settings);
                buildGraph();
                replaceTracksOnActivePCs();
                paintXcastStatus();
            });
        } catch (err) {
            _capturedWcIds.delete(wcId);
            console.warn('[XCaster] captureTab failed', wcId, err);
        } finally {
            window.__xcNextCaptureWcId = null;
        }
    }

    async function startXcast() {
        ensureAudioContext();
        // Stop all existing captures.
        for (const s of xcastRawStreams) { try { s.getTracks().forEach(t => t.stop()); } catch {} }
        for (const n of xcastSrcNodes) { try { n.disconnect(); } catch {} }
        xcastRawStreams = []; xcastSrcNodes = []; _capturedWcIds.clear();

        // Ensure mic/aux DSP chain is ready before wiring xcast into it.
        await ensureProcessedStream();

        const allTabs = Array.isArray(window.__xcAllTabWcIds) ? [...window.__xcAllTabWcIds] : [];
        for (const wcId of allTabs) await captureTab(wcId);

        settings.xcastEnabled = xcastSrcNodes.length > 0;
        settings.xcastSourceLabel = xcastSrcNodes.length > 0 ? xcastSrcNodes.length + ' tab(s)' : '';
        saveSettings(settings);
        buildGraph();
        replaceTracksOnActivePCs();
        paintXcastStatus();
    }

    // Called by shell.js when the tab list changes (new tabs loaded).
    window.__xcTabsUpdated = async (allWcIds) => {
        if (!Array.isArray(allWcIds)) return;
        let added = false;
        for (const wcId of allWcIds) {
            if (!_capturedWcIds.has(wcId)) {
                await captureTab(wcId);
                added = true;
            }
        }
        if (added) {
            settings.xcastEnabled = xcastSrcNodes.length > 0;
            settings.xcastSourceLabel = xcastSrcNodes.length > 0 ? xcastSrcNodes.length + ' tab(s)' : '';
            saveSettings(settings);
            buildGraph();
            replaceTracksOnActivePCs();
            paintXcastStatus();
        }
    };

    function stopXcast() {
        for (const s of xcastRawStreams) { try { s.getTracks().forEach(t => t.stop()); } catch {} }
        for (const n of xcastSrcNodes) { try { n.disconnect(); } catch {} }
        xcastRawStreams = []; xcastSrcNodes = []; _capturedWcIds.clear();
        settings.xcastEnabled = false;
        settings.xcastSourceLabel = '';
        saveSettings(settings);
        buildGraph();
        replaceTracksOnActivePCs();
        paintXcastStatus();
    }

    function paintXcastStatus() {
        const status = document.getElementById('xfw-xcast-status');
        if (!status) return;
        if (settings.xcastEnabled) {
            const n = xcastSrcNodes.length;
            status.textContent = '\u25CF Capturing ' + n + ' tab' + (n !== 1 ? 's' : '');
            status.className = 'xfw-spk-status xfw-spk-ok';
        } else {
            status.textContent = 'No tabs captured. Open a tab to start.';
            status.className = 'xfw-spk-status';
        }
    }

    async function rebuildAfterDeviceChange() {
        // Settings are in this context's own localStorage — no IPC sync needed.
        try { if (micRawStream) micRawStream.getTracks().forEach(t => t.stop()); } catch {}
        try { if (auxRawStream) auxRawStream.getTracks().forEach(t => t.stop()); } catch {}
        try { if (aux2RawStream) aux2RawStream.getTracks().forEach(t => t.stop()); } catch {}
        micRawStream = null; micSrcNode = null;
        auxRawStream = null; auxSrcNode = null;
        aux2RawStream = null; aux2SrcNode = null;
        processedStream = null;
        await ensureProcessedStream();
        replaceTracksOnActivePCs();
    }

    // More robust version: find opus PT and set/replace its fmtp line entirely.
    function patchOpusSdp(sdp) {
        const ptMatch = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
        if (!ptMatch) return sdp;
        const pt = ptMatch[1];
        const fmtp = `a=fmtp:${pt} minptime=10;useinbandfec=0;usedtx=0;stereo=1;sprop-stereo=1;maxaveragebitrate=510000;cbr=1`;
        // Remove any existing fmtp for this PT, then insert after rtpmap line.
        let out = sdp.replace(new RegExp(`a=fmtp:${pt} [^\r\n]+[\r\n]+`, 'g'), '');
        out = out.replace(new RegExp(`(a=rtpmap:${pt} opus[^\r\n]+[\r\n])`), `$1${fmtp}\r\n`);
        return out;
    }

    const _broadcastPCs = {};
    // Expose current settings to webview so it can mirror our device selection.
    window.__xcGetSettings = () => JSON.stringify(settings);

    // Creates a relay carrying ONLY the xCaster tab-capture mix.
    // Webview uses this as its xcast source node — mic/aux are captured directly
    // in the webview context (one Opus encode, same as v0.5.0).
    window.__xcCreateXcastOffer = async () => {
        try {
            if (!xcastSrcNodes.length) return { empty: true };
            const ctx = ensureAudioContext();
            const xcastOnlyDest = ctx.createMediaStreamDestination();
            const premix = ctx.createGain();
            premix.connect(xcastOnlyDest);
            for (const node of xcastSrcNodes) { try { node.connect(premix); } catch {} }
            const pc = new RealPC({ iceServers: [] }); // unpatched — keep out of __xfwPCs
            const id = 'xc_' + Date.now() + '_' + Math.random().toString(36).slice(2);
            _broadcastPCs[id] = pc;
            for (const t of xcastOnlyDest.stream.getAudioTracks()) pc.addTrack(t);
            const offerSdp = await new Promise((resolve) => {
                let settled = false;
                const finish = () => { if (!settled) { settled = true; resolve(pc.localDescription?.sdp || null); } };
                pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') finish(); };
                pc.createOffer().then(o => {
                    const patched = { type: o.type, sdp: patchOpusSdp(o.sdp) };
                    return pc.setLocalDescription(patched);
                });
                setTimeout(finish, 3000);
            });
            if (!offerSdp) { delete _broadcastPCs[id]; return null; }
            return { id, sdp: offerSdp };
        } catch (err) {
            console.warn('[XCaster] createXcastOffer failed', err);
            return null;
        }
    };

    // ---------- X Space mute bridge ----------------------------------------
    // X's in-Space mic button mutes by flipping `enabled` on the audio track it
    // was handed by getUserMedia. We hand X a *clone* of our processed mix, and
    // swap in fresh clones on every device change / graph rebuild, so the object
    // X holds drifts away from the one the RTCRtpSender is actually sending —
    // flipping it did nothing at all.
    //
    // Fix: intercept `enabled` on every track we give X (the gUM return value and
    // each replaceTrack clone) and translate it into a broadcast master mute. The
    // gate is applied to the sender tracks, so it silences what X receives while
    // leaving the headset monitor and the broadcast-out device alone.
    let xBroadcastMuted = false;
    const _TRACK_ENABLED_DESC =
        Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'enabled');

    function _setTrackEnabledRaw(track, value) {
        try {
            if (_TRACK_ENABLED_DESC && _TRACK_ENABLED_DESC.set) _TRACK_ENABLED_DESC.set.call(track, value);
            else track.enabled = value;
        } catch { /* ignore */ }
    }

    // Wrap `enabled` on a track handed to X so we learn when X mutes/unmutes.
    // Set the track's initial state with _setTrackEnabledRaw BEFORE bridging it,
    // otherwise the seed value is read back as a user mute action.
    function bridgeXMuteTrack(track) {
        if (!track || track.__xfwMuteBridged) return track;
        if (!_TRACK_ENABLED_DESC || !_TRACK_ENABLED_DESC.set) return track;
        track.__xfwMuteBridged = true;
        try {
            Object.defineProperty(track, 'enabled', {
                configurable: true,
                enumerable: false,
                get() { return _TRACK_ENABLED_DESC.get.call(this); },
                set(v) {
                    _TRACK_ENABLED_DESC.set.call(this, v);
                    setXBroadcastMuted(!v);
                },
            });
        } catch { /* ignore */ }
        return track;
    }

    function setXBroadcastMuted(muted) {
        muted = !!muted;
        if (muted === xBroadcastMuted) return;
        xBroadcastMuted = muted;
        applyXBroadcastMute();
        paintXMuteStatus();
        console.info('[XCaster] X Space mic', muted ? 'MUTED' : 'live');
    }

    // Mirror the mute onto every outgoing audio sender. Written through the raw
    // descriptor so bridged tracks don't re-enter setXBroadcastMuted().
    function applyXBroadcastMute() {
        const enabled = !xBroadcastMuted;
        for (const pc of __xfwPCs) {
            try {
                for (const s of pc.getSenders()) {
                    if (s.track && s.track.kind === 'audio') _setTrackEnabledRaw(s.track, enabled);
                }
            } catch { /* ignore */ }
        }
    }

    function paintXMuteStatus() {
        const el = document.getElementById('xfw-xmute-status');
        if (!el) return;
        el.textContent = xBroadcastMuted
            ? 'X Space mic: MUTED — nothing is reaching the Space.'
            : 'X Space mic: live — the full mix is reaching the Space.';
        el.style.color = xBroadcastMuted ? '#f87171' : 'var(--xfw-muted)';
    }

    // ---------- getUserMedia interception ----------------------------------
    // Save originals BEFORE anything else can capture references.
    const md = navigator.mediaDevices;
    const __xfwOriginalGUM = md.getUserMedia.bind(md);
    window.__xfwOriginalGUM = __xfwOriginalGUM;

    md.getUserMedia = async function (constraints) {
        try {
            // v0.5.0: single unified path. Only intercept when audio is requested.
            const wantsAudio = constraints && constraints.audio;
            const wantsVideo = constraints && constraints.video;

            if (!wantsAudio) {
                return __xfwOriginalGUM(constraints);
            }

            const isXDomain = /(?:^|\.)(?:x\.com|twitter\.com)$/.test(location.hostname);
            if (!isXDomain) {
                return __xfwOriginalGUM(constraints);
            }

            await ensureProcessedStream();
            const audioTrack = processedStream.getAudioTracks()[0];
            if (!audioTrack) return __xfwOriginalGUM(constraints);

            // If the page also asked for video, fetch just video from original.
            let videoTracks = [];
            if (wantsVideo) {
                const v = await __xfwOriginalGUM({ video: constraints.video });
                videoTracks = v.getVideoTracks();
            }

            const out = new MediaStream();
            const xTrack = audioTrack.clone();
            _setTrackEnabledRaw(xTrack, !xBroadcastMuted);
            out.addTrack(bridgeXMuteTrack(xTrack));
            for (const t of videoTracks) out.addTrack(t);
            console.info('[XCaster] gUM returned processed stream');
            return out;
        } catch (err) {
            console.warn('[XCaster] gUM error, falling back to raw', err);
            return __xfwOriginalGUM(constraints);
        }
    };

    // Track active peer connections so device-change can swap the sender's track live.
    const __xfwPCs = new Set();
    // RealPC was saved earlier (before patchAudioContext) — no re-declaration needed.
    if (RealPC) {
        window.RTCPeerConnection = function (...args) {
            const pc = new RealPC(...args);
            __xfwPCs.add(pc);
            pc.addEventListener('connectionstatechange', () => {
                if (['closed', 'failed'].includes(pc.connectionState)) __xfwPCs.delete(pc);
                if (pc.connectionState === 'connected') replaceTracksOnActivePCs();
                // Immediate, so switching tabs right after joining a Space does
                // not race the 4s health watchdog and get the view throttled.
                _updateAudioActiveFlag();
            });
            return pc;
        };
        window.RTCPeerConnection.prototype = RealPC.prototype;
    }

    function replaceTracksOnActivePCs() {
        if (!processedStream) return;
        const newTrack = processedStream.getAudioTracks()[0];
        if (!newTrack) return;
        for (const pc of __xfwPCs) {
            try {
                for (const sender of pc.getSenders()) {
                    if (sender.track && sender.track.kind === 'audio') {
                        // Preserve the mute state X or the host applied to the current
                        // track: our own X-Space mute, or a mute X set on this sender.
                        const muted = xBroadcastMuted || !sender.track.enabled;
                        const t = newTrack.clone();
                        // Seed through the raw setter first, then bridge, so seeding
                        // isn't mistaken for X toggling its mic button.
                        _setTrackEnabledRaw(t, !muted);
                        bridgeXMuteTrack(t);
                        // Disable APM so Chrome's AGC doesn't pump the level.
                        t.applyConstraints({ autoGainControl: false, noiseSuppression: false, echoCancellation: false }).catch(() => {});
                        sender.replaceTrack(t);
                    }
                }
            } catch (e) { /* ignore */ }
        }
    }

    // Heal ONLY the senders whose track has actually ended.
    //
    // This used to find one stale sender and then call
    // replaceTracksOnActivePCs(), which swaps the track on EVERY audio sender,
    // healthy ones included. It runs from the 4s health watchdog, so when the
    // stale sender could not be healed the condition stayed true and we
    // re-swapped the host's LIVE publishing track every four seconds forever.
    // replaceTrack() on a live sender makes X rebuild the Space player, which is
    // why only a Space you HOST cycles - a listener has no audio sender for this
    // to touch - and why it survived turning the main-process poll off.
    //
    // So: touch only what is broken, rate-limit it, and give up rather than
    // retry forever, because a sender we cannot heal is not worth disrupting a
    // working broadcast over.
    let _lastSenderHeal = 0;
    let _senderHealAttempts = 0;
    const SENDER_HEAL_COOLDOWN_MS = 15000;
    const SENDER_HEAL_MAX_ATTEMPTS = 3;

    async function healActiveAudioSendersIfNeeded() {
        const stale = [];
        for (const pc of __xfwPCs) {
            try {
                for (const sender of pc.getSenders()) {
                    const track = sender?.track;
                    if (track && track.kind === 'audio' && track.readyState === 'ended') stale.push(sender);
                }
            } catch { /* ignore */ }
        }
        if (!stale.length) { _senderHealAttempts = 0; return false; }

        const now = Date.now();
        if (now - _lastSenderHeal < SENDER_HEAL_COOLDOWN_MS) return false;
        if (_senderHealAttempts >= SENDER_HEAL_MAX_ATTEMPTS) return false; // stop thrashing
        _lastSenderHeal = now;
        _senderHealAttempts++;

        const existing = processedStream?.getAudioTracks?.()[0];
        if (!existing || existing.readyState === 'ended') await ensureProcessedStream();
        const source = processedStream?.getAudioTracks?.()[0];
        if (!source) return false;

        console.warn('[XCaster] healing', stale.length, 'ended audio sender(s) — attempt',
            _senderHealAttempts, 'of', SENDER_HEAL_MAX_ATTEMPTS);
        for (const sender of stale) {
            try {
                const t = source.clone();
                _setTrackEnabledRaw(t, !xBroadcastMuted);
                bridgeXMuteTrack(t);
                t.applyConstraints({ autoGainControl: false, noiseSuppression: false, echoCancellation: false }).catch(() => {});
                await sender.replaceTrack(t);
            } catch (err) {
                console.warn('[XCaster] sender heal failed', err);
            }
        }
        return true;
    }

    // ---------- output (speaker) routing -----------------------------------
    // X Spaces renders remote audio via HTMLMediaElement with srcObject = MediaStream.
    // HTMLMediaElement.setSinkId is unreliable here but AudioContext.setSinkId works
    // (confirmed by test tone). So we tap each element's stream via
    // createMediaStreamSource → route through xOutputCtx whose setSinkId is
    // explicitly AWAITED before any audio flows through it.

    const knownMedia = new WeakSet();
    const _routingInFlight = new WeakSet(); // elements mid-route, see routeXElement
    const xRoutedElements = new WeakMap(); // element → { srcNode, gainNode, stream }

    // Dedicated context for X playback routing. Uses _NativeAudioContext so
    // our patchAudioContext doesn't fire a competing fire-and-forget setSinkId.
    let xOutputCtx = null;
    let xOutputCtxSink = null; // last successfully applied sinkId

    async function ensureXOutputCtx() {
        if (!xOutputCtx || xOutputCtx.state === 'closed') {
            xOutputCtx = new _NativeAudioContext({ latencyHint: 'playback' });
            // A fresh context already plays to the system default, so there is
            // nothing to apply until a device is chosen. recoverXOutput() nulls
            // this to force a re-apply when the endpoint wedges.
            xOutputCtxSink = 'default';
        }
        if (xOutputCtx.state === 'suspended') await xOutputCtx.resume().catch(() => {});
        const id = currentSinkId();
        if (id !== xOutputCtxSink && typeof xOutputCtx.setSinkId === 'function') {
            try {
                await xOutputCtx.setSinkId(id === 'default' ? '' : id);
                xOutputCtxSink = id;
                clearSinkError();
            } catch (err) {
                console.warn('[XCaster] xOutputCtx.setSinkId failed', err);
                notifySinkError(err);
            }
        }
        return xOutputCtx;
    }

    // Route an element's audio through xOutputCtx via createMediaElementSource.
    // Works for BOTH src= (timeline videos, blob URLs) and srcObject= (Spaces WebRTC).
    // createMediaElementSource detaches the element from the default output entirely,
    // so audio only exits via xOutputCtx → selected device.
    // NOTE: createMediaElementSource can only be called ONCE per element (browser
    // restriction), so we cache the source node and never re-create it.
    async function routeXElement(el) {
        if (!el) return;
        // Already routed? Just make sure the sink is current.
        if (xRoutedElements.has(el)) {
            await ensureXOutputCtx();
            return;
        }
        // Claim the element SYNCHRONOUSLY before the first await. registerMedia
        // is driven from six places (the play() patch, the srcObject setter,
        // createElement, the Audio constructor, a MutationObserver and the 2s
        // sink scan), so two calls for the same element could both clear the
        // guard above while the other was still awaiting ensureXOutputCtx() —
        // and the second createMediaElementSource then threw InvalidStateError:
        // "already connected previously to a different MediaElementSourceNode",
        // leaving that element unrouted and silent on the wrong device.
        if (_routingInFlight.has(el)) return;
        _routingInFlight.add(el);
        try {
            const ctx = await ensureXOutputCtx();
            // Guard: createMediaElementSource throws if element was already attached
            // to a different AudioContext. xOutputCtx is the only one we use for
            // routing so this should never happen — but catch defensively.
            const srcNode = ctx.createMediaElementSource(el);
            const gainNode = ctx.createGain();
            gainNode.gain.value = 1;
            srcNode.connect(gainNode);
            gainNode.connect(ctx.destination);
            xRoutedElements.set(el, { srcNode, gainNode });
            console.info('[XCaster] element routed to output device', el.tagName, el.src ? 'src=' : el.srcObject ? 'srcObject' : '(empty)');
        } catch (err) {
            console.warn('[XCaster] routeXElement failed', err, el);
        } finally {
            _routingInFlight.delete(el);
        }
    }

    // No-op kept for compatibility; once createMediaElementSource is called we
    // can't undo it, and we don't need to — the element stays silent on default.
    function unrouteXElement(_el) { /* intentionally empty */ }

    function notifySinkError(err) {
        const el = document.getElementById('xfw-spk-status');
        if (el) {
            el.textContent = `⚠ Routing failed: ${err.message || err}. Audio may be going to the wrong device.`;
            el.className = 'xfw-spk-status xfw-spk-warn';
        }
        const tab = document.querySelector('.xfw-tab[data-pane="spk"]');
        if (tab && !tab.querySelector('.xfw-tab-warn')) {
            const badge = document.createElement('span');
            badge.className = 'xfw-tab-warn';
            badge.title = 'Output routing has errors';
            tab.appendChild(badge);
        }
    }
    function clearSinkError() {
        const el = document.getElementById('xfw-spk-status');
        if (el) { el.textContent = ''; el.className = 'xfw-spk-status'; }
        document.querySelector('.xfw-tab-warn')?.remove();
    }

    function currentSinkId() { return settings.outputDeviceId || 'default'; }

    // Speaker passthrough. On "System default" XCaster leaves X's playback
    // completely alone: no element is captured and no context is re-routed, so
    // the Space player runs exactly as it does in a browser. Playback routing
    // only switches on once a specific output device is chosen.
    //
    // It is sticky for the life of the page. createMediaElementSource() cannot
    // be undone, so after routing has started, going back to "System default"
    // keeps elements on our output context (now pointed at the default device)
    // instead of leaving a mix of captured and uncaptured elements.
    let _outputRoutingOn = false;
    function outputRoutingOn() {
        if (!_outputRoutingOn && currentSinkId() !== 'default') _outputRoutingOn = true;
        return _outputRoutingOn;
    }

    // Fallback setSinkId for elements with no srcObject (static src= audio).
    async function ensureSink(el) {
        if (!el || typeof el.setSinkId !== 'function') return;
        const id = currentSinkId();
        if (el.__xfwSink === id) return;
        try {
            await el.setSinkId(id === 'default' ? '' : id);
            el.__xfwSink = id;
        } catch (err) {
            console.warn('[XCaster] setSinkId fallback failed', err);
        }
    }

    async function testOutputDevice() {
        const statusEl = document.getElementById('xfw-spk-status');
        let ctx;
        try {
            // Use the native constructor (bypass patchAudioContext) so the
            // explicit awaited setSinkId below is the only sink call \u2014 no
            // race with the patch's fire-and-forget setSinkId.
            ctx = new _NativeAudioContext({ latencyHint: 'interactive' });
            if (typeof ctx.setSinkId === 'function') {
                const id = currentSinkId();
                await ctx.setSinkId(id === 'default' ? '' : id);
            }
            // Resume in case autoplay policy left it suspended.
            if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            gain.gain.value = 0.12;
            osc.type = 'sine';
            osc.frequency.value = 880;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.5);
            osc.addEventListener('ended', () => { setTimeout(() => { try { ctx.close(); } catch {} }, 200); });
            if (statusEl) {
                statusEl.textContent = 'Tone sent \u2014 did you hear it from the right device?';
                statusEl.className = 'xfw-spk-status xfw-spk-ok';
            }
            document.querySelector('.xfw-tab-warn')?.remove();
        } catch (err) {
            try { ctx && ctx.close(); } catch {}
            console.warn('[XCaster] test tone failed', err);
            if (statusEl) {
                statusEl.textContent = `⚠ Routing failed: ${err.message || err}`;
                statusEl.className = 'xfw-spk-status xfw-spk-warn';
            }
        }
    }

    function registerMedia(el) {
        if (!el || knownMedia.has(el)) return;
        // System default output: behave as a browser, capture nothing.
        if (!outputRoutingOn()) return;
        // Don't capture an element that has nothing to play yet.
        // createMediaElementSource() permanently binds an element to our
        // AudioContext and detaches it from normal output — and because we hook
        // Document.createElement, we were grabbing every media element X made at
        // the moment of creation, before it had a source. The log is full of
        // "element routed to output device VIDEO (empty)" for exactly that.
        //
        // An element with no source produces no audio, so capturing it buys
        // nothing, while capturing X's throwaway and probe elements is the one
        // thing we do to its player that an ordinary browser does not. Every
        // path that matters calls back here once a source exists — the play()
        // patch (before playback starts), the srcObject setter, the
        // MutationObserver and the 2s sink scan — so nothing escapes routing;
        // it just happens when there is something to route.
        if (!el.src && !el.currentSrc && !el.srcObject) return;
        knownMedia.add(el);
        routeXElement(el);
    }

    // Update output routing on all elements. Awaits sink before re-routing.
    async function applySinkToAll() {
        await ensureXOutputCtx();      // set xOutputCtx sink first, awaited
        applySinkToAllContexts();       // update mic/aux AudioContexts
        document.querySelectorAll('audio, video').forEach(el => {
            registerMedia(el); // routes if not already; ensureXOutputCtx handles sink
        });
    }

    // ---------- incoming (Space playback) watchdog --------------------------
    // The capture side has recovery everywhere: rebuildMic/Aux/Aux2 on ended
    // tracks, healActiveAudioSendersIfNeeded() for stale senders, watchStream()
    // for device handoff. The playback side had none of it — the only check was
    // "resume xOutputCtx if suspended". So if the output context's render thread
    // died (a USB interface re-enumerating mid-Space is the usual cause) or a
    // remote element stalled, incoming Space audio went silent and STAYED silent
    // until you left and rejoined. This restores the symmetry.
    //
    // We cannot rebuild xOutputCtx to recover: createMediaElementSource may be
    // called only ONCE per element, so a fresh context would permanently orphan
    // every element already routed through the old one (see routeXElement). The
    // recovery is therefore resume + a FORCED setSinkId re-apply, which is what
    // un-wedges a stalled sink, plus re-playing elements that paused while still
    // holding a live track.
    let _xOutLastTime = -1;        // xOutputCtx.currentTime at the previous probe
    let _xOutLastAdvance = 0;      // wall clock when that value last changed
    let _xOutLastRecovery = 0;     // wall clock of the last recovery attempt
    const XOUT_STALL_MS = 6000;            // clock frozen this long => render thread dead
    const XOUT_RECOVERY_COOLDOWN_MS = 15000;

    function _hasLiveAudio(el) {
        const so = el && el.srcObject;
        if (!so || typeof so.getAudioTracks !== 'function') return false;
        try {
            return so.getAudioTracks().some(t => t.readyState === 'live' && !t.muted);
        } catch { return false; }
    }

    async function recoverXOutput(reason) {
        const now = Date.now();
        if (now - _xOutLastRecovery < XOUT_RECOVERY_COOLDOWN_MS) return;
        _xOutLastRecovery = now;
        console.warn('[XCaster] incoming-audio watchdog firing:', reason);
        try {
            if (xOutputCtx && xOutputCtx.state !== 'closed') {
                await xOutputCtx.resume().catch(() => {});
                // Re-issue setSinkId even though the device id is unchanged —
                // that is what recovers a wedged output endpoint. ensureXOutputCtx
                // skips the call when id === xOutputCtxSink, so clear it first.
                xOutputCtxSink = null;
            }
            await ensureXOutputCtx();
        } catch (err) {
            console.warn('[XCaster] output context recovery failed', err);
        }
        // Restart any routed element that paused while still holding live audio.
        for (const el of document.querySelectorAll('audio, video')) {
            if (!xRoutedElements.has(el) || !el.paused || !_hasLiveAudio(el)) continue;
            try {
                await el.play();
                console.info('[XCaster] restarted stalled media element', el.tagName);
            } catch (err) {
                console.warn('[XCaster] could not restart stalled element', err);
            }
        }
        _xOutLastTime = -1;              // re-baseline the probe after recovery
        _xOutLastAdvance = Date.now();
    }

    // Liveness probe. A frozen AudioContext clock is a direct signal that the
    // render thread stopped — unlike silence detection it cannot false-positive
    // on a quiet Space where nobody happens to be talking.
    function probeXOutputLiveness() {
        if (!xOutputCtx || xOutputCtx.state === 'closed') return;
        const now = Date.now();
        // 'interrupted' is a real state the old suspended-only check never
        // handled, and from the listener's side it looks exactly like a freeze.
        if (xOutputCtx.state !== 'running') {
            recoverXOutput('output context state=' + xOutputCtx.state);
            return;
        }
        const t = xOutputCtx.currentTime;
        if (t !== _xOutLastTime) { _xOutLastTime = t; _xOutLastAdvance = now; return; }
        if (_xOutLastAdvance && now - _xOutLastAdvance >= XOUT_STALL_MS) {
            recoverXOutput('output clock frozen at ' + t.toFixed(3) + 's for '
                + Math.round((now - _xOutLastAdvance) / 1000) + 's');
        }
    }

    let sinkScanInterval = 0;
    function startSinkScan() {
        if (sinkScanInterval) return;
        sinkScanInterval = setInterval(async () => {
            // Re-sync xOutputCtx sink in case device changed externally
            await ensureXOutputCtx();
            applySinkToAllContexts();
            document.querySelectorAll('audio, video').forEach(registerMedia);
            // Watchdog for the incoming Space audio (see recoverXOutput above).
            probeXOutputLiveness();
            // Fallback sync for X's in-Space mic button. bridgeXMuteTrack()
            // normally catches the toggle the moment X flips it; this covers a
            // sender whose track we never handed out (so was never bridged).
            // It drives the broadcast mute only — never the mic CHANNEL mute,
            // which is the user's own mixer setting and must stay independent.
            for (const pc of __xfwPCs) {
                try {
                    for (const s of pc.getSenders()) {
                        if (s.track && s.track.kind === 'audio') {
                            if (!s.track.__xfwMuteBridged) setXBroadcastMuted(!s.track.enabled);
                            break;
                        }
                    }
                } catch { /* ignore */ }
                break; // only check the first active PC
            }
        }, 2000);
    }

    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
        registerMedia(this);
        return origPlay.call(this);
    };

    const srcObjectDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    if (srcObjectDesc && srcObjectDesc.set) {
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
            configurable: true,
            enumerable: srcObjectDesc.enumerable,
            get: srcObjectDesc.get,
            set: function (val) {
                srcObjectDesc.set.call(this, val);
                registerMedia(this);
            },
        });
    }

    // (3) Catch elements created via createElement and the Audio() constructor.
    const origCreate = Document.prototype.createElement;
    Document.prototype.createElement = function (name, ...rest) {
        const el = origCreate.call(this, name, ...rest);
        if (typeof name === 'string' && /^(audio|video)$/i.test(name)) {
            registerMedia(el);
        }
        return el;
    };
    if (typeof window.Audio === 'function') {
        const RealAudio = window.Audio;
        window.Audio = function (...args) {
            const el = new RealAudio(...args);
            registerMedia(el);
            return el;
        };
        window.Audio.prototype = RealAudio.prototype;
    }

    const mediaObserver = new MutationObserver(muts => {
        for (const m of muts) {
            for (const node of m.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (node.tagName === 'AUDIO' || node.tagName === 'VIDEO') registerMedia(node);
                node.querySelectorAll && node.querySelectorAll('audio, video').forEach(registerMedia);
            }
        }
    });

    function startMediaObserver() {
        if (!document.body) { requestAnimationFrame(startMediaObserver); return; }
        mediaObserver.observe(document.documentElement, { childList: true, subtree: true });
        document.querySelectorAll('audio, video').forEach(registerMedia);
    }
    startMediaObserver();

    // ---------- overlay UI -------------------------------------------------
    function el(html) {
        const t = document.createElement('template');
        t.innerHTML = html.trim();
        return t.content.firstElementChild;
    }

    function buildUI() {
        const root = document.createElement('div');
        root.id = 'xfw-root';
        root.innerHTML = `
        <button id="xfw-fab" title="XCaster audio (Ctrl+,)">⚙</button>
        <div id="xfw-panel" role="dialog" aria-label="XCaster audio">
            <div class="xfw-header">
                <div class="xfw-title">XCaster</div>
                <div class="xfw-version">v1.5.3</div>
            </div>

            <!-- PERSISTENT METERS (always visible) -->
            <div class="xfw-meters-bar">
                <div class="xfw-meter-row"><div class="xfw-meter-label">Mic</div><div class="xfw-meter"><div id="xfw-meter-mic" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">Aux 1</div><div class="xfw-meter"><div id="xfw-meter-aux" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">Aux 2</div><div class="xfw-meter"><div id="xfw-meter-aux2" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">xCast</div><div class="xfw-meter"><div id="xfw-meter-xcast" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">Mix</div><div class="xfw-meter"><div id="xfw-meter-in" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">Out</div><div class="xfw-meter"><div id="xfw-meter-out" class="xfw-meter-fill"></div></div></div>
                <div class="xfw-meter-row"><div class="xfw-meter-label">GR</div><div class="xfw-meter"><div id="xfw-meter-gr" class="xfw-gr-meter-fill"></div></div></div>
            </div>

            <div class="xfw-tabs">
                <button class="xfw-tab xfw-active" data-pane="mic">Mic</button>
                <button class="xfw-tab" data-pane="aux">Aux 1</button>
                <button class="xfw-tab" data-pane="aux2">Aux 2</button>
                <button class="xfw-tab" data-pane="xcast">xCaster</button>
                <button class="xfw-tab" data-pane="spk">Speakers</button>
                <button class="xfw-tab" data-pane="dsp">Processing</button>
                <button class="xfw-tab" data-pane="pre">Presets</button>
                <button class="xfw-tab" data-pane="fx">FX</button>
                <button class="xfw-tab" data-pane="skin">Skin</button>
            </div>

            <!-- MIC PANE -->
            <div class="xfw-pane xfw-active" data-pane="mic">
                <div class="xfw-section">
                    <label class="xfw-label" for="xfw-input">Mic device</label>
                    <select id="xfw-input" class="xfw-select"></select>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Mic channel</label>
                    <div class="xfw-row">
                        <div>Mute mic<span class="xfw-help">Silence the mic channel only. Aux and xCaster keep sending. To mute everything, use X's own mic button in the Space.</span></div>
                        <div class="xfw-toggle" data-key="micMuted"></div>
                    </div>
                    <div id="xfw-xmute-status" class="xfw-help" style="margin:-2px 0 8px;font-size:11px;color:var(--xfw-muted);">X Space mic: live — the full mix is reaching the Space.</div>
                    <div class="xfw-row">
                        <div>Monitor in headset<span class="xfw-help">Hear yourself. OFF avoids latency/feedback.</span></div>
                        <div class="xfw-toggle" data-key="micMonitor"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Cue (monitor only)<span class="xfw-help">Hear it in your headset but DON'T send to X. Use to preload audio.</span></div>
                        <div class="xfw-toggle" data-key="micCue"></div>
                    </div>
                    <div class="xfw-slider-row" data-slider="micGainDb" data-min="-40" data-max="18" data-step="0.5" data-suffix=" dB" data-label="Mic level"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Browser capture (off = clean signal)</label>
                    <div class="xfw-row">
                        <div>Auto Gain Control<span class="xfw-help">Browser AGC. Keep OFF — we do compression instead.</span></div>
                        <div class="xfw-toggle" data-key="micAutoGainControl"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Noise Suppression<span class="xfw-help">Browser denoiser. OFF for music, ON if very noisy room.</span></div>
                        <div class="xfw-toggle" data-key="micNoiseSuppression"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Echo Cancellation<span class="xfw-help">Only useful with speakers + open mic. Usually OFF.</span></div>
                        <div class="xfw-toggle" data-key="micEchoCancellation"></div>
                    </div>
                </div>
            </div>

            <!-- AUX 1 PANE -->
            <div class="xfw-pane" data-pane="aux">
                <div class="xfw-section">
                    <label class="xfw-label" for="xfw-aux">Aux 1 device — desktop audio</label>
                    <select id="xfw-aux" class="xfw-select"></select>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        Desktop system audio (e.g. via VB-CABLE). <b>Mixmage (direct link)</b> takes Mixmage's mix straight from Mixmage, with no cable and its delay. Set to <b>None</b> to disable.
                    </div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Aux 1 channel</label>
                    <div class="xfw-row">
                        <div>Mute aux 1<span class="xfw-help">Silence without disabling the device.</span></div>
                        <div class="xfw-toggle" data-key="auxMuted"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Monitor in headset<span class="xfw-help">Hear Aux 1 (desktop audio) in your headphones.</span></div>
                        <div class="xfw-toggle" data-key="auxMonitor"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Cue (monitor only)<span class="xfw-help">Hear it in your headset but DON'T send to X. Use to preload audio.</span></div>
                        <div class="xfw-toggle" data-key="auxCue"></div>
                    </div>
                    <div class="xfw-slider-row" data-slider="auxGainDb" data-min="-40" data-max="18" data-step="0.5" data-suffix=" dB" data-label="Aux 1 level"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Browser capture (off = clean signal)</label>
                    <div class="xfw-row">
                        <div>Auto Gain Control<span class="xfw-help">Browser AGC. Keep OFF — we do compression instead.</span></div>
                        <div class="xfw-toggle" data-key="auxAutoGainControl"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Noise Suppression<span class="xfw-help">Browser denoiser. OFF for music, ON if very noisy room.</span></div>
                        <div class="xfw-toggle" data-key="auxNoiseSuppression"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Echo Cancellation<span class="xfw-help">Only useful with speakers + open mic. Usually OFF.</span></div>
                        <div class="xfw-toggle" data-key="auxEchoCancellation"></div>
                    </div>
                </div>
            </div>

            <!-- AUX 2 PANE -->
            <div class="xfw-pane" data-pane="aux2">
                <div class="xfw-section">
                    <label class="xfw-label" for="xfw-aux2">Aux 2 device — external receiver / mixer</label>
                    <select id="xfw-aux2" class="xfw-select"></select>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        External audio hardware (receiver, mixer, line-in). Set to <b>None</b> to disable.
                    </div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Aux 2 channel</label>
                    <div class="xfw-row">
                        <div>Mute aux 2<span class="xfw-help">Silence without disabling the device.</span></div>
                        <div class="xfw-toggle" data-key="aux2Muted"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Monitor in headset<span class="xfw-help">Hear Aux 2 (external hardware) in your headphones.</span></div>
                        <div class="xfw-toggle" data-key="aux2Monitor"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Cue (monitor only)<span class="xfw-help">Hear it in your headset but DON'T send to X. Use to preload audio.</span></div>
                        <div class="xfw-toggle" data-key="aux2Cue"></div>
                    </div>
                    <div class="xfw-slider-row" data-slider="aux2GainDb" data-min="-40" data-max="18" data-step="0.5" data-suffix=" dB" data-label="Aux 2 level"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Browser capture (off = clean signal)</label>
                    <div class="xfw-row">
                        <div>Auto Gain Control<span class="xfw-help">Browser AGC. Keep OFF — we do compression instead.</span></div>
                        <div class="xfw-toggle" data-key="aux2AutoGainControl"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Noise Suppression<span class="xfw-help">Browser denoiser. OFF for music, ON if very noisy room.</span></div>
                        <div class="xfw-toggle" data-key="aux2NoiseSuppression"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Echo Cancellation<span class="xfw-help">Only useful with speakers + open mic. Usually OFF.</span></div>
                        <div class="xfw-toggle" data-key="aux2EchoCancellation"></div>
                    </div>
                </div>
            </div>

            <!-- xCASTER PANE — in-app tab audio capture -->
            <div class="xfw-pane" data-pane="xcast">
                <div class="xfw-section">
                    <label class="xfw-label">xCaster audio channel</label>
                    <div class="xfw-help" style="color:var(--xfw-muted);font-size:11px;">
                        Audio from any tab in this app feeds into the xCaster channel and into your mix.
                    </div>
                    <div id="xfw-xcast-status" class="xfw-spk-status" style="margin-top:8px;"></div>
                </div>
                <div class="xfw-section">
                    <div class="xfw-row">
                        <div>Mute xCaster<span class="xfw-help">Silence the channel without stopping capture.</span></div>
                        <div class="xfw-toggle" data-key="xcastMuted"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Monitor in headset<span class="xfw-help">Hear the captured audio in your headphones.</span></div>
                        <div class="xfw-toggle" data-key="xcastMonitor"></div>
                    </div>
                    <div class="xfw-row">
                        <div>Cue (monitor only)<span class="xfw-help">Audition without sending to the broadcast. Useful for previewing.</span></div>
                        <div class="xfw-toggle" data-key="xcastCue"></div>
                    </div>
                    <div class="xfw-slider-row" data-slider="xcastGainDb" data-min="-40" data-max="18" data-step="0.5" data-suffix=" dB" data-label="xCaster level"></div>
                </div>
            </div>

            <!-- SPEAKERS PANE -->
            <div class="xfw-pane" data-pane="spk">
                <div class="xfw-section">
                    <label class="xfw-label" for="xfw-output">Output device (where X plays into your ears)</label>
                    <select id="xfw-output" class="xfw-select"></select>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        <b>System default</b> plays X exactly as a browser does — XCaster does not touch playback. Pick a device and XCaster routes X's incoming Spaces audio straight to it. Either way the mic graph never receives this audio, so there is no feedback loop into what you transmit.
                    </div>
                </div>
                <div class="xfw-section">
                    <div class="xfw-buttons">
                        <button id="xfw-test-spk" class="xfw-btn">Test speaker</button>
                    </div>
                    <div id="xfw-spk-status" class="xfw-spk-status"></div>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        Plays a short tone to confirm audio is reaching the selected device. If you hear it from your desktop speakers instead of the selected device, output routing is failing.
                    </div>
                </div>
            </div>

            <!-- DSP PANE -->
            <div class="xfw-pane" data-pane="dsp">
                <div class="xfw-section">
                    <div class="xfw-row">
                        <div>Bypass all processing<span class="xfw-help">Send raw mic to X. Disables compressor/limiter/EQ.</span></div>
                        <div class="xfw-toggle" data-key="bypass"></div>
                    </div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">High-pass filter</label>
                    <div class="xfw-slider-row" data-slider="hpfHz" data-min="20" data-max="300" data-step="5" data-suffix=" Hz"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">EQ</label>
                    <div class="xfw-slider-row" data-slider="eqLowDb" data-min="-12" data-max="12" data-step="0.5" data-suffix=" dB" data-label="Low (120 Hz shelf)"></div>
                    <div class="xfw-slider-row" data-slider="eqMidDb" data-min="-12" data-max="12" data-step="0.5" data-suffix=" dB" data-label="Mid (1 kHz)"></div>
                    <div class="xfw-slider-row" data-slider="eqHighDb" data-min="-12" data-max="12" data-step="0.5" data-suffix=" dB" data-label="High (8 kHz shelf)"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Compressor</label>
                    <div class="xfw-slider-row" data-slider="compThresholdDb" data-min="-60" data-max="0" data-step="0.5" data-suffix=" dB" data-label="Threshold"></div>
                    <div class="xfw-slider-row" data-slider="compRatio" data-min="1" data-max="20" data-step="0.1" data-suffix=":1" data-label="Ratio"></div>
                    <div class="xfw-slider-row" data-slider="compAttackMs" data-min="0" data-max="200" data-step="1" data-suffix=" ms" data-label="Attack"></div>
                    <div class="xfw-slider-row" data-slider="compReleaseMs" data-min="20" data-max="600" data-step="5" data-suffix=" ms" data-label="Release"></div>
                    <div class="xfw-slider-row" data-slider="compKneeDb" data-min="0" data-max="40" data-step="1" data-suffix=" dB" data-label="Knee"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Limiter</label>
                    <div class="xfw-slider-row" data-slider="limThresholdDb" data-min="-12" data-max="-0.5" data-step="0.1" data-suffix=" dB" data-label="Ceiling"></div>
                    <div class="xfw-slider-row" data-slider="limReleaseMs" data-min="10" data-max="300" data-step="5" data-suffix=" ms" data-label="Release"></div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Output</label>
                    <div class="xfw-slider-row" data-slider="outputGainDb" data-min="-12" data-max="18" data-step="0.5" data-suffix=" dB" data-label="Makeup gain"></div>
                </div>
            </div>

            <!-- PRESETS PANE -->
            <div class="xfw-pane" data-pane="pre">
                <div class="xfw-section">
                    <label class="xfw-label">Voice presets for X Spaces</label>
                    <div class="xfw-presets">
                        <button class="xfw-preset" data-preset="spaces"><b>Spaces (loud + steady)</b><span>Heavy comp, hard limit. Defeats X auto-leveling.</span></button>
                        <button class="xfw-preset" data-preset="podcast"><b>Podcast voice</b><span>Warm, light comp, slight presence boost.</span></button>
                        <button class="xfw-preset" data-preset="music"><b>Music / interface</b><span>Minimal processing, headroom preserved.</span></button>
                        <button class="xfw-preset" data-preset="off"><b>Off (raw)</b><span>Bypass entire chain. Mic goes straight in.</span></button>
                    </div>
                </div>
            </div>

            <!-- FX PANE: Autotune / Pitch Shift -->
            <div class="xfw-pane" data-pane="fx">
                <div class="xfw-section">
                    <label class="xfw-label">Pitch Shift</label>
                    <div class="xfw-row">
                        <div>Enable pitch FX<span class="xfw-help">Inserts a real-time pitch shifter / autotune on your mic signal.</span></div>
                        <div class="xfw-toggle" data-key="autotuneEnabled"></div>
                    </div>
                    <div class="xfw-slider-row" data-slider="pitchShiftSemitones" data-min="-12" data-max="12" data-step="0.5" data-suffix=" st" data-label="Pitch shift (semitones)"></div>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        Shifts your voice up or down by the given number of semitones. 0 = no shift. Works in real time with ~43 ms latency.
                    </div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Auto-Tune (snap to scale)</label>
                    <div class="xfw-row">
                        <div>Auto-correct pitch<span class="xfw-help">Detects your voice pitch and snaps it to the nearest note in the selected scale — T-Pain / pitch-correction style.</span></div>
                        <div class="xfw-toggle" data-key="autotuneAuto"></div>
                    </div>
                    <div class="xfw-row xfw-row-select">
                        <div>Key<span class="xfw-help">Root note of the scale to snap to.</span></div>
                        <select id="xfw-at-key" class="xfw-select xfw-select-sm"></select>
                    </div>
                    <div class="xfw-row xfw-row-select">
                        <div>Scale<span class="xfw-help">Which notes in the key are valid targets.</span></div>
                        <select id="xfw-at-scale" class="xfw-select xfw-select-sm">
                            <option value="chromatic">Chromatic (all 12)</option>
                            <option value="major">Major</option>
                            <option value="minor">Minor</option>
                            <option value="pentatonic">Pentatonic</option>
                        </select>
                    </div>
                    <div class="xfw-slider-row" data-slider="autotuneStrength" data-min="0" data-max="1" data-step="0.05" data-suffix="" data-label="Correction strength"></div>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        Strength 1.0 = hard snap (classic Auto-Tune). Lower values give subtle correction. When enabled, the Pitch shift slider above is ignored.
                    </div>
                </div>
                <div class="xfw-section">
                    <div class="xfw-help" style="color:var(--xfw-muted);font-size:11px;">
                        <b>Note on Soundboard &amp; Emoji:</b> Emoji reactions and the soundboard in X Spaces use X’s native server-side API and should work normally. If emoji don’t appear, try reloading the page (Reload button above). The Soundboard broadcasts audio via the X mobile app’s WebRTC path; on web/desktop it currently plays locally only — this is an X platform limitation.
                    </div>
                </div>
            </div>

            <!-- SKIN PANE -->
            <div class="xfw-pane" data-pane="skin">
                <div class="xfw-section">
                    <div class="xfw-row">
                        <div>Background video<span class="xfw-help">Play background.mp4 behind the X content.</span></div>
                        <div class="xfw-toggle" data-key="bgEnabled"></div>
                    </div>
                </div>
                <div class="xfw-section">
                    <label class="xfw-label">Content opacity</label>
                    <div class="xfw-slider-row" data-slider="bgOpacity" data-min="0.3" data-max="1" data-step="0.01" data-suffix="" data-label="X content opacity"></div>
                    <div class="xfw-slider-row" data-slider="bgTint" data-min="0" data-max="0.8" data-step="0.01" data-suffix="" data-label="Background dim"></div>
                </div>
                <div class="xfw-section">
                    <div class="xfw-buttons">
                        <button id="xfw-reset-positions" class="xfw-btn">Reset gear &amp; panel position</button>
                    </div>
                    <div class="xfw-help" style="margin-top:6px;color:var(--xfw-muted);font-size:11px;">
                        Drag the gear button anywhere on screen. Drag the panel by its title bar. Positions persist between launches.
                    </div>
                </div>
            </div>

            <div class="xfw-buttons">
                <button id="xfw-rebuild" class="xfw-btn">Reapply audio graph</button>
                <button id="xfw-reload" class="xfw-btn xfw-primary">Reload page</button>
            </div>

            <div class="xfw-status" id="xfw-status">
                <span class="xfw-dot"></span>Audio engine ready.
            </div>
        </div>`;
        document.documentElement.appendChild(root);
        return root;
    }

    function paintToggles() {
        document.querySelectorAll('#xfw-panel .xfw-toggle').forEach(t => {
            const k = t.getAttribute('data-key');
            t.classList.toggle('xfw-on', !!settings[k]);
        });
    }

    function buildSliders() {
        document.querySelectorAll('#xfw-panel [data-slider]').forEach(row => {
            if (row.__xfwBuilt) return;
            row.__xfwBuilt = true;
            const key = row.getAttribute('data-slider');
            const min = +row.getAttribute('data-min');
            const max = +row.getAttribute('data-max');
            const step = +row.getAttribute('data-step');
            const suffix = row.getAttribute('data-suffix') || '';
            const label = row.getAttribute('data-label') || key;
            row.innerHTML = `
                <div class="xfw-slider-head"><span>${label}</span><span class="xfw-val"></span></div>
                <input type="range" class="xfw-slider" min="${min}" max="${max}" step="${step}" />`;
            const input = row.querySelector('input');
            const valSpan = row.querySelector('.xfw-val');
            input.value = settings[key];
            valSpan.textContent = formatVal(settings[key], suffix);
            input.addEventListener('input', () => {
                settings[key] = +input.value;
                valSpan.textContent = formatVal(settings[key], suffix);
                saveSettings(settings);
                if (key === 'micGainDb' || key === 'auxGainDb' || key === 'aux2GainDb') applyMixerLive();
                else if (key === 'xcastGainDb') applyMixerLive();
                else applySettingsLive();
            });
        });
    }
    function formatVal(v, suffix) {
        const n = Math.round(v * 10) / 10;
        return `${n}${suffix}`;
    }

    async function populateInputs() {
        const sel = document.getElementById('xfw-input');
        if (!sel) return;
        sel.innerHTML = '';
        const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
        const opts = [{ deviceId: 'default', label: 'System default' }, ...devs];
        for (const d of opts) {
            const o = document.createElement('option');
            o.value = d.deviceId || 'default';
            o.textContent = d.label || `Microphone (${(d.deviceId || '').slice(0, 6)})`;
            sel.appendChild(o);
        }
        sel.value = settings.inputDeviceId || 'default';

        // Aux 1 dropdown
        const auxSel = document.getElementById('xfw-aux');
        if (auxSel) {
            auxSel.innerHTML = '';
            const mixmageLabel = settings.auxDeviceId === 'mixmage'
                ? `Mixmage (direct link) — ${mixmageState === 'connected' ? 'connected' : 'waiting for Mixmage'}`
                : 'Mixmage (direct link)';
            const auxOpts = [{ deviceId: 'none', label: 'None (disabled)' }, { deviceId: 'mixmage', label: mixmageLabel }, ...devs];
            for (const d of auxOpts) {
                const o = document.createElement('option');
                o.value = d.deviceId || 'none';
                o.textContent = d.label || `Device (${(d.deviceId || '').slice(0, 6)})`;
                auxSel.appendChild(o);
            }
            auxSel.value = settings.auxDeviceId || 'none';
        }
        // Aux 2 dropdown
        const aux2Sel = document.getElementById('xfw-aux2');
        if (aux2Sel) {
            aux2Sel.innerHTML = '';
            const aux2Opts = [{ deviceId: 'none', label: 'None (disabled)' }, ...devs];
            for (const d of aux2Opts) {
                const o = document.createElement('option');
                o.value = d.deviceId || 'none';
                o.textContent = d.label || `Device (${(d.deviceId || '').slice(0, 6)})`;
                aux2Sel.appendChild(o);
            }
            aux2Sel.value = settings.aux2DeviceId || 'none';
        }
    }
    async function populateOutputs() {
        const sel = document.getElementById('xfw-output');
        if (!sel) return;
        sel.innerHTML = '';
        const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput');
        const opts = [{ deviceId: 'default', label: 'System default' }, ...devs];
        for (const d of opts) {
            const o = document.createElement('option');
            o.value = d.deviceId || 'default';
            o.textContent = d.label || `Output (${(d.deviceId || '').slice(0, 6)})`;
            sel.appendChild(o);
        }
        sel.value = settings.outputDeviceId || 'default';
    }

    // ---------- presets ----------------------------------------------------
    const PRESETS = {
        spaces: {
            bypass: false,
            hpfHz: 100, eqLowDb: -1, eqMidDb: 1.5, eqHighDb: 2,
            compThresholdDb: -24, compRatio: 6, compAttackMs: 5, compReleaseMs: 120, compKneeDb: 10,
            limThresholdDb: -2, limReleaseMs: 50, outputGainDb: 9,
        },
        podcast: {
            bypass: false,
            hpfHz: 80, eqLowDb: 1, eqMidDb: 0.5, eqHighDb: 1.5,
            compThresholdDb: -20, compRatio: 3, compAttackMs: 10, compReleaseMs: 180, compKneeDb: 8,
            limThresholdDb: -3, limReleaseMs: 80, outputGainDb: 5,
        },
        music: {
            bypass: false,
            hpfHz: 30, eqLowDb: 0, eqMidDb: 0, eqHighDb: 0,
            compThresholdDb: -16, compRatio: 2, compAttackMs: 20, compReleaseMs: 250, compKneeDb: 6,
            limThresholdDb: -1, limReleaseMs: 100, outputGainDb: 0,
        },
        off: {
            bypass: true,
        },
    };
    function applyPreset(name) {
        const p = PRESETS[name];
        if (!p) return;
        Object.assign(settings, p);
        saveSettings(settings);
        // Rebuild graph because bypass route changes connectivity.
        buildGraph();
        replaceTracksOnActivePCs();
        // Refresh UI.
        document.querySelectorAll('#xfw-panel [data-slider]').forEach(row => {
            const key = row.getAttribute('data-slider');
            const input = row.querySelector('input');
            const val = row.querySelector('.xfw-val');
            const suffix = row.getAttribute('data-suffix') || '';
            if (input && key in settings) {
                input.value = settings[key];
                val.textContent = formatVal(settings[key], suffix);
            }
        });
        paintToggles();
        paintXMuteStatus();
    }

    // ---------- meters -----------------------------------------------------
    let meterRaf = 0;
    function startMeters() {
        cancelAnimationFrame(meterRaf);
        const inFill = document.getElementById('xfw-meter-in');
        const outFill = document.getElementById('xfw-meter-out');
        const grFill = document.getElementById('xfw-meter-gr');
        const micFill = document.getElementById('xfw-meter-mic');
        const auxFill = document.getElementById('xfw-meter-aux');
        const aux2Fill = document.getElementById('xfw-meter-aux2');
        const xcastFill = document.getElementById('xfw-meter-xcast');

        // Analysers are created by buildGraph() and REPLACED every time it runs,
        // and they do not exist at all before the graph is first built. This used
        // to capture one Uint8Array per analyser here, once — so opening the gear
        // before the graph existed bound every meter to null and left them dead
        // forever, and a later rebuild left them reading replaced analysers. That
        // is exactly why levels only appeared after "Reapply audio graph", whose
        // handler happens to call startMeters() a second time.
        //
        // Resolve per frame instead, keyed on the analyser instance, so meters
        // pick up the graph whenever it appears or is rebuilt.
        const bufs = new WeakMap();
        const bufFor = a => {
            if (!a) return null;
            let b = bufs.get(a);
            if (!b || b.length !== a.fftSize) { b = new Uint8Array(a.fftSize); bufs.set(a, b); }
            return b;
        };
        const paint = (analyser, fill) => {
            const buf = bufFor(analyser);
            if (analyser && fill && buf) {
                analyser.getByteTimeDomainData(buf);
                fill.style.width = peakPct(buf);
            } else if (fill) { fill.style.width = '0%'; }
        };

        const tick = () => {
            paint(micAnalyser, micFill);
            paint(auxAnalyser, auxFill);
            paint(aux2Analyser, aux2Fill);
            paint(xcastAnalyser, xcastFill);
            paint(inputAnalyser, inFill);
            paint(outputAnalyser, outFill);
            if (grFill && comp) {
                const r = comp.reduction || 0;
                grFill.style.width = Math.min(100, Math.max(0, -r * 5)) + '%';
            }
            meterRaf = requestAnimationFrame(tick);
        };
        tick();
    }
    function peakPct(buf) {
        let p = 0;
        for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i] - 128) / 128;
            if (v > p) p = v;
        }
        return Math.min(100, p * 140) + '%';
    }

    // ---------- wire UI ----------------------------------------------------
    function wire() {
        const fab = document.getElementById('xfw-fab');
        const panel = document.getElementById('xfw-panel');

        function selectPane(name) {
            if (!name) return;
            const tab = panel.querySelector(`.xfw-tab[data-pane="${name}"]`);
            if (tab) tab.click();
        }

        async function setMixerOpen(opening, paneName) {
            const alreadyOpen = panel.classList.contains('xfw-open');
            if (opening === alreadyOpen) {
                if (opening) selectPane(paneName);
                return true;
            }
            panel.classList.toggle('xfw-open', opening);
            if (opening) {
                buildSliders();
                paintToggles();
                await populateInputs();
                await populateOutputs();
                // Build the graph if nothing has yet. X only calls getUserMedia
                // when you join a Space, so on a fresh page there are no analysers
                // and every meter reads zero — which is what made "Reapply audio
                // graph" look mandatory. Opening the gear is a user gesture, so
                // it is a valid moment to resume an AudioContext and acquire the
                // mic. Guarded on the graph being absent, so this can never
                // disturb a live Space by rebuilding underneath it.
                if (!audioCtx || !micAnalyser) {
                    try {
                        await ensureProcessedStream();
                    } catch (err) {
                        // Non-X tabs are denied mic access since v1.4.1, so this
                        // is expected there; buildGraph() still runs and the
                        // meters simply sit at zero rather than breaking.
                        console.warn('[XCaster] could not build graph on panel open', err);
                    }
                }
                // Start once and keep running; panel visibility must not affect
                // active Space audio state.
                startMeters();
                startSinkScan();
            }
            if (opening) selectPane(paneName);
            return true;
        }

        window.__xcOpenMixer = (paneName) => setMixerOpen(true, paneName);
        window.__xcCloseMixer = () => setMixerOpen(false);
        window.__xcToggleMixer = (paneName) => setMixerOpen(!panel.classList.contains('xfw-open'), paneName);

        fab.addEventListener('click', () => {
            window.__xcToggleMixer();
        });

        window.addEventListener('keydown', e => {
            if (e.ctrlKey && e.key === ',') { e.preventDefault(); fab.click(); }
        });

        // tabs
        panel.querySelectorAll('.xfw-tab').forEach(t => {
            t.addEventListener('click', () => {
                panel.querySelectorAll('.xfw-tab').forEach(x => x.classList.remove('xfw-active'));
                panel.querySelectorAll('.xfw-pane').forEach(x => x.classList.remove('xfw-active'));
                t.classList.add('xfw-active');
                panel.querySelector(`.xfw-pane[data-pane="${t.getAttribute('data-pane')}"]`).classList.add('xfw-active');
            });
        });

        // toggles
        panel.addEventListener('click', e => {
            const t = e.target.closest('.xfw-toggle');
            if (!t || !panel.contains(t)) return;
            const key = t.getAttribute('data-key');
            settings[key] = !settings[key];
            saveSettings(settings);
            paintToggles();
            // bypass changes graph wiring
            if (key === 'bypass') { buildGraph(); replaceTracksOnActivePCs(); }
            // mute toggles update the per-channel gain live
            if (key === 'micMuted' || key === 'auxMuted' || key === 'aux2Muted') applyMixerLive();
            if (key === 'xcastMuted') applyMixerLive();
            if (key === 'micMonitor' || key === 'auxMonitor' || key === 'aux2Monitor') applyMixerLive();
            if (key === 'xcastMonitor') applyMixerLive();
            if (key === 'micCue' || key === 'auxCue' || key === 'aux2Cue') applyMixerLive();
            if (key === 'xcastCue') applyMixerLive();
            // browser-side capture toggles need a fresh raw stream — only rebuild the affected channel
            if (['micAutoGainControl', 'micNoiseSuppression', 'micEchoCancellation'].includes(key)) {
                rebuildMic();
            }
            if (['auxAutoGainControl', 'auxNoiseSuppression', 'auxEchoCancellation'].includes(key)) {
                rebuildAux();
            }
            if (['aux2AutoGainControl', 'aux2NoiseSuppression', 'aux2EchoCancellation'].includes(key)) {
                rebuildAux2();
            }
        });

        // device pickers
        document.getElementById('xfw-input').addEventListener('change', async e => {
            settings.inputDeviceId = e.target.value;
            saveSettings(settings);
            await rebuildMic();
            startMeters();
        });
        const auxSelEl = document.getElementById('xfw-aux');
        if (auxSelEl) {
            auxSelEl.addEventListener('change', async e => {
                settings.auxDeviceId = e.target.value;
                saveSettings(settings);
                await rebuildAux();
                startMeters();
            });
        }
        const aux2SelEl = document.getElementById('xfw-aux2');
        if (aux2SelEl) {
            aux2SelEl.addEventListener('change', async e => {
                settings.aux2DeviceId = e.target.value;
                saveSettings(settings);
                await rebuildAux2();
                startMeters();
            });
        }
        document.getElementById('xfw-output').addEventListener('change', e => {
            settings.outputDeviceId = e.target.value;
            saveSettings(settings);
            clearSinkError();
            applySinkToAll();
            applySinkToAllContexts();
            // Reattach the monitor bus so it plays through the newly selected device.
            if (monitorDest) attachMonitorToOutput(monitorDest.stream);
        });

        const testSpkBtn = document.getElementById('xfw-test-spk');
        if (testSpkBtn) testSpkBtn.addEventListener('click', () => testOutputDevice());

        paintXcastStatus();

        // presets
        panel.querySelectorAll('.xfw-preset').forEach(b => {
            b.addEventListener('click', () => applyPreset(b.getAttribute('data-preset')));
        });

        // ── FX / Autotune wiring ────────────────────────────────────────────
        // Populate key selector
        const atKey = document.getElementById('xfw-at-key');
        if (atKey) {
            _NOTE_NAMES.forEach((n, i) => {
                const o = document.createElement('option');
                o.value = i; o.textContent = n;
                atKey.appendChild(o);
            });
            atKey.value = settings.autotuneKey || 0;
            atKey.addEventListener('change', () => {
                settings.autotuneKey = +atKey.value;
                saveSettings(settings);
                updatePitchNode();
            });
        }

        const atScale = document.getElementById('xfw-at-scale');
        if (atScale) {
            atScale.value = 'major'; // default shown
            atScale.addEventListener('change', () => {
                const def = _AUTOTUNE_SCALES[atScale.value] || _AUTOTUNE_SCALES.chromatic;
                settings.autotuneScale = def; // store for reload
                saveSettings(settings);
                if (pitchNode) pitchNode.port.postMessage({ scale: def });
            });
        }

        // When autotuneEnabled toggle fires, rebuild graph to insert/remove the node.
        const _origToggleHandler = panel.onclick;
        panel.addEventListener('click', e => {
            const t = e.target.closest('.xfw-toggle');
            if (!t) return;
            const key = t.getAttribute('data-key');
            if (key === 'autotuneEnabled') {
                // Ensure worklet is loaded, then rebuild.
                if (settings.autotuneEnabled && audioCtx) {
                    ensurePitchWorklet(audioCtx).then(() => {
                        buildGraph();
                        replaceTracksOnActivePCs();
                    }).catch(() => {});
                } else {
                    if (pitchNode) { try { pitchNode.disconnect(); } catch {} pitchNode = null; }
                    buildGraph();
                    replaceTracksOnActivePCs();
                }
            }
            if (key === 'autotuneAuto') {
                updatePitchNode();
            }
        });

        // bottom buttons
        document.getElementById('xfw-rebuild').addEventListener('click', async () => {
            await rebuildAfterDeviceChange();
            startMeters();
        });
        document.getElementById('xfw-reload').addEventListener('click', () => location.reload());


        navigator.mediaDevices.addEventListener?.('devicechange', () => {
            populateInputs(); populateOutputs();
        });

        // skin reset button
        const resetBtn = document.getElementById('xfw-reset-positions');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                settings.fabPos = null;
                settings.panelPos = null;
                saveSettings(settings);
                applyFabPos();
                applyPanelPos();
            });
        }

        // sliders that affect skin in real time
        panel.addEventListener('input', (e) => {
            const row = e.target.closest && e.target.closest('[data-slider]');
            if (!row) return;
            const key = row.getAttribute('data-slider');
            if (key === 'bgOpacity' || key === 'bgTint') applySkin();
        });

        // bg toggle is handled in the generic toggle handler — re-apply skin
        panel.addEventListener('click', (e) => {
            const t = e.target.closest && e.target.closest('.xfw-toggle');
            if (t && t.getAttribute('data-key') === 'bgEnabled') applySkin();
        });

        // Drag: gear button (anywhere on the button) — panel follows with same delta
        installDrag(fab, {
            getPos: () => settings.fabPos,
            setPos: (p) => { settings.fabPos = p; saveSettings(settings); applyFabPos(); },
            apply: applyFabPos,
            target: fab,
            // suppress the click that follows a drag
            clickEl: fab,
            coMove: {
                getOrigin: () => {
                    const r = panel.getBoundingClientRect();
                    return { x: r.left, y: r.top };
                },
                setPos: (p) => { settings.panelPos = p; saveSettings(settings); applyPanelPos(); },
            },
        });

        // Drag: panel by header
        const header = panel.querySelector('.xfw-header');
        installDrag(header, {
            getPos: () => settings.panelPos,
            setPos: (p) => { settings.panelPos = p; saveSettings(settings); applyPanelPos(); },
            apply: applyPanelPos,
            target: panel,
        });
    }

    // ---------- background skin -------------------------------------------
    function installBackground() {
        if (document.getElementById('xfw-bg')) return;
        // Only decode video when the skin is actually on. This used to run
        // unconditionally at boot with applySkin() merely setting display:none
        // afterwards, so every tab in the app — the overlay is injected into
        // ALL of them — kept an autoplay/loop <video> alive and decoding, and
        // tryPlay() below re-kicked it on every visibilitychange and focus.
        if (!settings.bgEnabled) return;
        const tint = document.createElement('div');
        tint.id = 'xfw-bg-tint';
        const vid = document.createElement('video');
        vid.id = 'xfw-bg';
        vid.src = 'xfw://local/background.mp4';
        vid.autoplay = true;
        vid.loop = true;
        vid.muted = true;
        vid.defaultMuted = true;
        vid.playsInline = true;
        vid.setAttribute('disableremoteplayback', '');
        // Insert at the very top of <html> so it sits behind everything.
        document.documentElement.insertBefore(tint, document.documentElement.firstChild);
        document.documentElement.insertBefore(vid, document.documentElement.firstChild);
        // Browsers may pause the muted autoplay if the page hasn't been interacted
        // with yet; try to kick it.
        // Only decode while this tab is actually on screen. The overlay is
        // injected into every tab, so the previous unconditional tryPlay() —
        // which fired on visibilitychange even when the page had just become
        // HIDDEN — kept a video decoding in every background tab at once.
        const syncPlayback = () => {
            if (document.hidden) { try { vid.pause(); } catch { /* ignore */ } return; }
            vid.play?.().catch(() => {});
        };
        syncPlayback();
        document.addEventListener('visibilitychange', syncPlayback);
        window.addEventListener('focus', syncPlayback);
    }

    // Tear the background video down rather than hiding it — display:none keeps
    // the element, its decoder and its buffered data resident.
    function removeBackground() {
        const vid = document.getElementById('xfw-bg');
        if (vid) {
            try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch { /* ignore */ }
            vid.remove();
        }
        document.getElementById('xfw-bg-tint')?.remove();
    }

    function applySkin() {
        const html = document.documentElement;
        const on = !!settings.bgEnabled;
        html.classList.toggle('xfw-skin-on', on);
        if (on) installBackground();
        else removeBackground();
        const vid = document.getElementById('xfw-bg');
        const tint = document.getElementById('xfw-bg-tint');
        if (vid) vid.style.display = on ? '' : 'none';
        if (tint) {
            tint.style.display = on ? '' : 'none';
            const t = Math.max(0, Math.min(0.95, Number(settings.bgTint) || 0));
            tint.style.background = `rgba(0,0,0,${t})`;
        }
        const op = Math.max(0.1, Math.min(1, Number(settings.bgOpacity) || 1));
        html.style.setProperty('--xfw-content-opacity', String(op));
    }

    // ---------- drag (FAB + panel) ----------------------------------------
    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    function applyFabPos() {
        const fab = document.getElementById('xfw-fab');
        if (!fab) return;
        const p = settings.fabPos;
        if (!p) {
            fab.style.left = '';
            fab.style.top = '';
            fab.style.right = '';
            fab.style.bottom = '';
            return;
        }
        const w = fab.offsetWidth || 46;
        const h = fab.offsetHeight || 46;
        fab.style.left = clamp(p.x, 0, window.innerWidth - w) + 'px';
        fab.style.top = clamp(p.y, 0, window.innerHeight - h) + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
    }

    function applyPanelPos() {
        const panel = document.getElementById('xfw-panel');
        if (!panel) return;
        const p = settings.panelPos;
        if (!p) {
            panel.style.left = '';
            panel.style.top = '';
            panel.style.right = '';
            panel.style.bottom = '';
            return;
        }
        const w = panel.offsetWidth || 400;
        const h = panel.offsetHeight || 300;
        panel.style.left = clamp(p.x, 0, window.innerWidth - Math.min(w, window.innerWidth)) + 'px';
        panel.style.top = clamp(p.y, 0, window.innerHeight - Math.min(h, window.innerHeight)) + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    }

    function installDrag(handle, opts) {
        let startX = 0, startY = 0;
        let originLeft = 0, originTop = 0;
        let dragging = false;
        let moved = false;
        const THRESH = 4;

        let coOrigin = null;

        const onDown = (e) => {
            // Only primary button / touch
            if (e.button !== undefined && e.button !== 0) return;
            const target = opts.target;
            const rect = target.getBoundingClientRect();
            originLeft = rect.left;
            originTop = rect.top;
            startX = e.clientX;
            startY = e.clientY;
            dragging = true;
            moved = false;
            coOrigin = opts.coMove ? opts.coMove.getOrigin() : null;
            target.classList.add('xfw-dragging');
            window.addEventListener('mousemove', onMove, true);
            window.addEventListener('mouseup', onUp, true);
        };
        const onMove = (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < THRESH) return;
            moved = true;
            opts.setPos({ x: originLeft + dx, y: originTop + dy });
            if (coOrigin && opts.coMove) {
                opts.coMove.setPos({ x: coOrigin.x + dx, y: coOrigin.y + dy });
            }
            e.preventDefault();
            e.stopPropagation();
        };
        const onUp = (e) => {
            if (!dragging) return;
            dragging = false;
            opts.target.classList.remove('xfw-dragging');
            window.removeEventListener('mousemove', onMove, true);
            window.removeEventListener('mouseup', onUp, true);
            if (moved) {
                // Swallow the click that browsers fire after a drag.
                if (opts.clickEl) {
                    const swallow = (ev) => {
                        ev.stopPropagation();
                        ev.preventDefault();
                        opts.clickEl.removeEventListener('click', swallow, true);
                    };
                    opts.clickEl.addEventListener('click', swallow, true);
                }
                e.preventDefault();
                e.stopPropagation();
            }
        };
        handle.addEventListener('mousedown', onDown);

        // Re-clamp on window resize
        window.addEventListener('resize', () => opts.apply && opts.apply());
    }

    // ---------- resilience: focus/visibility/periodic watchdog ---------------
    // Resume AudioContext whenever the page regains visibility or focus.
    // Chromium can suspend it on hide even with disable-background-media-suspend
    // applied at the process level, because the policy can be re-applied by the
    // page visibility API inside the renderer.
    document.addEventListener('visibilitychange', () => {
        if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    });
    window.addEventListener('focus', () => {
        if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    });

    // Tell the main process whether this tab is carrying a live Space. main.js
    // background-throttles any X view that is not the visible one, which stalls
    // the WebRTC pipeline of a Space you switched away from — it needs to know
    // which views must stay unthrottled even while hidden.
    function _updateAudioActiveFlag() {
        let live = false;
        try {
            for (const pc of __xfwPCs) {
                // 'disconnected' counts as live: it often recovers on its own,
                // and throttling or de-prioritising the view mid-blip is the
                // worst possible moment. Only 'failed'/'closed'/'new' do not.
                if (['connected', 'connecting', 'disconnected'].includes(pc.connectionState)) {
                    live = true; break;
                }
            }
        } catch { /* ignore */ }
        // A peer connection is not the only way this tab carries audio. Listening
        // to a Space plays over HLS through a media element, and the mixer can be
        // running on its own inputs (mic, aux, Mixmage, tab capture) before or
        // without a Space. Both must keep their timers when the tab is hidden.
        if (!live) {
            try {
                live = !!(audioCtx && audioCtx.state === 'running'
                    && (micSrcNode || auxSrcNode || aux2SrcNode || xcastSrcNodes.length));
            } catch { /* ignore */ }
        }
        if (!live) {
            try {
                for (const m of document.querySelectorAll('audio, video')) {
                    if (!m.paused && !m.muted && m.volume > 0 && m.readyState > 2) { live = true; break; }
                }
            } catch { /* ignore */ }
        }
        try { window.__xfwAudioActive = live; } catch { /* ignore */ }
    }

    // Periodic health check catches state drift that event listeners miss
    // (some virtual cable drivers on Windows don't fire 'ended' reliably).
    function startHealthWatchdog() {
        setInterval(() => {
            if (audioCtx && audioCtx.state === 'suspended') {
                audioCtx.resume().catch(() => {});
            }
            if (xOutputCtx && xOutputCtx.state === 'suspended') {
                xOutputCtx.resume().catch(() => {});
            }
            if (micRawStream) {
                const t = micRawStream.getAudioTracks()[0];
                if (t && t.readyState === 'ended') rebuildMic();
            }
            if (auxRawStream && settings.auxDeviceId && settings.auxDeviceId !== 'none') {
                const t = auxRawStream.getAudioTracks()[0];
                if (t && t.readyState === 'ended') rebuildAux();
            }
            if (aux2RawStream && settings.aux2DeviceId && settings.aux2DeviceId !== 'none') {
                const t = aux2RawStream.getAudioTracks()[0];
                if (t && t.readyState === 'ended') rebuildAux2();
            }
            healActiveAudioSendersIfNeeded().catch(() => {});
            _updateAudioActiveFlag();
        }, 4000);
    }

    // ---------- worker keepalive --------------------------------------------
    // Chromium throttles main-thread timers when the window is occluded, but
    // Web Worker timers are exempt from that throttling. We spawn a tiny
    // worker that pings the main thread every 250ms; the message handler
    // resumes any suspended AudioContexts and forces the main thread to
    // remain scheduled regularly. This eliminates audio choppiness when
    // other apps cover the XCaster window.
    let _keepaliveStarted = false;
    // Only worth running where an AudioContext exists. Called from install()
    // (a no-op on a tab with no graph) and again from ensureAudioContext().
    function maybeStartWorkerKeepalive() {
        if (_keepaliveStarted) return;
        if (!audioCtx && !xOutputCtx && !xBroadcastCtx) return;
        _keepaliveStarted = true;
        startWorkerKeepalive();
    }

    function startWorkerKeepalive() {
        try {
            const src = `let id = setInterval(() => postMessage(0), 250);`;
            const blob = new Blob([src], { type: 'application/javascript' });
            const w = new Worker(URL.createObjectURL(blob));
            w.onmessage = () => {
                if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
                if (xOutputCtx && xOutputCtx.state === 'suspended') xOutputCtx.resume().catch(() => {});
                if (xBroadcastCtx && xBroadcastCtx.state === 'suspended') xBroadcastCtx.resume().catch(() => {});
            };
        } catch (err) {
            console.warn('[XCaster] worker keepalive failed', err);
        }
    }

    // ---------- Space player diagnostics -----------------------------------
    // Call __xfwDebugSpace() from the X tab console to trace why the Space
    // player is being torn down and rebuilt. Off by default: it is chatty, and
    // it only earns its noise while something is actually being investigated.
    //
    // It reports the four things that can make X rebuild that component, so a
    // single capture says which one it is instead of leaving us to guess:
    //   page visibility / focus, the player element being added or removed,
    //   media element failures, and every setSinkId we issue.
    window.__xfwDebugSpace = function () {
        if (window.__xfwDebugSpaceOn) return 'already tracing';
        window.__xfwDebugSpaceOn = true;
        const t0 = Date.now();
        const at = () => '+' + ((Date.now() - t0) / 1000).toFixed(1) + 's';
        const log = (...a) => console.log('%c[SPACE]', 'color:#0af;font-weight:bold', at(), ...a);

        log('tracing started — visibility:', document.visibilityState, '| focus:', document.hasFocus());

        for (const ev of ['visibilitychange', 'freeze', 'resume']) {
            document.addEventListener(ev, () => log('document ' + ev, '->', document.visibilityState));
        }
        for (const ev of ['focus', 'blur', 'pagehide', 'pageshow', 'resize']) {
            window.addEventListener(ev, () => log('window ' + ev,
                ev === 'resize' ? window.innerWidth + 'x' + window.innerHeight : ''));
        }

        // Does the Space player element itself get removed and re-created?
        const isPlayer = n => n && n.nodeType === 1 && typeof n.querySelector === 'function' &&
            (n.matches?.('[aria-label*="Space" i], [data-testid*="space" i]') ||
             !!n.querySelector('[aria-label*="Space" i], [data-testid*="space" i]'));
        new MutationObserver(muts => {
            for (const m of muts) {
                for (const n of m.removedNodes) if (isPlayer(n)) log('%cPLAYER REMOVED', 'color:#f55', n.nodeName);
                for (const n of m.addedNodes)   if (isPlayer(n)) log('%cPLAYER ADDED',   'color:#5f5', n.nodeName);
            }
        }).observe(document.documentElement, { childList: true, subtree: true });

        // Media failures on the elements carrying Space audio.
        for (const ev of ['error', 'stalled', 'emptied', 'abort', 'ended', 'waiting', 'pause']) {
            document.addEventListener(ev, e => {
                const el = e.target;
                if (!el || !(el.tagName === 'AUDIO' || el.tagName === 'VIDEO')) return;
                log('media ' + ev, el.tagName,
                    '| err:', el.error && el.error.code,
                    '| net:', el.networkState, '| ready:', el.readyState,
                    '| src:', String(el.currentSrc || el.src || '(none)').slice(0, 90));
            }, true); // capture phase: these do not bubble
        }

        // Every sink change we issue, so our own audio plumbing is visible too.
        window.__xfwLogSink = (what, id) => log('setSinkId', what, '->', id);
        return 'tracing on — reproduce the problem, then copy the [SPACE] lines';
    };

    function install() {
        if (!document.body) { requestAnimationFrame(install); return; }
        installBackground();
        buildUI();
        applySkin();
        applyFabPos();
        applyPanelPos();
        wire();
        startHealthWatchdog();
        // startWorkerKeepalive() is NOT called here any more. It exists to keep
        // the audio thread scheduled when the window is occluded, so it is worth
        // a Worker plus a 250ms ping only on a tab that actually has an audio
        // graph. The overlay is injected into every tab, so starting it at boot
        // meant a worker per tab doing nothing. ensureAudioContext() starts it.
        maybeStartWorkerKeepalive();
    }
    install();
})();
