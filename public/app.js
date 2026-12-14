'use strict';
/**
 * Mech Destiny — frontend ("Cosmic Forge" art reskin, 2026-12-13).
 * Presentation only: every API call, payment flow and game rule below is
 * unchanged from the Day-1 scaffold — the server still decides everything.
 *
 * Pi flow (per Pi docs):
 *   1. Load https://sdk.minepi.com/pi-sdk.js, then Pi.init({ version: '2.0', sandbox }).
 *   2. Pi.authenticate(['username','payments','wallet_address'], onIncompletePaymentFound)
 *      -> accessToken + user { uid, username } (presentation-only).
 *   3. POST /api/me { accessToken } -> backend verifies via Platform API GET /me.
 *      Only the verified uid is trusted; the frontend user object is never sent
 *      to the backend as proof of identity.
 *   4. Payments: Pi.createPayment(...) with server approve/complete callbacks
 *      hitting /api/payment-approve and /api/payment-complete. Rewards are granted
 *      server-side only after the complete call succeeds. Draws and shop buys
 *      are distinguished by metadata.kind ('draw' | 'shop-buy').
 *
 * PiNet behaviour: outside Pi Browser window.Pi is undefined. The page stays
 * fully readable (browse-only surface) and Pi-gated actions show "open in Pi
 * Browser" instead of failing. Guest preview lets anyone try the game locally.
 */

const PI_SDK_URL = 'https://sdk.minepi.com/pi-sdk.js';
const DRAW_PRICES = { standard: 0.5, forge: 1, pack10: 9 };
const RARITY_ORDER = ['Common', 'Rare', 'Epic', 'Legendary', 'Ethereal'];
const RIVAL_ART = [
  { img: 'rival-rust9', name: 'RUST-9', epithet: 'Scrap brute' },
  { img: 'rival-voltviper', name: 'VOLT VIPER', epithet: 'Storm serpent' },
  { img: 'rival-frosttitan', name: 'FROST TITAN', epithet: 'Ice fortress' },
];
const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = (id) => document.getElementById(id);

/* Art resolver: images ship embedded as base64 in /assets.js (window.MD_ASSETS)
 * because the repo push path is text-only. Fall back to real files under
 * /assets/ for local dev if assets.js is absent. */
function asset(name) {
  if (window.MD_ASSETS && window.MD_ASSETS[name]) return window.MD_ASSETS[name];
  return `/assets/${name}.${name === 'icon-192' ? 'png' : 'webp'}`;
}
/** Hydrate static <img data-asset="name"> + favicon from embedded art. */
function hydrateStaticArt() {
  document.querySelectorAll('img[data-asset]').forEach((img) => { img.src = asset(img.dataset.asset); });
  const fav = $('favicon');
  if (fav) fav.href = asset('icon-192');
}
const state = {
  sandbox: true,
  serverKeyConfigured: false,
  piReady: false, // Pi SDK loaded AND window.Pi exists (i.e. Pi Browser)
  user: null, // { uid, username, verified, guest }
  accessToken: null, // Pi access token from Pi.authenticate (memory only, never stored)
  profile: null, // last /api/checkin user record
  parts: [], // last /api/inventory parts
  selected: new Set(), // part ids ticked for merging
  selectedDraw: 'forge', // draw pack chosen in Forge (Buy is a separate tap)
  partsSort: 'power', // inventory sort stat: power | speed | armor | total
  collapsedGroups: null, // Set of collapsed rarity groups (null = not initialised)
  currentTab: 'home',
};

function msg(el, text, isErr) {
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
}

async function api(path, { method = 'GET', body } = {}) {
  // State-changing endpoints require proof of identity for real Pi uids
  // (api/_lib/auth.js): attach the Pi access token whenever we act as a
  // signed-in (non-guest) user. Guest uids need no token.
  if (body && body.uid && state.accessToken && !String(body.uid).startsWith('guest-') && !body.accessToken) {
    body = { ...body, accessToken: state.accessToken };
  }
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, REDUCED_MOTION ? Math.min(ms, 60) : ms));

