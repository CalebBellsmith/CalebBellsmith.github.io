/*
  How the page talks to the board.

  NativeLink      inside the Mac app: Swift does the Bluetooth LE work (scan, connect,
                  key handshake) and passes messages through window.webkit.messageHandlers.
  PreviewLink     in an ordinary browser (e.g. on your website): no board, simulation only.

  Both expose the same small interface, so another transport (Web Bluetooth, a websocket
  relay...) can be added later without touching app.js:
    on(type, fn)   'link' {state, detail}, 'frame' {bytes}, 'state' {line}, 'reply' {line}, 'rssi' {value},
                   'audio' {level, bass, mid, high}, 'ota' {state, progress, message}, 'menu' {line}
    start()        begin connecting
    send(line)     send one text command
    reconnect()    drop the current link and search again
    setAudio(on)   start / stop listening to the microphone for MUSIC (Mac app only)
    requestOta()   pick a firmware file and update the board (Mac app only)
    report(state)  current UI state, for the Mac menu bar
*/
(function (global) {
  'use strict';

  class Emitter {
    constructor() { this.handlers = {}; }
    on(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
    emit(type, msg) { (this.handlers[type] || []).forEach((fn) => fn(msg)); }
  }

  function decodeBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  class NativeLink extends Emitter {
    constructor(port) {
      super();
      this.port = port;
      this.kind = 'native';
      // Swift calls window.ledNative.receive({...}) for every event.
      global.ledNative = {
        receive: (msg) => {
          if (msg.type === 'frame') this.emit('frame', { bytes: decodeBase64(msg.data) });
          else this.emit(msg.type, msg);
        },
      };
    }
    start() { this.port.postMessage({ type: 'ready' }); }
    send(line) { this.port.postMessage({ type: 'cmd', line }); }
    reconnect() { this.port.postMessage({ type: 'reconnect' }); }
    setAudio(on) { this.port.postMessage({ type: 'audio', on: !!on }); }
    requestOta() { this.port.postMessage({ type: 'ota' }); }
    report(state) { this.port.postMessage({ type: 'report', state }); }
  }

  class PreviewLink extends Emitter {
    constructor() { super(); this.kind = 'preview'; }
    start() { setTimeout(() => this.emit('link', { state: 'preview-only' }), 0); }
    send() {}
    reconnect() {}
    setAudio() {}
    requestOta() {}
    report() {}
  }

  /*
    WebLink: Web Bluetooth straight from Chrome / Edge / Arc. Same protocol as the Mac app
    (see ble_link.h): read AUTH for the board's nonce Nb, write Nm + HMAC(key, "MAC"|Nb|Nm),
    then check the board's HMAC(key, "ESP"|Nb|Nm). The service UUID and key come from the
    pairing.json pasted on the LED tab, kept in this browser only, never on the website.
    Browsers can't scan in the background, so the first connection needs a click (it opens
    Chrome's device picker); after that the same board reconnects on its own.
  */
  const CH = {
    auth: '6e3a0001-5d2c-4b8f-9a1e-3c7d2f4b8a10',
    cmd: '6e3a0002-5d2c-4b8f-9a1e-3c7d2f4b8a10',
    reply: '6e3a0003-5d2c-4b8f-9a1e-3c7d2f4b8a10',
    state: '6e3a0004-5d2c-4b8f-9a1e-3c7d2f4b8a10',
    frame: '6e3a0005-5d2c-4b8f-9a1e-3c7d2f4b8a10',
    audio: '6e3a0007-5d2c-4b8f-9a1e-3c7d2f4b8a10',
  };
  const FRAME_SIZE = 8 * 8 * 3 + 1;

  function readPairing() {
    try {
      const p = JSON.parse(localStorage.getItem('ledPairing') || 'null');
      if (p && /^[0-9a-f-]{36}$/i.test(p.serviceUUID) && /^[0-9a-f]{64}$/i.test(p.key)) return p;
    } catch (e) { /* missing or private mode */ }
    return null;
  }

  const hexBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    parts.forEach((p) => { out.set(p, o); o += p.length; });
    return out;
  };
  const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  // A DataView can be a window onto a bigger buffer, so copy exactly its bytes.
  const bytesOf = (view) => new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));

  class WebLink extends Emitter {
    constructor() {
      super();
      this.kind = 'web';
      this.device = null;
      this.chars = {};
      this.paired = false;
      this.frame = new Uint8Array(FRAME_SIZE);
      this.writes = Promise.resolve();      // GATT allows one operation at a time
      this.audioBusy = false;
      this.retry = null;
      this.meter = null;
    }

    emitLink(state, detail) { this.emit('link', detail ? { state, detail } : { state }); }

    // Every step goes to the panel's Console, so a failed connection says where it stopped.
    debug(line) { this.emit('debug', { line }); }

    // The browser can't use Bluetooth if it's off or the system hasn't allowed it.
    async available() {
      if (!navigator.bluetooth.getAvailability) return true;
      try {
        if (await navigator.bluetooth.getAvailability()) return true;
      } catch (e) { return true; }
      this.emitLink('bluetooth-off', /Mac/.test(navigator.platform)
        ? "Chrome can't reach Bluetooth. Turn Bluetooth on, and allow your browser in System Settings > Privacy & Security > Bluetooth, then reload."
        : "This browser can't reach Bluetooth. Turn it on in Settings > Bluetooth & devices, then reload.");
      return false;
    }

    async start() {
      this.pairing = readPairing();
      if (!this.pairing) return this.emitLink('needs-pairing', 'Paste your pairing.json on the LED tab, then click here.');
      if (!(await this.available())) return;
      // Embedded on the LED tab, the tab's Launch button starts the connection instead.
      if (new URLSearchParams(location.search).has('wait')) return this.emitLink('ready', 'Press Launch to connect.');
      const known = await this.knownDevice();
      if (known && await this.tryKnown(known, 8000)) return;
      this.emitLink('ready', 'Click to pick your matrix in the Bluetooth window.');
    }

    // A board this browser has connected to before reconnects with no picker.
    async knownDevice() {
      if (!navigator.bluetooth.getDevices) return null;
      try {
        const all = await navigator.bluetooth.getDevices();
        return all.find((d) => this.device && d.id === this.device.id)
          || all.find((d) => d.name === 'LED Matrix') || all[0] || null;
      } catch (e) { return null; }
    }

    // Chrome on macOS often can't connect to a remembered board until it has heard it
    // advertise again this session, so listen for an advertisement first, then connect.
    async heard(dev, ms) {
      if (!dev.watchAdvertisements) return true;
      if (dev.watchingAdvertisements) return true;
      return new Promise((resolve) => {
        const done = (ok) => { clearTimeout(t); dev.removeEventListener('advertisementreceived', onAd); resolve(ok); };
        const onAd = () => { this.debug('Heard the board advertising.'); done(true); };
        const t = setTimeout(() => done(false), ms);
        dev.addEventListener('advertisementreceived', onAd);
        dev.watchAdvertisements().catch((e) => { this.debug('Listening for the board: ' + e.name + ': ' + e.message); done(true); });
      });
    }

    // One bounded attempt at a remembered board. Resolves true once paired.
    async tryKnown(dev, budgetMs) {
      this.adopt(dev);
      this.debug('Trying the board this browser remembers ("' + (dev.name || 'board') + '").');
      const t0 = performance.now();
      if (!(await this.heard(dev, Math.min(2500, budgetMs / 2)))) this.debug("Didn't hear it advertise yet; trying to connect anyway.");
      return this.connect({ once: true, timeoutMs: Math.max(1500, budgetMs - (performance.now() - t0)) });
    }

    // Launch button / status pill. Must run inside that click: if the board is new to this
    // browser, Chrome's picker opens (filtered to your board), which needs the click.
    async launch() {
      this.pairing = readPairing();
      if (!this.pairing) return this.emitLink('needs-pairing', 'Paste your pairing.json on the LED tab first.');
      if (this.paired || this.connecting) return;
      if (!(await this.available())) return;
      clearTimeout(this.retry);
      const known = this.device || await this.knownDevice();
      // A remembered board gets ~3.5 s; then the picker, while the click still counts.
      if (known && await this.tryKnown(known, 3500)) return;
      if (known) this.debug("Couldn't reach the remembered board; opening the picker instead.");
      return this.pick();
    }

    // Status pill: always the picker (the way out if a remembered board won't answer).
    async reconnect() {
      this.pairing = readPairing();
      if (!this.pairing) return this.emitLink('needs-pairing', 'Paste your pairing.json on the LED tab first.');
      if (this.device && this.device.gatt.connected) { this.manualDrop = true; this.device.gatt.disconnect(); }
      clearTimeout(this.retry);
      return this.pick();
    }

    async pick() {
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        // Chrome only opens its picker straight after a click.
        return this.emitLink('ready', 'Click here to pick your matrix in the Bluetooth window.');
      }
      this.debug('Opening the Bluetooth picker (it lists only your board).');
      try {
        const dev = await navigator.bluetooth.requestDevice({
          filters: [{ services: [this.pairing.serviceUUID] }],
        });
        this.debug('Picked "' + (dev.name || 'board') + '".');
        this.adopt(dev);
        this.connect();
      } catch (e) {
        this.debug('Picker: ' + e.name + ': ' + e.message);
        const why = {
          NotFoundError: 'No board picked (or none found nearby). Click to try again.',
          SecurityError: 'Chrome blocked Bluetooth for this page. Check the site settings and that the panel is opened from https.',
          NotAllowedError: 'Bluetooth permission was refused for this site.',
        }[e.name];
        this.emitLink('ready', why || e.message);
      }
    }

    adopt(dev) {
      if (this.device === dev) return;
      this.device = dev;
      dev.addEventListener('gattserverdisconnected', () => {
        const was = this.paired;
        this.paired = false;
        this.chars = {};
        if (!was && this.connectedAt) {
          this.debug('The board closed the connection ' + (performance.now() - this.connectedAt).toFixed(0) +
                     ' ms after connecting, before the key check finished (it allows 5 s).');
        }
        this.connectedAt = 0;
        if (this.manualDrop) { this.manualDrop = false; return; }
        if (was) {
          // Only a link that worked is retried by itself; otherwise wait for a click.
          this.emitLink('scanning', 'Lost the board; trying to reconnect.');
          this.scheduleRetry(1500);
        }
      });
    }

    scheduleRetry(ms) {
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.connect({ retrying: true }), ms);
    }

    listen(name, ch) {
      if (ch._ledListening) return;      // the same object can come back after a reconnect
      ch._ledListening = true;
      ch.addEventListener('characteristicvaluechanged', (e) => this.onValue(name, bytesOf(e.target.value)));
    }

    // The board drops anyone who hasn't proved the key within 5 s of connecting, so the
    // handshake goes first and everything else (status, live frames, replies) after it.
    async connect(opts = {}) {
      const dev = this.device;
      if (!dev || this.connecting) return false;
      this.connecting = true;
      let timer;
      clearTimeout(this.retry);
      let step = 'connecting';
      const ms = () => (performance.now() - this.connectedAt).toFixed(0) + ' ms';
      try {
        this.emitLink('connecting');
        const t = performance.now();
        const server = await Promise.race([
          dev.gatt.connect(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new DOMException('no answer from the board', 'TimeoutError')), opts.timeoutMs || 10000); }),
        ]);
        clearTimeout(timer);
        this.connectedAt = performance.now();
        this.debug('Connected in ' + (this.connectedAt - t).toFixed(0) + ' ms.');
        step = 'finding the matrix service';
        const svc = await server.getPrimaryService(this.pairing.serviceUUID);
        step = 'opening the key channel';
        const auth = await svc.getCharacteristic(CH.auth);
        this.listen('auth', auth);
        await auth.startNotifications();
        this.chars = { auth };
        this.debug('Key channel ready at ' + ms() + '.');
        step = 'the key check';
        await this.handshake();
        this.debug('Key check passed at ' + ms() + '.');
        step = 'opening the other channels';
        for (const [name, uuid] of Object.entries(CH)) {
          if (name === 'auth') continue;
          try { this.chars[name] = await svc.getCharacteristic(uuid); } catch (e) { /* optional */ }
        }
        if (!this.chars.cmd) throw new Error("The board's firmware looks out of date (no command channel).");
        for (const name of ['reply', 'state', 'frame']) {
          if (!this.chars[name]) continue;
          this.listen(name, this.chars[name]);
          await this.chars[name].startNotifications();
        }
        this.paired = true;
        this.emitLink('paired');
        this.debug('All channels ready at ' + ms() + '.');
        if (this.chars.state) this.emit('state', { line: new TextDecoder().decode(bytesOf(await this.chars.state.readValue())) });
        return true;
      } catch (e) {
        clearTimeout(timer);
        this.debug('Stopped during ' + step + ': ' + e.name + ': ' + e.message);
        this.manualDrop = true;                       // our own hang-up isn't a lost link
        if (dev.gatt.connected) dev.gatt.disconnect(); else this.manualDrop = false;
        if (opts.retrying) this.scheduleRetry(4000);  // a link that had worked keeps trying
        else if (!opts.once) this.emitLink('ready', "Couldn't connect (" + step + '). Click to try again.');
        return false;
      } finally {
        this.connecting = false;
      }
    }

    async hmac(label, nb, nm) {
      const key = await crypto.subtle.importKey('raw', hexBytes(this.pairing.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return new Uint8Array(await crypto.subtle.sign('HMAC', key, concat(new TextEncoder().encode(label), nb, nm)));
    }

    async handshake() {
      this.emitLink('handshake');
      const nb = bytesOf(await this.chars.auth.readValue());
      if (nb.length !== 16) throw new Error('Unexpected challenge from the board (' + nb.length + ' bytes).');
      const nm = crypto.getRandomValues(new Uint8Array(16));
      this.expect = await this.hmac('ESP', nb, nm);
      const proof = await this.hmac('MAC', nb, nm);
      const answered = new Promise((resolve, reject) => {
        this.authDone = resolve;
        setTimeout(() => reject(new Error("The board didn't confirm the key in time.")), 6000);
      });
      await this.chars.auth.writeValueWithResponse(concat(nm, proof));
      await answered;
    }

    onValue(name, v) {
      if (name === 'auth') {
        if (v.length === 32 && this.expect && this.authDone) {
          if (sameBytes(v, this.expect)) this.authDone();
          else {
            this.emitLink('rejected', 'A board answered with the wrong key and was ignored.');
            this.device.gatt.disconnect();
          }
        }
        return;
      }
      if (!this.paired) return;
      if (name === 'reply') this.emit('reply', { line: new TextDecoder().decode(v) });
      else if (name === 'state') this.emit('state', { line: new TextDecoder().decode(v) });
      else if (name === 'frame' && v.length >= 2) {
        // Packets are [byte offset][bytes...]; the frame is complete at the last one.
        const off = v[0];
        const n = Math.min(v.length - 1, FRAME_SIZE - off);
        if (n <= 0) return;
        this.frame.set(v.subarray(1, 1 + n), off);
        if (off + n === FRAME_SIZE) this.emit('frame', { bytes: this.frame.slice() });
      }
    }

    send(line) {
      if (!this.paired || !this.chars.cmd) return;
      const data = new TextEncoder().encode(line);
      this.writes = this.writes.then(() => this.chars.cmd.writeValueWithResponse(data)).catch(() => {});
    }

    // MUSIC mode: the browser's microphone, same bands and gain as the Mac app's meter.
    // MUSIC mode. Source is the microphone, or (after a click on "This computer's sound")
    // whatever the computer is playing, shared through Chrome's tab / screen picker.
    async setAudio(on) {
      this.audioWanted = on;
      if (!on) { this.stopMeter(); return; }
      if (this.meter) return;
      if (this.audioSource === 'system') {
        // Leaving Music ended the share; Chrome needs a fresh click to share again.
        this.audioSource = 'mic';
        this.emit('audiosource', { src: 'mic', note: "Using the microphone. Click \"This computer's sound\" to share again." });
      }
      return this.startMeter();
    }

    stopMeter() {
      if (this.meter) this.meter.stop();
      this.meter = null;
    }

    async setAudioSource(src) {
      if (src === 'mic' && this.audioSource !== 'system' && this.meter) return;   // 'system' re-opens the picker, to switch what's shared
      if (src === 'system') {
        let stream;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,                        // Chrome won't share sound without a picture; it's dropped at once
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
            systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
          });
        } catch (e) {
          return this.emit('audiosource', { src: this.audioSource || 'mic',
            note: e.name === 'NotAllowedError' ? 'Sharing was cancelled.' : "Couldn't share this computer's sound: " + e.message });
        }
        stream.getVideoTracks().forEach((t) => t.stop());
        const track = stream.getAudioTracks()[0];
        if (!track) {
          return this.emit('audiosource', { src: this.audioSource || 'mic',
            note: 'No sound was shared. Pick a tab and turn on "Also share tab audio", or Entire screen with "Also share system audio".' });
        }
        // "Stop sharing" in Chrome's bar ends it: fall back to the microphone.
        track.addEventListener('ended', () => {
          if (this.audioSource !== 'system') return;
          this.audioSource = 'mic';
          this.stopMeter();
          this.emit('audiosource', { src: 'mic', note: 'Sharing stopped; back to the microphone.' });
          if (this.audioWanted) this.startMeter();
        });
        this.stopMeter();
        this.audioSource = 'system';
        this.emit('audiosource', { src: 'system', note: 'Following what this computer plays (' + (track.label || 'shared audio') + ').' });
        if (this.audioWanted) this.startMeter(stream); else stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.audioSource = 'mic';
      this.stopMeter();
      this.emit('audiosource', { src: 'mic', note: '' });
      if (this.audioWanted) this.startMeter();
    }

    async startMeter(stream) {
      try {
        this.meter = await AudioMeter.start((levels) => {
          this.emit('audio', { level: levels[0], bass: levels[1], mid: levels[2], high: levels[3] });
          if (this.paired && this.chars.audio && !this.audioBusy) {
            this.audioBusy = true;      // drop, don't queue: the board wants the newest levels
            this.chars.audio.writeValueWithoutResponse(levels).catch(() => {}).finally(() => { this.audioBusy = false; });
          }
        }, stream);
      } catch (e) {
        this.emit('reply', { line: 'ERR microphone access was refused' });
      }
    }

    requestOta() {
      this.emit('ota', { state: 'error', progress: 0, message: 'firmware updates run from the Mac app' });
    }
    report() {}
  }

  // Port of app/mac/AudioMeter.swift: loudness plus bass / mid / high bands, auto-gained.
  const AudioMeter = {
    async start(onLevels, shared) {
      const stream = shared || await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      an.smoothingTimeConstant = 0;
      src.connect(an);
      const time = new Float32Array(an.fftSize);
      const freq = new Float32Array(an.frequencyBinCount);
      const binHz = ctx.sampleRate / an.fftSize;
      const smooth = [0, 0, 0, 0];
      const peak = [1e-4, 1e-4, 1e-4, 1e-4];
      const band = (lo, hi) => {
        const a = Math.max(1, Math.floor(lo / binHz)), b = Math.min(freq.length - 1, Math.floor(hi / binHz));
        let s = 0;
        for (let i = a; i <= b; i++) s += Math.pow(10, freq[i] / 20);
        return b >= a ? s / (b - a + 1) : 0;
      };
      const timer = setInterval(() => {
        an.getFloatTimeDomainData(time);
        an.getFloatFrequencyData(freq);
        let sq = 0;
        for (let i = 0; i < time.length; i++) sq += time[i] * time[i];
        const rms = Math.sqrt(sq / time.length);
        const raw = [rms, band(40, 250), band(250, 2000), band(2000, 8000)];
        const out = new Uint8Array(4);
        for (let i = 0; i < 4; i++) {
          peak[i] = Math.max(raw[i], peak[i] * 0.997);
          const v = Math.min(1, raw[i] / Math.max(peak[i], 1e-4));
          smooth[i] = v > smooth[i] ? smooth[i] + (v - smooth[i]) * 0.6 : smooth[i] * 0.85 + v * 0.15;
          const gate = rms < 0.002 ? 0 : 1;
          out[i] = Math.max(0, Math.min(255, smooth[i] * smooth[i] * 255 * gate));
        }
        onLevels(out);
      }, 1000 / 30);
      return {
        stop() { clearInterval(timer); stream.getTracks().forEach((t) => t.stop()); ctx.close(); },
      };
    },
  };

  global.createLink = function () {
    const port = global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.led;
    if (port) return new NativeLink(port);
    const link = navigator.bluetooth ? new WebLink() : new PreviewLink();
    global.ledLink = link;          // the LED tab's Launch button calls ledLink.launch()
    return link;
  };
})(window);