// ---------- synthesized SFX (Web Audio, no audio files) ----------
// Context is created/resumed only on a user gesture; never autoplays.
// Mute toggle persists in localStorage ('md-muted').
const sfx = (() => {
  let ctx = null;
  let master = null;
  let muted = false;
  try { muted = localStorage.getItem('md-muted') === '1'; } catch (e) { /* private mode */ }

  function ensure() {
    if (muted) return null;
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        master = makeMasterChain(ctx);
      }
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    } catch (e) { return null; }
  }

  function tone(freq, opts = {}) {
    const ac = ensure(); if (!ac) return;
    toneOn(ac, master, freq, opts);
  }
  function toneOn(ac, dest, freq, { dur = 0.15, type = 'sine', gain = 0.25, slideTo = null, delay = 0 } = {}) {
    const t0 = ac.currentTime + delay;
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g); g.connect(dest);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
  }

  function noise(opts = {}) {
    const ac = ensure(); if (!ac) return;
    noiseOn(ac, master, opts);
  }
  function noiseOn(ac, dest, { dur = 0.2, gain = 0.3, filterType = 'lowpass', from = 3000, to = null, delay = 0, q = 0.8 } = {}) {
    const t0 = ac.currentTime + delay;
    const len = Math.max(1, Math.floor(ac.sampleRate * dur));
    const buffer = ac.createBuffer(1, len, ac.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = ac.createBufferSource();
    src.buffer = buffer;
    const filter = ac.createBiquadFilter();
    filter.type = filterType; filter.Q.value = q;
    filter.frequency.setValueAtTime(from, t0);
    if (to) filter.frequency.exponentialRampToValueAtTime(Math.max(40, to), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filter); filter.connect(g); g.connect(dest);
    src.start(t0);
  }

  const vary = (base) => base * (0.92 + Math.random() * 0.16); // hits never sound identical

  // ---------- background music (synthesized loop, no audio files) ----------
  // "Neon Drive v2" (user-approved by ear 2026-12-14, replacing Cosmic
  // Forge): synthwave, F# minor, 116 BPM, 8-bar loop F#m-D-A-E x2.
  // Driving 8th bass (saw + sub), 16th arp with dotted-eighth echo
  // (octave lift in bars 5-8), four-on-floor kick, clap-layered snare,
  // open offbeat hats, lead motif from bar 3 with octave doubling.
  // Arena tab adds an offbeat kick + layer lift, applied exactly at the
  // next bar boundary. The engine is context-agnostic (createBgmEngine)
  // so the exact same scheduler renders offline (bgmRenderOffline/Wav).
  const BGM_TEMPO = 116;
  const BGM_BEAT = 60 / BGM_TEMPO;
  const BGM_BAR = BGM_BEAT * 4;
  const BGM_OUT_GAIN = 0.95; // with master 0.76 = approved render level
  const BGM_CHORDS = [
    [42, [54, 57, 61]], // F#m
    [38, [50, 54, 57]], // D
    [45, [57, 61, 64]], // A
    [40, [52, 56, 59]], // E
    [42, [54, 57, 61]], // F#m
    [38, [50, 54, 57]], // D
    [45, [57, 61, 64]], // A
    [40, [52, 56, 59]], // E
  ];
  // Lead motif [midi, beats]: starts bar 3 (beat 8 of 32), spans 22 beats.
  const BGM_LEAD = (() => {
    const notes = [[66, 1], [69, 1], [73, 2], [71, 1], [69, 1], [66, 2], [64, 1],
      [66, 1], [69, 2], [73, 1], [76, 1], [73, 2], [71, 1], [69, 1], [66, 4]];
    let beat = 8;
    return notes.map(([midi, beats]) => {
      const n = { beat, midi, beats };
      beat += beats;
      return n;
    });
  })();
  const bgmMidi = (m) => 440 * Math.pow(2, (m - 69) / 12);

  function createBgmEngine(ac, destination) {
    const out = ac.createGain(); out.gain.value = 0; out.connect(destination);
    const layer = (value = 1) => { const g = ac.createGain(); g.gain.value = value; g.connect(out); return g; };
    const drumGain = layer(); const bassGain = layer(); const padGain = layer();
    const arpGain = layer(); const leadGain = layer();
    // Dotted-eighth feedback delay: arp + lead send straight in, wet to out.
    const delay = ac.createDelay(1); delay.delayTime.value = BGM_BEAT * 0.75;
    const feedback = ac.createGain(); feedback.gain.value = 0.34;
    const wet = ac.createGain(); wet.gain.value = 0.25;
    delay.connect(feedback); feedback.connect(delay);
    delay.connect(wet); wet.connect(out);
    const noiseBuffer = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.5), ac.sampleRate);
    const nd = noiseBuffer.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    // Approved-render voice: 10 ms linear attack, exponential decay.
    function tone(midi, t, dur, type, gain, dest) {
      const osc = ac.createOscillator(); const g = ac.createGain();
      osc.type = type; osc.frequency.setValueAtTime(bgmMidi(midi), t);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(gain, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g); g.connect(dest);
      osc.onended = () => { osc.disconnect(); g.disconnect(); };
      osc.start(t); osc.stop(t + dur + 0.05);
    }
    function noiseHit(t, dur, gain, type, freq, q = 0.8) {
      const src = ac.createBufferSource(); src.buffer = noiseBuffer;
      const filter = ac.createBiquadFilter();
      filter.type = type; filter.frequency.value = freq; filter.Q.value = q;
      const g = ac.createGain();
      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(filter); filter.connect(g); g.connect(drumGain);
      src.onended = () => { src.disconnect(); filter.disconnect(); g.disconnect(); };
      src.start(t, Math.random() * 0.2); src.stop(t + dur + 0.03);
    }
    function kick(t, peak = 0.9) {
      const osc = ac.createOscillator(); const g = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(150, t);
      osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      osc.connect(g); g.connect(drumGain);
      osc.onended = () => { osc.disconnect(); g.disconnect(); };
      osc.start(t); osc.stop(t + 0.3);
    }

    function scheduleBar(t, idx, intensity) {
      const bar = ((idx % 8) + 8) % 8;
      const [root, tones] = BGM_CHORDS[bar];
      const arena = intensity === 'arena';
      const lift = bar >= 4 ? 12 : 0;
      // --- pad: detuned saws through 1100 Hz lowpass ---
      tones.forEach((m) => [-6, 6].forEach((det) => {
        const osc = ac.createOscillator(); const g = ac.createGain();
        const f = ac.createBiquadFilter();
        osc.type = 'sawtooth'; osc.frequency.value = bgmMidi(m); osc.detune.value = det;
        f.type = 'lowpass'; f.frequency.value = 1100;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.045, t + 0.4);
        g.gain.setValueAtTime(0.045, t + BGM_BAR - 0.3);
        g.gain.linearRampToValueAtTime(0, t + BGM_BAR);
        osc.connect(f); f.connect(g); g.connect(padGain);
        osc.onended = () => { osc.disconnect(); f.disconnect(); g.disconnect(); };
        osc.start(t); osc.stop(t + BGM_BAR + 0.05);
      }));
      for (let s = 0; s < 16; s++) {
        const tt = t + s * BGM_BEAT * 0.25;
        if (s % 4 === 0) kick(tt);
        if (arena && s === 14) kick(tt, 0.45); // offbeat push into next bar
        if (s === 4 || s === 12) { // snare + clap layer + body
          noiseHit(tt, 0.16, 0.38, 'bandpass', 1900, 0.7);
          noiseHit(tt + 0.012, 0.12, 0.22, 'bandpass', 2600, 1.2);
          tone(64, tt, 0.09, 'triangle', 0.16, drumGain);
        }
        if (s % 4 === 2) noiseHit(tt, 0.09, 0.20, 'highpass', 7000); // open hat
        if (s % 2 === 1) noiseHit(tt, 0.035, 0.09, 'highpass', 9000); // closed 16ths
        if (s % 2 === 0) { // driving 8th bass: saw + sub sine
          tone(root + 12 + (s % 8 === 6 ? 12 : 0), tt, BGM_BEAT * 0.46, 'sawtooth', 0.16, bassGain);
          tone(root, tt, BGM_BEAT * 0.46, 'sine', 0.30, bassGain);
        }
        const arp = tones[s % 3] + 12 + lift + (s % 8 === 7 ? 12 : 0);
        tone(arp, tt, BGM_BEAT * 0.225, 'square', 0.07, delay);
        tone(arp, tt, BGM_BEAT * 0.225, 'square', 0.045, arpGain);
      }
      // --- lead notes whose start falls in this bar (timeline mod 32) ---
      BGM_LEAD.forEach(({ beat, midi, beats }) => {
        if (Math.floor(beat / 4) !== bar) return;
        const tt = t + (beat % 4) * BGM_BEAT;
        const dur = BGM_BEAT * beats * 0.95;
        tone(midi, tt, dur, 'square', 0.11, delay);
        tone(midi, tt, dur, 'square', 0.09, leadGain);
        tone(midi - 12, tt, dur, 'triangle', 0.07, leadGain);
        tone(midi + 12, tt, dur, 'square', 0.045, delay);
      });
    }

    function setIntensityGains(intensity, t) {
      const arena = intensity === 'arena';
      const ramp = (param, v) => {
        param.cancelScheduledValues(t);
        param.setValueAtTime(param.value, t);
        param.linearRampToValueAtTime(v, t + 0.35);
      };
      ramp(drumGain.gain, arena ? 1.05 : 1);
      ramp(bassGain.gain, arena ? 1.05 : 1);
      ramp(padGain.gain, 1);
      ramp(arpGain.gain, arena ? 1.2 : 1);
      ramp(leadGain.gain, arena ? 1.2 : 1);
      ramp(wet.gain, arena ? 0.29 : 0.25);
    }
    return { out, scheduleBar, setIntensityGains };
  }

  // Master chain shared by live + offline renders: gain -> compressor -> out.
  function makeMasterChain(ac) {
    const input = ac.createGain(); input.gain.value = 0.76;
    const comp = ac.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 8;
    comp.attack.value = 0.003; comp.release.value = 0.24;
    input.connect(comp); comp.connect(ac.destination);
    return input;
  }

  const bgm = (() => {
    let engine = null;
    let playing = false;
    let pausedHidden = false;
    let timer = null;
    let nextBarTime = 0;
    let barIndex = 0;
    let scheduledBars = 0;
    let intensity = 'normal';
    let pendingIntensity = null;

    function rampOut(ac, value, seconds = 0.6) {
      const t = ac.currentTime;
      engine.out.gain.cancelScheduledValues(t);
      engine.out.gain.setValueAtTime(engine.out.gain.value, t);
      engine.out.gain.linearRampToValueAtTime(value, t + seconds);
    }
    function schedule() {
      const ac = ensure(); if (!ac || !playing || !engine) return;
      while (nextBarTime < ac.currentTime + 0.7) {
        if (pendingIntensity && pendingIntensity !== intensity) {
          intensity = pendingIntensity; // lands exactly on a bar boundary
          engine.setIntensityGains(intensity, nextBarTime);
        }
        pendingIntensity = null;
        engine.scheduleBar(nextBarTime, barIndex, intensity);
        barIndex += 1;
        scheduledBars += 1;
        nextBarTime += BGM_BAR;
      }
    }
    return {
      start() {
        if (muted || document.hidden || playing) return;
        const ac = ensure(); if (!ac) return;
        if (!engine) engine = createBgmEngine(ac, master);
        engine.setIntensityGains(intensity, ac.currentTime);
        playing = true;
        pausedHidden = false;
        nextBarTime = ac.currentTime + 0.08;
        rampOut(ac, BGM_OUT_GAIN, 0.9);
        schedule();
        timer = setInterval(schedule, 200);
      },
      stop() {
        if (timer) clearInterval(timer);
        timer = null;
        playing = false;
        if (ctx && engine) rampOut(ctx, 0, 0.3);
      },
      onVisibility(hidden) {
        if (hidden) {
          if (playing) { pausedHidden = true; this.stop(); }
        } else if (pausedHidden && !muted) {
          this.start();
        }
      },
      setIntensity(name) {
        pendingIntensity = name === 'arena' ? 'arena' : 'normal';
        if (!playing) intensity = pendingIntensity;
      },
      state() {
        return {
          playing, pausedHidden, muted, intensity,
          ctxState: ctx ? ctx.state : 'none',
          tempo: BGM_TEMPO, key: 'F# minor', progression: 'F#m-D-A-E-F#m-D-A-E',
          loopBars: 8, scheduledBars, barIndex,
        };
      },
    };
  })();

  // Offline measurement renders (same engine + master chain as live).
  function bufferStats(buffer, startSec, endSec) {
    const sr = buffer.sampleRate;
    const a = Math.max(0, Math.floor(startSec * sr));
    const b = Math.min(buffer.length, Math.floor(endSec * sr));
    let sum = 0; let peak = 0; let n = 0;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const d = buffer.getChannelData(ch);
      for (let i = a; i < b; i++) { sum += d[i] * d[i]; const v = Math.abs(d[i]); if (v > peak) peak = v; n++; }
    }
    const rms = n ? Math.sqrt(sum / n) : 0;
    const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
    return { rmsDb: +db(rms).toFixed(2), peakDb: +db(peak).toFixed(2) };
  }
  async function bgmRenderOffline(intensity = 'normal') {
    const bars = 16; // two full loops; analyse the second (steady state)
    const dur = bars * BGM_BAR + 0.5;
    const ac = new OfflineAudioContext(2, Math.ceil(44100 * dur), 44100);
    const masterIn = makeMasterChain(ac);
    const engine = createBgmEngine(ac, masterIn);
    engine.out.gain.value = BGM_OUT_GAIN;
    engine.setIntensityGains(intensity, 0);
    for (let i = 0; i < bars; i++) engine.scheduleBar(i * BGM_BAR, i, intensity);
    const buffer = await ac.startRendering();
    const loopStart = 8 * BGM_BAR;
    const barRmsDb = [];
    for (let i = 0; i < 8; i++) {
      barRmsDb.push(bufferStats(buffer, loopStart + i * BGM_BAR, loopStart + (i + 1) * BGM_BAR).rmsDb);
    }
    return {
      intensity, tempo: BGM_TEMPO, loopSeconds: +(8 * BGM_BAR).toFixed(2),
      steady: bufferStats(buffer, loopStart, 16 * BGM_BAR),
      barRmsDb,
      loopBoundary: {
        before250ms: bufferStats(buffer, loopStart - 0.25, loopStart),
        after250ms: bufferStats(buffer, loopStart, loopStart + 0.25),
      },
    };
  }
  async function sfxHitRenderOffline() {
    const ac = new OfflineAudioContext(2, 44100, 44100);
    const masterIn = makeMasterChain(ac);
    noiseOn(ac, masterIn, { dur: 0.22, gain: 0.42, filterType: 'lowpass', from: 2600, to: 220 });
    toneOn(ac, masterIn, 105, { dur: 0.3, gain: 0.4, slideTo: 44 });
    noiseOn(ac, masterIn, { dur: 0.1, gain: 0.18, filterType: 'bandpass', from: 3200, q: 3, delay: 0.02 });
    const buffer = await ac.startRendering();
    return { hit1s: bufferStats(buffer, 0, 1), hitFirst300ms: bufferStats(buffer, 0, 0.3) };
  }

  return {
    get muted() { return muted; },
    toggleMute() {
      muted = !muted;
      try { localStorage.setItem('md-muted', muted ? '1' : '0'); } catch (e) { /* ignore */ }
      if (muted) bgm.stop();
      else { this.tap(); bgm.start(); }
      return muted;
    },
    bgmStart() { bgm.start(); },
    bgmVisibility(hidden) { bgm.onVisibility(hidden); },
    bgmIntensity(name) { bgm.setIntensity(name); },
    bgmState() { return bgm.state(); },
    bgmRenderOffline(intensity) { return bgmRenderOffline(intensity); },
    // Render one steady-state loop (second of two) as a base64 WAV for listening/QA.
    async bgmRenderWav(intensity = 'normal') {
      const bars = 16;
      const dur = bars * BGM_BAR + 0.5;
      const ac = new OfflineAudioContext(2, Math.ceil(44100 * dur), 44100);
      const masterIn = makeMasterChain(ac);
      const engine = createBgmEngine(ac, masterIn);
      engine.out.gain.value = BGM_OUT_GAIN;
      engine.setIntensityGains(intensity, 0);
      for (let i = 0; i < bars; i++) engine.scheduleBar(i * BGM_BAR, i, intensity);
      const buffer = await ac.startRendering();
      const sr = buffer.sampleRate;
      const start = Math.floor(8 * BGM_BAR * sr);
      const frames = Math.floor(8 * BGM_BAR * sr);
      const chans = [buffer.getChannelData(0), buffer.getChannelData(1)];
      const bytes = 44 + frames * 4;
      const ab = new ArrayBuffer(bytes);
      const v = new DataView(ab);
      const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      wstr(0, 'RIFF'); v.setUint32(4, bytes - 8, true); wstr(8, 'WAVEfmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
      v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
      wstr(36, 'data'); v.setUint32(40, frames * 4, true);
      let o = 44;
      for (let i = 0; i < frames; i++) {
        for (let ch = 0; ch < 2; ch++) {
          const s = Math.max(-1, Math.min(1, chans[ch][start + i]));
          v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
        }
      }
      const u8 = new Uint8Array(ab);
      let bin = '';
      for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return { intensity, seconds: +(frames / sr).toFixed(2), wavBase64: btoa(bin) };
    },
    sfxHitRenderOffline() { return sfxHitRenderOffline(); },
    tap() { tone(vary(660), { dur: 0.06, type: 'square', gain: 0.07, slideTo: 520 }); },
    checkin() { tone(880, { dur: 0.16, gain: 0.22 }); tone(1318, { dur: 0.24, gain: 0.22, delay: 0.11 }); },
    merge() {
      noise({ dur: 0.14, gain: 0.32, filterType: 'bandpass', from: vary(1900), q: 2.2 });
      tone(vary(240), { dur: 0.22, type: 'square', gain: 0.14, slideTo: 120 });
      [1046, 1318, 1568].forEach((f, i) => tone(f, { dur: 0.2, gain: 0.13, delay: 0.09 + i * 0.07 }));
    },
    whoosh() { noise({ dur: 0.38, gain: 0.2, filterType: 'bandpass', from: 380, to: 2400, q: 1.4 }); },
    hit() {
      noise({ dur: 0.22, gain: 0.42, filterType: 'lowpass', from: vary(2600), to: 220 });
      tone(vary(105), { dur: 0.3, gain: 0.4, slideTo: 44 });
      noise({ dur: 0.1, gain: 0.18, filterType: 'bandpass', from: vary(3200), q: 3, delay: 0.02 });
    },
    victory() { [523, 659, 784, 1046].forEach((f, i) => tone(f, { dur: 0.26, type: 'triangle', gain: 0.26, delay: i * 0.12 })); },
    defeat() {
      [392, 311, 262].forEach((f, i) => tone(f, { dur: 0.3, type: 'triangle', gain: 0.24, delay: i * 0.16 }));
      tone(70, { dur: 0.45, gain: 0.32, slideTo: 38, delay: 0.1 });
    },
    shield() {
      tone(1568, { dur: 0.35, gain: 0.2 });
      tone(2093, { dur: 0.4, gain: 0.13, delay: 0.05 });
      noise({ dur: 0.3, gain: 0.1, filterType: 'highpass', from: 5000 });
    },
    draw(rarity) {
      const big = rarity === 'Ethereal' || rarity === 'Legendary';
      const notes = big ? [784, 988, 1175, 1568, 1976, 2349] : [880, 1175, 1568];
      notes.forEach((f, i) => tone(f, { dur: 0.24, gain: 0.16, delay: i * 0.08 }));
      if (rarity === 'Ethereal') {
        tone(2637, { dur: 0.6, gain: 0.16, delay: 0.5 });
        noise({ dur: 0.7, gain: 0.07, filterType: 'highpass', from: 7000, delay: 0.15 });
      }
    },
    error() { tone(150, { dur: 0.18, type: 'sawtooth', gain: 0.16, slideTo: 110 }); },
  };
})();

// ---------- art helpers ----------
function partIconSrc(part) {
  return asset(`icon-${String(part.type || 'gear').toLowerCase()}`);
}
function rarityClass(rarity) {
  return `rarity-${String(rarity || 'common').toLowerCase()}`;
}
function heroArtSrc() {
  return asset(state.profile && state.profile.equippedEthereal > 0 ? 'hero-ethereal' : 'hero');
}
/**
 * Paint the equipped-Ethereal form everywhere it shows (Home hero + Arena
 * own-mech), tiered by equipped count: x1 crystal glow, x2 stronger aura,
 * x3 max aura. Called from renderProfile (every server user record) and
 * renderBattlePreview, so equip/unequip/draw/forge/merge update it at once.
 */
function applyHeroForm() {
  const count = state.profile ? Math.min(3, state.profile.equippedEthereal || 0) : 0;
  const src = asset(count > 0 ? 'hero-ethereal' : 'hero');
  const heroImg = $('heroImg');
  if (heroImg && heroImg.src !== src) heroImg.src = src;
  const battleImg = $('battleHeroImg');
  if (battleImg && battleImg.src !== src) battleImg.src = src;
  const card = $('heroCard');
  if (card) {
    card.classList.toggle('ethereal-form', count > 0);
    [1, 2, 3].forEach((n) => card.classList.toggle(`ethereal-tier-${n}`, count === n));
    card.dataset.etherealCount = String(count);
  }
  const stage = $('battleStage');
  if (stage) {
    stage.classList.toggle('ethereal-form', count > 0);
    [1, 2, 3].forEach((n) => stage.classList.toggle(`ethereal-tier-${n}`, count === n));
  }
  const form = $('heroForm');
  if (form) {
    form.textContent = count > 0 ? `✦ ETHEREAL FORM ×${count}` : 'BASE FORM';
    form.classList.toggle('ethereal', count > 0);
  }
  const battleForm = $('battleForm');
  if (battleForm) {
    battleForm.hidden = count === 0;
    battleForm.textContent = `✦ ETHEREAL FORM ×${count}`;
    battleForm.classList.toggle('ethereal', count > 0);
  }
  return count;
}
/** Deterministic rival art from the rival's server name (same rival = same mech). */
function rivalArtFor(rivalName) {
  let h = 0;
  const s = String(rivalName || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return RIVAL_ART[Math.abs(h) % RIVAL_ART.length];
}
function bestRarity(parts) {
  return parts.reduce((best, p) => (RARITY_ORDER.indexOf(p.rarity) > RARITY_ORDER.indexOf(best) ? p.rarity : best), 'Common');
}
function partLabel(p) {
  return `${p.rarity} ${p.type} — P${p.power} S${p.speed} A${p.armor}${p.ability ? ` · ${p.ability}` : ''}${p.equipped ? ' · EQUIPPED' : ''}`;
}
/** Painted part card. selectable=true renders the merge checkbox label. */
function partCardHTML(p, { selectable = false, equipButton = false } = {}) {
  const inner = `
    <img class="part-icon" src="${partIconSrc(p)}" alt="${escapeHtml(p.type)}" loading="lazy">
    <span class="part-rarity">${escapeHtml(p.rarity)}</span>
    <span class="part-type">${escapeHtml(p.type)}</span>
    <span class="part-stats"><span>⚔ <b>${p.power}</b></span><span>💨 <b>${p.speed}</b></span><span>🛡 <b>${p.armor}</b></span></span>
    ${p.ability ? `<span class="part-ability">✦ ${escapeHtml(p.ability)}${p.equipped ? ' · EQUIPPED' : ''}</span>` : ''}
    ${equipButton && p.rarity === 'Ethereal'
      ? `<button type="button" class="equip-btn${p.equipped ? ' equipped' : ''}" data-equip-id="${escapeHtml(p.id)}" data-equip="${p.equipped ? '0' : '1'}">${p.equipped ? 'Equipped as core ✓' : 'Equip as core'}</button>`
      : ''}`;
  if (selectable) {
    // Merge caps at Legendary: Legendary/Ethereal cards are not selectable.
    const mergeLocked = p.rarity === 'Legendary' || p.rarity === 'Ethereal';
    if (mergeLocked) {
      return `<label class="part-card ${rarityClass(p.rarity)} merge-locked" data-merge-locked="${escapeHtml(p.rarity)}" title="Merge caps at Legendary — Ethereal is forged, not merged"><span class="part-check locked" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>${inner}</label>`;
    }
    const checked = state.selected.has(p.id) ? 'checked' : '';
    const selected = state.selected.has(p.id) ? ' selected' : '';
    return `<label class="part-card ${rarityClass(p.rarity)}${selected}"><input type="checkbox" data-part-id="${escapeHtml(p.id)}" ${checked}><span class="part-check">✓</span>${inner}</label>`;
  }
  return `<div class="part-card ${rarityClass(p.rarity)}">${inner}</div>`;
}
function partChipHTML(p) {
  return `<span class="part-chip ${rarityClass(p.rarity)}"><img src="${partIconSrc(p)}" alt="">${escapeHtml(p.rarity)} ${escapeHtml(p.type)} · P${p.power}</span>`;
}

// ---------- part reveal overlay (presentation only) ----------
const RARITY_RAY = {
  Common: 'rgba(156,163,175,0.16)', Rare: 'rgba(56,189,248,0.22)', Epic: 'rgba(192,132,252,0.26)',
  Legendary: 'rgba(251,191,36,0.3)', Ethereal: 'rgba(232,121,249,0.34)',
};
function spawnSparks(rarity) {
  if (REDUCED_MOTION) return;
  const overlay = $('revealOverlay');
  const colors = { Common: '#d1d5db', Rare: '#38bdf8', Epic: '#c084fc', Legendary: '#fbbf24', Ethereal: '#e879f9' };
  for (let i = 0; i < 22; i++) {
    const s = document.createElement('span');
    s.className = 'spark';
    const angle = Math.random() * Math.PI * 2;
    const dist = 90 + Math.random() * 190;
    s.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
    s.style.setProperty('--dy', `${Math.sin(angle) * dist}px`);
    s.style.background = colors[rarity] || '#fff';
    s.style.boxShadow = `0 0 10px ${colors[rarity] || '#fff'}`;
    overlay.appendChild(s);
    setTimeout(() => s.remove(), 1100);
  }
}
function showReveal({ title, parts, sub }) {
  try {
    const best = bestRarity(parts);
    $('revealTitle').textContent = title;
    const box = $('revealParts');
    box.className = `reveal-parts${parts.length > 3 ? ' many' : ''}`;
    box.innerHTML = parts.map((p, i) => partCardHTML(p).replace('class="part-card', `style="animation-delay:${i * 0.09}s" class="part-card`)).join('');
    $('revealSub').textContent = sub || '';
    $('revealRays').style.background =
      `repeating-conic-gradient(from 0deg, ${RARITY_RAY[best]} 0deg 7deg, transparent 7deg 16deg)`;
    $('revealOverlay').hidden = false;
    spawnSparks(best);
  } catch (e) { console.error('reveal failed (non-fatal):', e); }
}
function hideReveal() { $('revealOverlay').hidden = true; }

// ---------- Pi SDK ----------
function loadPiSdk() {
  return new Promise((resolve) => {
    if (window.Pi) return resolve(true);
    const s = document.createElement('script');
    s.src = PI_SDK_URL;
    s.onload = () => resolve(!!window.Pi);
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}

async function initPi() {
  const status = await api('/api/status').catch(() => ({ sandbox: true }));
  state.sandbox = status.sandbox !== false;
  state.serverKeyConfigured = !!status.serverKeyConfigured;
  $('envBadge').textContent = state.sandbox ? 'SANDBOX' : 'LIVE';
  $('envBadge').title = state.sandbox ? 'Sandbox — no real Pi' : 'Live — real Pi';

  const sdkLoaded = await loadPiSdk();
  if (sdkLoaded && window.Pi) {
    try {
      window.Pi.init({ version: '2.0', sandbox: state.sandbox });
      state.piReady = true;
      $('piStatusTitle').textContent = 'Pi SDK loaded';
      $('piStatusText').textContent = state.sandbox
        ? 'Pi SDK ready in Sandbox mode — sign in inside Pi Browser to test auth and payments without moving real Pi.'
        : 'Pi SDK ready (live mode) — sign in inside Pi Browser. Payments move real Pi.';
      $('signInBtn').disabled = false;
    } catch (e) {
      $('piStatusTitle').textContent = 'Pi SDK failed to initialise';
      $('piStatusText').textContent = String(e && e.message || e);
    }
  } else {
    // PiNet / regular browser: browse-only. Nothing here calls Pi.*.
    $('piStatusTitle').textContent = 'Browsing without Pi Browser (PiNet view)';
    $('piStatusText').textContent = 'You can read everything and try the game as a guest. To sign in, check in, or pay with Pi, open this page in Pi Browser and create a Pi account.';
  }
  await refreshLeaderboard();
  await refreshPool();
}

/** Complete an interrupted payment found by the SDK (required by Pi docs). */
async function onIncompletePaymentFound(payment) {
  try {
    if (!state.user) return;
    await api('/api/payment-complete', {
      method: 'POST',
      body: {
        paymentId: payment.identifier,
        txid: payment.transaction && payment.transaction.txid,
        uid: state.user.uid,
        username: state.user.username,
      },
    });
  } catch (e) {
    console.error('incomplete payment could not be completed:', e);
  }
}

async function signIn() {
  if (!state.piReady) return;
  msg($('authState'), 'Opening Pi sign-in…');
  try {
    const auth = await window.Pi.authenticate(
      ['username', 'payments', 'wallet_address'],
      onIncompletePaymentFound,
    );
    // Verify server-side: POST /api/me. Never trust auth.user on its own.
    const verified = await api('/api/me', { method: 'POST', body: { accessToken: auth.accessToken } });
    if (!verified.verified) {
      msg($('authState'), `Signed in with Pi, but the backend could not verify you: ${verified.note || 'unknown reason'}`, true);
      sfx.error();
      return;
    }
    state.accessToken = auth.accessToken;
    state.user = { uid: verified.uid, username: verified.username, verified: true, guest: false };
    $('authState').textContent = `Signed in as ${verified.username} (Pi-verified${verified.mock ? ', sandbox mock' : ''}).`;
    sfx.checkin();
    afterSignedIn();
  } catch (e) {
    msg($('authState'), `Pi sign-in failed: ${e && e.message || e}`, true);
    sfx.error();
  }
}

function signInAsGuest() {
  let guest = JSON.parse(localStorage.getItem('md-guest') || 'null');
  if (!guest) {
    guest = { uid: 'guest-' + Math.random().toString(36).slice(2, 10), username: 'Guest' };
    localStorage.setItem('md-guest', JSON.stringify(guest));
  }
  state.user = { ...guest, verified: false, guest: true };
  $('authState').textContent = 'Guest preview — progress is stored locally under a guest id, not a Pi account. Sign in with Pi to keep it.';
  afterSignedIn();
}

function afterSignedIn() {
  $('signInBtn').disabled = true;
  $('guestBtn').disabled = true;
  $('checkinBtn').disabled = false;
  $('battleFindBtn').disabled = false;
  $('forgeBtn').disabled = false;
  $('listBtn').disabled = false;
  updateDrawBuy();
  $('profileBox').hidden = false;
  refreshAll();
}

function refreshAll() {
  refreshProfile();
  refreshInventory();
  refreshDraw();
  refreshShop();
  refreshLeaderboard();
  refreshPool();
}

// ---------- profile / check-in / leaderboard / pool ----------
function renderProfile(user) {
  if (!user) return;
  state.profile = user;
  $('profileName').textContent = user.username;
  $('profileStreak').textContent = `${user.streak} day${user.streak === 1 ? '' : 's'} (best ${user.bestStreak})`;
  $('profileBest').textContent = user.bestStreak;
  $('profilePoints').textContent = user.points;
  $('profileMachine').textContent = user.hasMachine ? 'Base Machine' : 'No machine yet — check in!';
  $('profileParts').textContent = `${user.partsCount} / ${user.inventoryCap}`;
  $('profilePower').textContent = user.machinePower;
  $('profileFragments').textContent = user.fragments;
  $('profileWins').textContent = `${user.wins}–${user.losses} (streak ${user.winStreak}, weekly ${user.weeklyWins})`;
  $('profileFate').textContent = `${user.drawsWithoutEthereal} draws since Ethereal (Legendary+ in ${Math.max(0, 11 - user.drawsWithoutEthereal)}, Ethereal in ${Math.max(0, 31 - user.drawsWithoutEthereal)})`;
  $('profileBalance').textContent = `${user.piBalance.toFixed(2)} π`;
  // Cosmic Forge HUD / hero (presentation of the same record).
  $('hudName').textContent = user.username;
  $('hudStreak').textContent = user.streak;
  $('hudPoints').textContent = user.points;
  $('hudFragments').textContent = user.fragments;
  $('heroPower').textContent = user.machinePower;
  applyHeroForm();
  $('streakFill').style.width = `${Math.min(100, (user.streak / 14) * 100)}%`;
  const milestones = [[3, 'Rare'], [7, 'Epic'], [14, 'Legendary']];
  const next = milestones.find(([day]) => user.streak < day);
  $('streakCaption').textContent = user.streak >= 14
    ? '🔥 Day 14+ streak — Legendary milestone reached, drops are random again. Keep the flame alive!'
    : next
      ? `🔥 Day ${user.streak} streak — next milestone: day ${next[0]} → guaranteed ${next[1]} (${next[0] - user.streak} day${next[0] - user.streak === 1 ? '' : 's'} to go).`
      : 'Streak milestones: day 3 → Rare, day 7 → Epic, day 14 → Legendary.';
  $('fateFill').style.width = `${Math.min(100, (user.drawsWithoutEthereal / 31) * 100)}%`;
  updateTabBadges(user);
}

async function refreshProfile() {
  if (!state.user) return;
  // The profile is returned by check-in; refresh it cheaply via a no-op
  // check-in read: if already claimed today it returns the current record.
  try {
    const r = await api('/api/checkin', { method: 'POST', body: { uid: state.user.uid, username: state.user.username } });
    renderProfile(r.user);
    // This read claims the day if it was unclaimed — if it just granted the
    // daily part, show the same reveal the check-in button would have.
    if (!r.alreadyClaimed && r.part) {
      sfx.checkin();
      showReveal({
        title: r.part.rarity === 'Legendary' ? '✨ LEGENDARY PART! ✨' : 'DAILY PART',
        parts: [r.part],
        sub: `+${r.bonus} points · 🔥 day ${r.user.streak} streak`,
      });
      refreshInventory();
    }
  } catch (e) { /* profile refresh is best-effort */ }
}

async function checkin() {
  if (!state.user) return;
  try {
    const r = await api('/api/checkin', { method: 'POST', body: { uid: state.user.uid, username: state.user.username } });
    renderProfile(r.user);
    msg($('checkinMsg'), r.alreadyClaimed
      ? `Already checked in today — streak ${r.user.streak}, come back tomorrow (UTC).`
      : `Checked in! Streak ${r.user.streak}, +${r.bonus} points${r.part ? `, new ${r.part.rarity} ${r.part.type} (P${r.part.power} S${r.part.speed} A${r.part.armor})` : ''}${r.inventoryFull ? ' — inventory full, no part this time.' : ''}`);
    if (!r.alreadyClaimed) {
      sfx.checkin();
      if (r.part) {
        showReveal({
          title: r.part.rarity === 'Legendary' ? '✨ LEGENDARY PART! ✨' : 'DAILY PART',
          parts: [r.part],
          sub: `+${r.bonus} points · 🔥 day ${r.user.streak} streak`,
        });
      }
    }
    await refreshInventory();
    await refreshLeaderboard();
  } catch (e) {
    msg($('checkinMsg'), `Check-in failed: ${e.message}`, true);
    sfx.error();
  }
}

async function refreshLeaderboard() {
  try {
    const r = await api('/api/leaderboard?limit=20');
    const medals = ['🥇', '🥈', '🥉'];
    $('leaderboard').innerHTML = r.matchRanking.length
      ? r.matchRanking.map((u, i) => `<li class="${i < 3 ? `top${i + 1}` : ''}"><span class="rank">${medals[i] || u.rank}</span><span class="lb-main"><span class="lb-name">${escapeHtml(u.username)}</span><br><span class="lb-sub">${u.wins}–${u.losses} · Power ${u.machinePower} · ${u.points} pts</span></span><span class="lb-wins">${u.weeklyWins} win${u.weeklyWins === 1 ? '' : 's'}</span></li>`).join('')
      : '<li>No Pioneers yet — be the first to check in.</li>';
  } catch (e) {
    $('leaderboard').innerHTML = '<li>Leaderboard unavailable.</li>';
  }
}

async function refreshPool() {
  try {
    const p = await api('/api/pool');
    $('poolText').textContent = `💰 Reward pool: ${p.totalPi.toFixed(2)} π total (10% of every pay draw) · ${p.paidOutPi.toFixed(2)} π paid out so far. Weekly top 3 split 10% of the pool (5% / 3% / 2%).`;
  } catch (e) {
    $('poolText').textContent = 'Reward pool unavailable.';
  }
}

// ---------- inventory / merge / equip ----------
const PART_SORTS = {
  power: (p) => p.power,
  speed: (p) => p.speed,
  armor: (p) => p.armor,
  total: (p) => p.power + p.speed + p.armor,
};
/** Grouped inventory: rarity sections (Ethereal first), sorted within each
 *  group by the chosen stat, collapsible, compact 2-col cards. Selection
 *  and equip survive re-renders because they live in state / server. */
function renderInventoryList() {
  const list = $('inventoryList');
  const parts = state.parts || [];
  $('partsCount').textContent = parts.length ? `${parts.length} part${parts.length === 1 ? '' : 's'}` : '';
  if (!parts.length) {
    list.innerHTML = '<p>No parts yet — check in to get your first part.</p>';
    updateMergeBtn();
    return;
  }
  if (!state.collapsedGroups) {
    // First render: fold the bulky low rarities so 50 parts stay scannable.
    state.collapsedGroups = new Set();
    ['Common', 'Rare'].forEach((r) => {
      if (parts.filter((p) => p.rarity === r).length > 8) state.collapsedGroups.add(r);
    });
  }
  const key = PART_SORTS[state.partsSort] || PART_SORTS.power;
  const groups = [...RARITY_ORDER].reverse()
    .map((rarity) => ({
      rarity,
      parts: parts.filter((p) => p.rarity === rarity)
        .sort((a, b) => key(b) - key(a) || b.power - a.power || b.speed - a.speed),
    }))
    .filter((g) => g.parts.length);
  list.innerHTML = groups.map((g) => {
    const collapsed = state.collapsedGroups.has(g.rarity);
    const best = g.parts[0];
    return `<section class="part-group ${rarityClass(g.rarity)}${collapsed ? ' collapsed' : ''}" data-rarity="${g.rarity}">
      <button type="button" class="part-group-head" data-group-toggle="${g.rarity}" aria-expanded="${!collapsed}">
        <span class="pg-name">${g.rarity}</span>
        <span class="pg-count">×${g.parts.length}</span>
        <span class="pg-best">best ⚔ ${best.power} · 💨 ${best.speed} · 🛡 ${best.armor}</span>
        <span class="pg-chevron" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
      </button>
      <div class="part-grid" ${collapsed ? 'hidden' : ''}>
        ${g.parts.map((p) => partCardHTML(p, { selectable: true, equipButton: true })).join('')}
      </div>
    </section>`;
  }).join('');
  list.querySelectorAll('[data-group-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = btn.dataset.groupToggle;
      if (state.collapsedGroups.has(r)) state.collapsedGroups.delete(r);
      else state.collapsedGroups.add(r);
      sfx.tap();
      renderInventoryList();
    });
  });
  list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(cb.dataset.partId); else state.selected.delete(cb.dataset.partId);
      cb.closest('.part-card').classList.toggle('selected', cb.checked);
      sfx.tap();
      updateMergeBtn();
    });
  });
  list.querySelectorAll('.equip-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleEquip(btn.dataset.equipId, btn.dataset.equip === '1');
    });
  });
  list.querySelectorAll('.merge-locked').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.equip-btn')) return;
      msg($('mergeMsg'), card.dataset.mergeLocked === 'Legendary'
        ? 'Legendary is the merge cap — forge it with 5 Blueprint Fragments to make an Ethereal.'
        : 'Ethereal cannot merge — equip it as a core instead.', true);
      sfx.error();
    });
  });
  updateMergeBtn();
}

async function refreshInventory() {
  if (!state.user) return;
  try {
    const r = await api(`/api/inventory?uid=${encodeURIComponent(state.user.uid)}`);
    state.parts = r.parts;
    // Drop selections that no longer exist or can no longer merge.
    const mergeable = new Set(r.parts
      .filter((p) => p.rarity !== 'Legendary' && p.rarity !== 'Ethereal')
      .map((p) => p.id));
    state.selected = new Set([...state.selected].filter((id) => mergeable.has(id)));
    renderProfile(r.user);
    renderInventoryList();
    // Forge select: Legendary parts only.
    const legs = r.parts.filter((p) => p.rarity === 'Legendary');
    $('forgeSelect').innerHTML = legs.length
      ? legs.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(partLabel(p))}</option>`).join('')
      : '<option value="">(no Legendary part yet)</option>';
    // Shop list select: any part.
    $('listPartSelect').innerHTML = r.parts.length
      ? r.parts.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(partLabel(p))}</option>`).join('')
      : '<option value="">(no parts yet)</option>';
    updateMergeBtn();
  } catch (e) {
    $('inventoryList').innerHTML = '<p>Inventory unavailable.</p>';
  }
}

function updateMergeBtn() {
  $('mergeBtn').disabled = state.selected.size !== 2;
  $('selectedCount').textContent = state.selected.size ? `${state.selected.size} selected` : '';
}

async function mergeSelected() {
  if (!state.user || state.selected.size !== 2) return;
  const partIds = [...state.selected];
  try {
    const r = await api('/api/merge', { method: 'POST', body: { uid: state.user.uid, username: state.user.username, partIds, mergeId: crypto.randomUUID() } });
    state.selected.clear();
    renderProfile(r.user);
    msg($('mergeMsg'), `Merged! New ${r.result.rarity} ${r.result.type} (P${r.result.power} S${r.result.speed} A${r.result.armor}), +${r.points} points.`);
    sfx.merge();
    showReveal({ title: 'MERGE COMPLETE', parts: [r.result], sub: `+${r.points} points` });
    await refreshInventory();
    await refreshLeaderboard();
  } catch (e) {
    msg($('mergeMsg'), `Merge failed: ${e.message}`, true);
    sfx.error();
  }
}

async function toggleEquip(partId, equip) {
  if (!state.user) return;
  try {
    const r = await api('/api/equip', { method: 'POST', body: { uid: state.user.uid, username: state.user.username, partId, equip } });
    renderProfile(r.user);
    msg($('equipMsg'), equip ? `Equipped ${r.part.rarity} ${r.part.type} (${r.part.ability}).` : `Unequipped ${r.part.rarity} ${r.part.type}.`);
    if (equip) sfx.shield(); else sfx.tap();
    await refreshInventory();
  } catch (e) {
    msg($('equipMsg'), `Equip failed: ${e.message}`, true);
    sfx.error();
  }
}

// ---------- battle / forge ----------
// Battle is 2 steps: preview the enemy FIRST, then choose — fight, reroll
// the opponent once, or (after the reroll) surrender for -25 pts and keep
// your parts. All buttons stay disabled until the preview loads.
let currentMatch = null; // { matchId, rival, rerollsLeft, ... } from /api/battle preview

function setBattleButtons({ find, fight, reroll, surrender }) {
  $('battleFindBtn').disabled = !find;
  $('battleFightBtn').disabled = !fight;
  $('battleRerollBtn').disabled = !reroll;
  $('battleSurrenderBtn').disabled = !surrender;
  $('battleSurrenderBtn').hidden = !surrender;
}

function hpWidth(score, otherScore) {
  const total = Math.max(1, score + otherScore);
  return Math.max(18, Math.min(100, Math.round((score / total) * 100)));
}

function restartAnimation(el, className) {
  el.classList.remove(className);
  void el.offsetWidth; // reflow so the animation restarts
  el.classList.add(className);
}

function renderBattlePreview(r, { animateIn = true } = {}) {
  currentMatch = r;
  $('battlePreview').hidden = false;
  $('battleResult').hidden = true;
  const art = rivalArtFor(r.rival.name);
  const heroImg = $('battleHeroImg');
  const rivalImg = $('battleRivalImg');
  applyHeroForm(); // own-mech art + Ethereal badge/aura match equipped cores
  rivalImg.src = asset(art.img);
  heroImg.classList.remove('defeated', 'stagger-me', 'lunge-me');
  rivalImg.classList.remove('defeated', 'stagger-foe', 'lunge-foe');
  $('battleVs').style.opacity = '1';
  $('battleEnemyName').textContent = `${art.name} · ${r.rival.name}`;
  $('battleEnemyName').title = art.epithet;
  $('battleEnemyPower').textContent = r.rival.power;
  $('battleEnemySpeed').textContent = r.rival.speed;
  $('battleEnemyArmor').textContent = r.rival.armor;
  $('battleEnemyScore').textContent = r.rival.score;
  $('battleEnemyParts').innerHTML =
    `<span class="ep-label">${escapeHtml(art.epithet.toUpperCase())} · TOP PARTS</span>` +
    r.rival.topParts.map(partChipHTML).join('');
  $('battleMyPower').textContent = r.myPower;
  $('battleMySpeed').textContent = r.mySpeed;
  $('battleMyArmor').textContent = r.myArmor;
  $('battleMyScore').textContent = r.myScore;
  $('myHpFill').style.width = `${hpWidth(r.myScore, r.rival.score)}%`;
  $('foeHpFill').style.width = `${hpWidth(r.rival.score, r.myScore)}%`;
  $('battleStakes').textContent =
    `⚠ Lose and ${art.name} takes one of your parts · Win: +1 part, +1 Blueprint Fragment`;
  $('battleRerollBtn').textContent = r.rerollsLeft > 0 ? `Reroll opponent (${r.rerollsLeft} left)` : 'Reroll opponent (used)';
  $('battleRerollNote').textContent = r.rerollsLeft > 0
    ? 'You get 1 reroll per match. Surrender unlocks after you use it.'
    : 'Reroll used — you can fight, or surrender (−25 pts, keep your parts).';
  setBattleButtons({ find: false, fight: true, reroll: r.rerollsLeft > 0, surrender: r.rerollsLeft === 0 });
  if (animateIn && !REDUCED_MOTION) {
    restartAnimation(heroImg, 'slide-in-me');
    restartAnimation(rivalImg, 'slide-in-foe');
    restartAnimation($('battleVs'), 'pop');
  }
}

async function findOpponent() {
  if (!state.user) return;
  setBattleButtons({ find: false, fight: false, reroll: false, surrender: false });
  msg($('battleMsg'), 'Finding an opponent…');
  try {
    const r = await api('/api/battle', { method: 'POST', body: { action: 'preview', uid: state.user.uid, username: state.user.username } });
    renderBattlePreview(r);
    sfx.whoosh();
    msg($('battleMsg'), `Enemy spotted: ${r.rival.name} — Power ${r.rival.power} vs your ${r.myPower}. Fight, reroll, or (after the reroll) surrender.`);
  } catch (e) {
    msg($('battleMsg'), `No opponent: ${e.message}`, true);
    sfx.error();
    setBattleButtons({ find: true, fight: false, reroll: false, surrender: false });
  }
}

async function rerollOpponent() {
  if (!state.user || !currentMatch) return;
  setBattleButtons({ find: false, fight: false, reroll: false, surrender: false });
  try {
    const r = await api('/api/battle', { method: 'POST', body: { action: 'reroll', matchId: currentMatch.matchId, uid: state.user.uid, username: state.user.username } });
    renderBattlePreview(r);
    sfx.whoosh();
    msg($('battleMsg'), `New opponent: ${r.rival.name} — Power ${r.rival.power} vs your ${r.myPower}. Reroll used — fight, or surrender (−25 pts).`);
  } catch (e) {
    msg($('battleMsg'), `Reroll failed: ${e.message}`, true);
    sfx.error();
    if (currentMatch) renderBattlePreview(currentMatch, { animateIn: false });
  }
}

function battleResultMsg(r) {
  return r.won
    ? `You won vs ${r.rivalName}! Score ${r.myScore}–${r.rivalScore}. ${r.partWon ? `Took their ${r.partWon.rarity} ${r.partWon.type}.` : 'Inventory full — no spoils part.'} +Blueprint Fragment(s): ${r.fragments} total.`
    : `You lost vs ${r.rivalName}. Score ${r.myScore}–${r.rivalScore}. ${r.shieldSaved ? 'Shield saved your part this time.' : r.partLost ? `Lost your ${r.partLost.rarity} ${r.partLost.type}.` : 'No part to lose.'}`;
}

function showBattleBanner(html, kind) {
  const banner = $('battleResult');
  banner.className = `battle-result${kind ? ` ${kind}` : ''}`;
  banner.innerHTML = html;
  banner.hidden = false;
}

/**
 * Fight presentation. The server has ALREADY decided the outcome before this
 * runs; animation only dramatizes it. Any failure here must never hide the
 * result — callers show the banner/message in a finally-style path.
 */
async function playBattleAnimation(r) {
  const heroImg = $('battleHeroImg');
  const rivalImg = $('battleRivalImg');
  const stage = $('battleStage');
  const flash = $('hitFlash');
  $('battleVs').style.opacity = '0';

  const strike = async (attacker, lungeClass) => {
    restartAnimation(attacker, lungeClass);
    await sleep(240);
    sfx.hit();
    restartAnimation(flash, 'flash');
    restartAnimation(stage, 'shaking');
    await sleep(320);
  };

  sfx.whoosh();
  await strike(heroImg, 'lunge-me');
  await strike(rivalImg, 'lunge-foe');
  await strike(r.won ? heroImg : rivalImg, r.won ? 'lunge-me' : 'lunge-foe');

  // Health bars drain by the score gap; loser collapses.
  const winnerHp = Math.max(35, hpWidth(Math.max(r.myScore, r.rivalScore), Math.min(r.myScore, r.rivalScore)));
  $('myHpFill').style.width = `${r.won ? winnerHp : 6}%`;
  $('foeHpFill').style.width = `${r.won ? 6 : winnerHp}%`;
  const loser = r.won ? rivalImg : heroImg;
  loser.classList.add('defeated', r.won ? 'stagger-foe' : 'stagger-me');
  await sleep(750);

  if (r.won) sfx.victory();
  else if (r.shieldSaved) sfx.shield();
  else sfx.defeat();
}

function battleBannerHTML(r) {
  const part = r.won ? r.partWon : r.partLost;
  const partLine = part
    ? `<div class="result-part"><img src="${partIconSrc(part)}" alt=""><span>${r.won ? 'Won' : 'Lost'}: ${escapeHtml(part.rarity)} ${escapeHtml(part.type)} · P${part.power}</span></div>`
    : '';
  if (r.won) {
    return {
      kind: '',
      html: `<div class="result-title win">VICTORY!</div>
        <div class="result-line">Score ${r.myScore}–${r.rivalScore} vs ${escapeHtml(r.rivalName)}</div>
        ${partLine || '<div class="result-line">Inventory full — no spoils part.</div>'}
        <div class="result-line">🧩 Blueprint Fragments: ${r.fragments} total</div>`,
    };
  }
  if (r.shieldSaved) {
    return {
      kind: 'shield',
      html: `<div class="result-title shield-t">SHIELD SAVED YOU</div>
        <div class="result-line">Score ${r.myScore}–${r.rivalScore} vs ${escapeHtml(r.rivalName)}</div>
        <div class="result-line">🛡 Your Ethereal Shield kept your part this time.</div>`,
    };
  }
  return {
    kind: 'defeat',
    html: `<div class="result-title lose">DEFEAT</div>
      <div class="result-line">Score ${r.myScore}–${r.rivalScore} vs ${escapeHtml(r.rivalName)}</div>
      ${partLine || '<div class="result-line">No part to lose.</div>'}`,
  };
}

async function fightMatch() {
  if (!state.user || !currentMatch) return;
  setBattleButtons({ find: false, fight: false, reroll: false, surrender: false });
  try {
    const r = await api('/api/battle', { method: 'POST', body: { action: 'fight', matchId: currentMatch.matchId, battleId: crypto.randomUUID(), uid: state.user.uid, username: state.user.username } });
    renderProfile(r.user);
    try {
      await playBattleAnimation(r);
    } catch (animErr) {
      console.error('battle animation failed (result still shown):', animErr);
    }
    const banner = battleBannerHTML(r);
    showBattleBanner(banner.html, banner.kind);
    $('battleRerollNote').textContent = 'Free battle used for today — come back tomorrow (UTC).';
    msg($('battleMsg'), `${battleResultMsg(r)} Free battle used — come back tomorrow (UTC).`);
    currentMatch = null;
    await refreshInventory();
    await refreshLeaderboard();
  } catch (e) {
    msg($('battleMsg'), `Fight failed: ${e.message}`, true);
    sfx.error();
    if (currentMatch) renderBattlePreview(currentMatch, { animateIn: false });
  }
}

async function surrenderMatch() {
  if (!state.user || !currentMatch) return;
  if (!confirm('Surrender? You lose 25 points, but you keep all your parts. Your free battle for today is used.')) return;
  setBattleButtons({ find: false, fight: false, reroll: false, surrender: false });
  try {
    const r = await api('/api/battle', { method: 'POST', body: { action: 'surrender', matchId: currentMatch.matchId, uid: state.user.uid, username: state.user.username } });
    renderProfile(r.user);
    sfx.defeat();
    $('battleVs').style.opacity = '0';
    showBattleBanner(
      `<div class="result-title lose">SURRENDERED</div>
       <div class="result-line">−${r.pointsLost} points (now ${r.points}) · all parts kept</div>
       <div class="result-line">Free battle used — come back tomorrow (UTC).</div>`,
      'defeat',
    );
    $('battleRerollNote').textContent = 'Free battle used for today — come back tomorrow (UTC).';
    msg($('battleMsg'), `Surrendered — lost ${r.pointsLost} points (now ${r.points}), kept all your parts. Free battle used for today.`);
    currentMatch = null;
    await refreshLeaderboard();
  } catch (e) {
    msg($('battleMsg'), `Surrender failed: ${e.message}`, true);
    sfx.error();
    if (currentMatch) renderBattlePreview(currentMatch, { animateIn: false });
  }
}

async function forge() {
  if (!state.user) return;
  const legendaryPartId = $('forgeSelect').value;
  if (!legendaryPartId) { msg($('forgeMsg'), 'You need a Legendary part to forge — merge parts up to Legendary first.', true); sfx.error(); return; }
  try {
    const r = await api('/api/forge', { method: 'POST', body: { uid: state.user.uid, username: state.user.username, legendaryPartId } });
    renderProfile(r.user);
    msg($('forgeMsg'), `Forged! Ethereal ${r.result.type} with ${r.result.ability} (P${r.result.power} S${r.result.speed} A${r.result.armor}). Fragments left: ${r.fragments}.`);
    sfx.draw('Ethereal');
    showReveal({
      title: '✨ ETHEREAL FORGED! ✨',
      parts: [r.result],
      sub: `Ability: ${r.result.ability} · fragments left: ${r.fragments}`,
    });
    await refreshInventory();
  } catch (e) {
    msg($('forgeMsg'), `Forge failed: ${e.message}`, true);
    sfx.error();
  }
}

// ---------- draws ----------
// Two-step buy: tapping a pack only SELECTS it (highlight + summary);
// the explicit Buy button is the only thing that starts a Pi payment.
const DRAW_INFO = {
  standard: { label: 'Standard Draw', odds: 'Rare 70% · Epic 22% · Legendary 7% · Ethereal 1%' },
  forge: { label: 'Ethereal Forge', odds: 'Rare 55% · Epic 30% · Legendary 12% · Ethereal 3%' },
  pack10: { label: '10-pack', odds: '10 draws at Forge rates · ≥1 Legendary guaranteed' },
};
function selectDraw(drawType) {
  if (!DRAW_INFO[drawType]) return;
  state.selectedDraw = drawType;
  updateDrawBuy();
}
function updateDrawBuy() {
  const type = state.selectedDraw;
  const info = DRAW_INFO[type];
  document.querySelectorAll('.draw-btn[data-draw-type]').forEach((btn) => {
    const on = btn.dataset.drawType === type;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  const sel = $('drawSelection');
  if (sel) sel.textContent = `Selected: ${info.label} — ${DRAW_PRICES[type]} π · ${info.odds}. Minimum drop: Rare.`;
  const buy = $('drawBuyBtn');
  if (buy) {
    buy.textContent = `Buy ${info.label} — ${DRAW_PRICES[type]} π`;
    buy.disabled = !(state.piReady && state.user && !state.user.guest);
  }
}

async function refreshDraw() {
  if (!state.user) return;
  try {
    const r = await api(`/api/draw?uid=${encodeURIComponent(state.user.uid)}`);
    $('fateText').textContent = `Ethereal Fate: ${r.etherealFate.drawsWithoutEthereal} draws since your last Ethereal — guaranteed Legendary+ in ${r.etherealFate.drawsToLegendaryPlus} draw(s), guaranteed Ethereal in ${r.etherealFate.drawsToEthereal} draw(s). Inventory room: ${r.inventoryRoom} parts.`;
    $('fateFill').style.width = `${Math.min(100, (r.etherealFate.drawsWithoutEthereal / 31) * 100)}%`;
  } catch (e) { /* best-effort */ }
}

function buyDraw(drawType) {
  if (!state.piReady || !state.user || state.user.guest) {
    msg($('drawMsg'), 'Pay draws need Pi sign-in inside Pi Browser.', true);
    sfx.error();
    return;
  }
  if (!state.sandbox) {
    msg($('drawMsg'), 'Live payments are disabled in this scaffold until Sandbox testing passes. See README.', true);
    sfx.error();
    return;
  }
  const price = DRAW_PRICES[drawType];
  const label = drawType === 'standard' ? 'Standard Draw' : drawType === 'forge' ? 'Ethereal Forge' : '10-pack';
  if (!confirm(`Buy ${label} for ${price} π? (Sandbox test — no real Pi moves. Minimum drop: Rare.)`)) return;
  msg($('drawMsg'), 'Creating Pi payment…');
  createPiPayment(
    { amount: price, memo: `Mech Destiny: ${label}`, metadata: { kind: 'draw', drawType } },
    {
      onComplete: async (r) => {
        renderProfile(r.draws.user);
        const names = r.draws.granted.map((p) => `${p.rarity} ${p.type}`).join(', ');
        msg($('drawMsg'), `Draw complete — you got: ${names}. Pool is now ${r.poolTotal.toFixed(2)} π.${r.simulated ? ' (Sandbox simulation.)' : ''}`);
        const best = bestRarity(r.draws.granted);
        sfx.draw(best);
        showReveal({
          title: best === 'Ethereal' ? '✨ ETHEREAL! ✨' : best === 'Legendary' ? '✨ LEGENDARY! ✨' : 'DRAW COMPLETE',
          parts: r.draws.granted,
          sub: `Reward pool is now ${r.poolTotal.toFixed(2)} π`,
        });
        // Await the refreshes so the inventory list AND the shop sell-dropdown
        // both contain the newly drawn part before the user can act on it.
        // (Bug 2026-11-26: fire-and-forget refreshes left the sell dropdown
        // stale, so listing a just-drawn part failed with "not in your
        // inventory" until a full page refresh.)
        await refreshInventory();
        await refreshDraw();
        await refreshPool();
        await refreshShop();
      },
    },
  );
}

// ---------- shop ----------
async function refreshShop() {
  try {
    const r = await api(`/api/shop${state.user ? `?uid=${encodeURIComponent(state.user.uid)}` : ''}`);
    $('shopListings').innerHTML = r.listings.length
      ? r.listings.map((l) => `
        <div class="listing">
          ${l.part ? `<img class="listing-icon" src="${partIconSrc(l.part)}" alt="">` : ''}
          <span class="listing-main">
            <span class="listing-title">${escapeHtml(l.part ? `${l.part.rarity} ${l.part.type}` : 'part')}</span><br>
            <span class="listing-sub">${l.part ? `⚔ ${l.part.power} · 💨 ${l.part.speed} · 🛡 ${l.part.armor}${l.part.ability ? ` · ✦ ${escapeHtml(l.part.ability)}` : ''} · ` : ''}by ${escapeHtml(l.sellerUsername)}</span>
          </span>
          <span class="listing-price">${l.pricePi} π</span>
          <button class="btn primary buy-listing" data-listing-id="${escapeHtml(l.id)}" data-price="${l.pricePi}" ${state.user && l.sellerUid === state.user.uid ? 'disabled' : ''}>Buy</button>
        </div>`).join('')
      : '<p>No listings yet.</p>';
    $('shopListings').querySelectorAll('.buy-listing').forEach((btn) => {
      btn.addEventListener('click', () => buyListing(btn.dataset.listingId, Number(btn.dataset.price)));
    });
    $('shopOffers').innerHTML = r.offersForYou.length
      ? r.offersForYou.map((o) => `
        <div class="listing">
          ${o.offeredPart ? `<img class="listing-icon" src="${partIconSrc(o.offeredPart)}" alt="">` : ''}
          <span class="listing-main">
            <span class="listing-title">${escapeHtml(o.fromUsername)}</span><br>
            <span class="listing-sub">offers ${escapeHtml(o.offeredPart ? partLabel(o.offeredPart) : 'a part')} for ${o.wantedPart ? escapeHtml(partLabel(o.wantedPart)) : `${o.pricePi} π`}</span>
          </span>
          <button class="btn primary accept-offer" data-offer-id="${escapeHtml(o.id)}">Accept</button>
        </div>`).join('')
      : '<p>No offers for you yet.</p>';
    $('shopOffers').querySelectorAll('.accept-offer').forEach((btn) => {
      btn.addEventListener('click', () => acceptOffer(btn.dataset.offerId));
    });
  } catch (e) {
    $('shopListings').innerHTML = '<p>Shop unavailable.</p>';
  }
}

async function createListing() {
  if (!state.user) return;
  const partId = $('listPartSelect').value;
  const pricePi = Number($('listPrice').value);
  if (!partId) { msg($('shopMsg'), 'Pick a part to sell first.', true); sfx.error(); return; }
  if (!Number.isFinite(pricePi) || pricePi <= 0) { msg($('shopMsg'), 'Set a positive price in π.', true); sfx.error(); return; }
  try {
    // Re-check ownership against a fresh inventory read first, so a part
    // granted moments ago (draw/battle/forge) is never rejected as "not in
    // your inventory" because the sell-dropdown was built from stale data.
    const inv = await api(`/api/inventory?uid=${encodeURIComponent(state.user.uid)}`);
    state.parts = inv.parts;
    if (!inv.parts.some((p) => p.id === partId)) {
      await refreshInventory();
      msg($('shopMsg'), 'That part is not in your inventory yet — refreshed the list, pick it again.', true);
      sfx.error();
      return;
    }
    await api('/api/shop', { method: 'POST', body: { action: 'create-listing', uid: state.user.uid, username: state.user.username, partId, pricePi } });
    msg($('shopMsg'), `Listed for ${pricePi} π.`);
    sfx.checkin();
    await refreshShop();
    await refreshInventory();
  } catch (e) {
    msg($('shopMsg'), `Listing failed: ${e.message}`, true);
    sfx.error();
  }
}

function buyListing(listingId, price) {
  if (!state.piReady || !state.user || state.user.guest) {
    msg($('shopMsg'), 'Buying needs Pi sign-in inside Pi Browser.', true);
    sfx.error();
    return;
  }
  if (!state.sandbox) {
    msg($('shopMsg'), 'Live payments are disabled in this scaffold until Sandbox testing passes. See README.', true);
    sfx.error();
    return;
  }
  if (!confirm(`Buy this part for ${price} π? (Sandbox test — no real Pi moves.)`)) return;
  msg($('shopMsg'), 'Creating Pi payment…');
  createPiPayment(
    { amount: price, memo: 'Mech Destiny: shop purchase', metadata: { kind: 'shop-buy', listingId } },
    {
      onComplete: async (r) => {
        renderProfile(r.sale.user);
        msg($('shopMsg'), `Bought ${r.sale.part.rarity} ${r.sale.part.type} for ${r.sale.pricePi} π.${r.simulated ? ' (Sandbox simulation.)' : ''}`);
        sfx.checkin();
        showReveal({ title: 'PART ACQUIRED', parts: [r.sale.part], sub: `Bought for ${r.sale.pricePi} π` });
        await refreshInventory();
        await refreshShop();
      },
    },
  );
}

async function acceptOffer(offerId) {
  if (!state.user) return;
  try {
    const r = await api('/api/shop', { method: 'POST', body: { action: 'accept-offer', uid: state.user.uid, username: state.user.username, offerId } });
    renderProfile(r.user);
    msg($('shopMsg'), 'Offer accepted — the parts changed hands.');
    sfx.checkin();
    await refreshInventory();
    await refreshShop();
  } catch (e) {
    msg($('shopMsg'), `Accept failed: ${e.message}`, true);
    sfx.error();
  }
}

// ---------- Pi payments (Sandbox-safe, shared by draws + shop) ----------
async function createPiPayment(paymentData, { onComplete }) {
  if (!state.piReady || !state.user) return;
  try {
    await window.Pi.createPayment(
      paymentData,
      {
        onReadyForServerApproval: async (paymentId) => {
          await api('/api/payment-approve', {
            method: 'POST',
            body: { paymentId, uid: state.user.uid, amount: paymentData.amount, kind: paymentData.metadata.kind, drawType: paymentData.metadata.drawType, listingId: paymentData.metadata.listingId },
          });
        },
        onReadyForServerCompletion: async (paymentId, txid) => {
          const r = await api('/api/payment-complete', { method: 'POST', body: { paymentId, txid, uid: state.user.uid, username: state.user.username } });
          await onComplete(r);
        },
        onCancel: (paymentId) => { msg($('drawMsg'), `Payment cancelled (${paymentId}). Nothing granted.`, true); sfx.error(); },
        onError: (error) => { msg($('drawMsg'), `Payment error: ${error && error.message || error}`, true); sfx.error(); },
      },
    );
  } catch (e) {
    msg($('drawMsg'), `Payment failed: ${e && e.message || e}`, true);
    sfx.error();
  }
}

// ---------- wire up ----------
const OWN_SOUND_BUTTONS = new Set([
  'checkinBtn', 'mergeBtn', 'battleFindBtn', 'battleFightBtn', 'battleRerollBtn',
  'battleSurrenderBtn', 'forgeBtn', 'drawBuyBtn', 'muteBtn',
]);

document.addEventListener('DOMContentLoaded', () => {
  $('signInBtn').addEventListener('click', signIn);
  $('guestBtn').addEventListener('click', signInAsGuest);
  $('checkinBtn').addEventListener('click', checkin);
  $('mergeBtn').addEventListener('click', mergeSelected);
  $('battleFindBtn').addEventListener('click', findOpponent);
  $('battleFightBtn').addEventListener('click', fightMatch);
  $('battleRerollBtn').addEventListener('click', rerollOpponent);
  $('battleSurrenderBtn').addEventListener('click', surrenderMatch);
  $('forgeBtn').addEventListener('click', forge);
  // Draw packs: tap = select only. Buy is the only payment trigger.
  document.querySelectorAll('.draw-btn[data-draw-type]').forEach((btn) => {
    btn.addEventListener('click', () => { selectDraw(btn.dataset.drawType); sfx.tap(); });
  });
  $('drawBuyBtn').addEventListener('click', () => buyDraw(state.selectedDraw));
  updateDrawBuy();
  $('partsSort').addEventListener('change', (e) => {
    state.partsSort = e.target.value;
    sfx.tap();
    renderInventoryList();
  });
  $('listBtn').addEventListener('click', createListing);
  $('refreshLbBtn').addEventListener('click', () => { refreshLeaderboard(); refreshPool(); });
  // Equip toggle: clicking an Ethereal's checkbox label twice is confusing, so
  // equipping is done from the inventory via double-click on a part row.
  // (The card also has an explicit Equip button now; both call the same API.)
  $('inventoryList').addEventListener('dblclick', (e) => {
    const card = e.target.closest('.part-card');
    if (!card) return;
    const input = card.querySelector('input[type=checkbox]');
    if (!input) return;
    const part = state.parts.find((p) => p.id === input.dataset.partId);
    if (part && part.rarity === 'Ethereal') toggleEquip(part.id, !part.equipped);
  });
  // Sound: mute toggle (persisted) + subtle tap on generic buttons.
  const muteBtn = $('muteBtn');
  const paintMute = () => { muteBtn.textContent = sfx.muted ? '🔇' : '🔊'; };
  paintMute();
  muteBtn.addEventListener('click', () => { sfx.toggleMute(); paintMute(); });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled || btn.classList.contains('tab') || btn.classList.contains('draw-btn') || btn.classList.contains('part-group-head') || OWN_SOUND_BUTTONS.has(btn.id)) return;
    sfx.tap();
  });
  // Background music: starts on the first user gesture only (autoplay
  // policy), pauses when the page is hidden, obeys the mute toggle.
  const unlockBgm = () => sfx.bgmStart();
  document.addEventListener('pointerdown', unlockBgm);
  document.addEventListener('keydown', unlockBgm);
  document.addEventListener('visibilitychange', () => sfx.bgmVisibility(document.hidden));
  // Reveal overlay: Collect button or backdrop tap closes it.
  $('revealCloseBtn').addEventListener('click', hideReveal);
  $('revealOverlay').addEventListener('click', (e) => {
    if (e.target === $('revealOverlay') || e.target.classList.contains('reveal-shade') || e.target.classList.contains('reveal-bg')) hideReveal();
  });
  hydrateStaticArt();
  initTabs();
  initPi();
});

// ---------- bottom tab navigation (presentation only) ----------
// One view at a time; hash-routed (#home #parts #arena #forge #shop) so
// refresh/back behaves. Switching never touches game state or the API.
const TABS = ['home', 'parts', 'arena', 'forge', 'shop'];
function switchTab(name, { scroll = true } = {}) {
  if (!TABS.includes(name)) name = 'home';
  state.currentTab = name;
  sfx.bgmIntensity(name === 'arena' ? 'arena' : 'normal');
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === name));
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (scroll) window.scrollTo(0, 0);
}
function initTabs() {
  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => { sfx.tap(); switchTab(t.dataset.tab); });
  });
  window.addEventListener('hashchange', () => switchTab(location.hash.slice(1)));
  switchTab(location.hash.slice(1) || 'home', { scroll: false });
}
// Truthful dots from the server profile record only (no extra API calls):
// Home = today's check-in not yet claimed; Arena = free battle still unused.
function updateTabBadges(user) {
  const today = new Date().toISOString().slice(0, 10); // UTC, matches server utcDay()
  const home = $('badge-home'); const arena = $('badge-arena');
  if (home) home.hidden = !(user && user.lastClaimDay !== today);
  if (arena) arena.hidden = !(user && user.lastBattleDay !== today);
}

// Presentation-only UI surface (used by local visual verification; it cannot
// mutate game state — every function here only paints what the server sent).
window.MechDestinyUI = { showReveal, hideReveal, playBattleAnimation, rivalArtFor, sfx, switchTab, selectDraw, renderInventoryList, applyHeroForm };
