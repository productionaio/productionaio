/* ─── ProductionAIO Web Operator ──────────────────────────────
 *
 * Vanilla JS single-page app for remote control via relay WebSocket.
 * No build step, no framework — runs directly in the browser.
 *
 * Connects to wss://bridge.productionaio.com/operate
 * Protocol: join → control → disconnect
 * ──────────────────────────────────────────────────────────── */

(function () {
  'use strict';

  // ─── Configuration ──────────────────────────────────────────
  const RELAY_URL = 'wss://bridge.productionaio.com/operate';
  const PING_INTERVAL_MS = 5000;
  const RECONNECT_DELAY_MS = 3000;
  const REQUEST_TIMEOUT_MS = 8000;

  // ─── State ──────────────────────────────────────────────────
  const state = {
    view: 'join',           // 'join' | 'connecting' | 'control' | 'error' | 'reconnecting'
    ws: null,
    operatorId: null,
    bridgeId: null,
    bridgeName: '',
    metadata: {},
    hasProject: false,

    // ATEM
    atemInputs: 8,
    atemProgram: null,
    atemPreview: null,
    transitionStyle: 'mix',

    // PTZ
    cameras: [],
    selectedCamera: null,
    ptzActive: false,

    // Mixer
    mixerChannels: [],      // array of ch objects {index, name, fader, muted, ...}
    mixerDcas: [],
    mixerBuses: [],
    mixerMain: null,
    mixerLayer: 0,          // 0-based layer index
    mixerViewMode: 'foh',   // 'foh' | 'stream'
    mixerBus: null,         // bus assignment for stream mix (e.g. "01")
    meterLevels: {},        // { ch1: 0.0–1.0, ch2: ... }
    meterThrottle: 0,       // last render timestamp for meter throttling

    // ATEM labels
    atemLabels: {},         // { 1: 'CAM 1', 2: 'LOWER THIRD', ... }

    // Scenes
    storedScenes: [],

    // Network
    latencyMs: null,
    pingInterval: null,
    pendingRequests: new Map(),
    requestCounter: 0,

    // Reconnect
    reconnectTimer: null,
    reconnectAttempt: 0,
    reconnectMaxAttempts: 10,
    lastOperatorName: '',
    intentionalDisconnect: false,

    // UI
    collapsedSections: {},
    toastTimer: null,

    // Video
    videoPc: null,     // RTCPeerConnection for multiview
    videoStream: null,  // MediaStream
    videoActive: false,
    videoQuality: localStorage.getItem('paio-video-quality') || 'medium',  // low | medium | high
    videoConnecting: false,
    videoError: null,
    videoStats: null,   // { bitrate, fps, resolution }
    videoStatsInterval: null,
  };

  // ─── DOM Helpers ────────────────────────────────────────────
  const $ = (sel, ctx) => (ctx || document).querySelector(sel);
  const app = () => $('#app');

  // Track document-level listeners so they can be removed before re-setup.
  // setupFader/setupJoystick are called on every re-render; without cleanup
  // the listener count grows without bound over a session.
  const _docHandlers = [];

  function _cleanupDocHandlers() {
    _docHandlers.forEach(({ event, handler, options }) =>
      document.removeEventListener(event, handler, options)
    );
    _docHandlers.length = 0;
  }

  function _addDocHandler(event, handler, options) {
    document.addEventListener(event, handler, options);
    _docHandlers.push({ event, handler, options });
  }

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'className') e.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
        else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
        else e.setAttribute(k, v);
      }
    }
    for (const child of children) {
      if (child == null) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        e.appendChild(document.createTextNode(child));
      } else if (Array.isArray(child)) {
        child.forEach(c => c && e.appendChild(c));
      } else {
        e.appendChild(child);
      }
    }
    return e;
  }

  // ─── Toast ──────────────────────────────────────────────────
  function showToast(msg, type = '') {
    const existing = $('.toast');
    if (existing) existing.remove();
    clearTimeout(state.toastTimer);
    const t = el('div', { className: `toast ${type}` }, msg);
    document.body.appendChild(t);
    state.toastTimer = setTimeout(() => t.remove(), 3000);
  }

  // ─── WebSocket ──────────────────────────────────────────────
  function connect(joinCode, operatorName, persistentId) {
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    state.intentionalDisconnect = false;
    state.lastOperatorName = operatorName || state.lastOperatorName || 'Web Operator';
    if (state.view !== 'reconnecting') {
      state.view = 'connecting';
    }
    render();

    const ws = new WebSocket(RELAY_URL);
    state.ws = ws;

    ws.onopen = () => {
      const joinMsg = {
        type: 'join',
        name: (operatorName || state.lastOperatorName).trim() || 'Web Operator',
      };
      if (persistentId) {
        joinMsg.persistentId = persistentId;
      } else {
        joinMsg.joinCode = joinCode.trim().toUpperCase();
      }
      ws.send(JSON.stringify(joinMsg));
    };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      handleMessage(msg);
    };

    ws.onerror = () => {
      // Only show toast if not in auto-reconnect cycle
      if (state.reconnectAttempt === 0) {
        showToast('Connection error', 'error');
      }
    };

    ws.onclose = (evt) => {
      clearInterval(state.pingInterval);
      state.pingInterval = null;
      state.ws = null;

      if (state.intentionalDisconnect) {
        // User clicked disconnect — go to join
        state.view = 'join';
        render();
        return;
      }

      // Auto-reconnect if we were in control view or reconnecting
      const persistId = localStorage.getItem('paio-persistent-id');
      if ((state.view === 'control' || state.view === 'reconnecting') && persistId) {
        attemptReconnect(persistId);
      } else if (state.view === 'connecting' || state.view === 'reconnecting') {
        // Failed during initial connect or reconnect with no persistent ID
        if (persistId && state.reconnectAttempt < state.reconnectMaxAttempts) {
          attemptReconnect(persistId);
        } else {
          state.reconnectAttempt = 0;
          state.view = 'join';
          render();
        }
      } else {
        state.view = 'join';
        render();
      }
    };
  }

  function attemptReconnect(persistentId) {
    state.reconnectAttempt++;
    if (state.reconnectAttempt > state.reconnectMaxAttempts) {
      showToast('Could not reconnect — too many attempts', 'error');
      state.reconnectAttempt = 0;
      state.view = 'join';
      render();
      return;
    }

    // Exponential backoff: 1s, 2s, 4s, 8s... capped at 30s
    const delay = Math.min(1000 * Math.pow(2, state.reconnectAttempt - 1), 30000);
    state.view = 'reconnecting';
    render();

    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(() => {
      if (state.intentionalDisconnect) return;
      connect(null, state.lastOperatorName, persistentId);
    }, delay);
  }

  function disconnect() {
    state.intentionalDisconnect = true;
    clearTimeout(state.reconnectTimer);
    state.reconnectAttempt = 0;
    stopVideo();
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    clearInterval(state.pingInterval);
    state.pingInterval = null;
    state.pendingRequests.clear();
    state.operatorId = null;
    state.bridgeId = null;
    state.latencyMs = null;
    state.view = 'join';
    render();
  }

  function sendCommand(type, data) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return null;
    const id = `web_${++state.requestCounter}_${Date.now()}`;
    // Bridge expects { type, data: {...}, id } — data nested under 'data' key
    const msg = { type, data: data || {}, id };
    state.ws.send(JSON.stringify(msg));
    return id;
  }

  function sendCommandWithResponse(type, data) {
    return new Promise((resolve, reject) => {
      const id = sendCommand(type, data);
      if (!id) return reject(new Error('Not connected'));
      const timeout = setTimeout(() => {
        state.pendingRequests.delete(id);
        reject(new Error('Request timed out'));
      }, REQUEST_TIMEOUT_MS);
      state.pendingRequests.set(id, { resolve, reject, timeout });
    });
  }

  // ─── Video (Multiview via WebRTC) ──────────────────────────

  // Quality presets: control maxBitrate on the receiver side
  const VIDEO_QUALITY = {
    low:    { maxBitrate: 500000,  label: 'Low (500k)',   width: 640,  height: 360 },
    medium: { maxBitrate: 1500000, label: 'Med (1.5M)',   width: 960,  height: 540 },
    high:   { maxBitrate: 4000000, label: 'High (4M)',    width: 1920, height: 1080 },
  };

  // ICE servers: STUN first, TURN fallback for symmetric NAT.
  // TURN runs on bridge.productionaio.com:3478 (UDP) via coturn.
  // Port 443 TCP is NOT used for TURN — nginx owns 443 on the VPS.
  const TURN_SERVER = {
    urls: 'turn:bridge.productionaio.com:3478',
    username: 'paio',
    credential: 'productionaio-turn',
  };

  const ICE_CONFIGS = [
    // Attempt 1: STUN only (fastest, works for ~80% of networks)
    {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
      iceTransportPolicy: 'all',
    },
    // Attempt 2: STUN + TURN (handles symmetric NAT, carrier-grade NAT)
    {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        TURN_SERVER,
      ],
      iceTransportPolicy: 'all',
    },
    // Attempt 3: TURN-only UDP (force relay — guaranteed to work if coturn is running)
    {
      iceServers: [TURN_SERVER],
      iceTransportPolicy: 'relay',
    },
  ];

  async function startVideo(src, iceAttempt) {
    src = src || 'decklink-multiview';
    iceAttempt = iceAttempt || 0;

    if (iceAttempt === 0) {
      stopVideo();
      state.videoConnecting = true;
      state.videoError = null;
      render();
    }

    const iceConfig = ICE_CONFIGS[iceAttempt] || ICE_CONFIGS[0];
    const quality = VIDEO_QUALITY[state.videoQuality] || VIDEO_QUALITY.medium;

    try {
      const pc = new RTCPeerConnection(iceConfig);

      // Request video with bandwidth constraint
      const transceiver = pc.addTransceiver('video', { direction: 'recvonly' });

      pc.ontrack = (ev) => {
        if (ev.streams && ev.streams[0]) {
          state.videoStream = ev.streams[0];
          state.videoActive = true;
          state.videoConnecting = false;
          state.videoError = null;
          const video = document.getElementById('operator-multiview');
          if (video) {
            video.srcObject = state.videoStream;
          }
          // Apply bandwidth constraint after connection
          applyBandwidthLimit(pc, quality.maxBitrate);
          // Start stats monitoring
          startVideoStats(pc);
          render();
        }
      };

      // ICE connection state monitoring with TURN fallback
      let iceTimeout = null;
      pc.oniceconnectionstatechange = () => {
        const iceState = pc.iceConnectionState;
        if (iceState === 'connected' || iceState === 'completed') {
          clearTimeout(iceTimeout);
        } else if (iceState === 'failed') {
          clearTimeout(iceTimeout);
          pc.close();
          // Try next ICE config (TURN fallback)
          if (iceAttempt + 1 < ICE_CONFIGS.length) {
            console.log(`Video: ICE failed with config ${iceAttempt}, trying TURN fallback...`);
            startVideo(src, iceAttempt + 1);
          } else {
            state.videoConnecting = false;
            state.videoError = 'Connection failed — network may be too restrictive';
            render();
          }
        } else if (iceState === 'disconnected') {
          // Brief disconnect — wait before declaring failure
          iceTimeout = setTimeout(() => {
            if (pc.iceConnectionState === 'disconnected') {
              state.videoActive = false;
              state.videoError = 'Video disconnected';
              stopVideoStats();
              render();
            }
          }, 5000);
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      // Wait for ICE gathering to complete so the SDP includes all candidates
      // (host, srflx from STUN, relay from TURN). Without this, offer.sdp has
      // zero a=candidate lines — go2rtc gets no remote address and can't send RTP.
      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') { resolve(); return; }
        const timeout = setTimeout(resolve, 6000); // 6s max — proceed with whatever we have
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timeout);
            resolve();
          }
        };
      });

      // Send SDP offer through relay → bridge → go2rtc
      const resp = await sendCommandWithResponse('VIDEO_OFFER', {
        src: src,
        offer: pc.localDescription.sdp,  // full SDP with all gathered ICE candidates
        quality: state.videoQuality,
        maxBitrate: quality.maxBitrate,
      });

      if (resp && resp.answer) {
        await pc.setRemoteDescription(new RTCSessionDescription({
          type: 'answer',
          sdp: resp.answer,
        }));
        state.videoPc = pc;
      } else {
        pc.close();
        if (iceAttempt + 1 < ICE_CONFIGS.length) {
          startVideo(src, iceAttempt + 1);
        } else {
          state.videoConnecting = false;
          state.videoError = resp?.message || 'No answer from bridge — check DeckLink capture';
          render();
        }
      }
    } catch (err) {
      console.warn('Video connection failed:', err);
      if (iceAttempt + 1 < ICE_CONFIGS.length) {
        startVideo(src, iceAttempt + 1);
      } else {
        state.videoConnecting = false;
        state.videoError = err.message || 'Connection failed';
        render();
      }
    }
  }

  function applyBandwidthLimit(pc, maxBitrate) {
    try {
      const receivers = pc.getReceivers();
      for (const receiver of receivers) {
        if (receiver.track?.kind === 'video') {
          const params = receiver.getParameters ? receiver.getParameters() : null;
          // Note: receiver-side bandwidth limiting is limited in spec.
          // We modify the SDP or use sender-side constraints via go2rtc.
          // For now, the quality param is passed to VIDEO_OFFER for server-side control.
        }
      }
    } catch (e) {
      // Not critical — best-effort bandwidth control
    }
  }

  function startVideoStats(pc) {
    stopVideoStats();
    let lastBytes = 0;
    let lastTime = Date.now();
    state.videoStatsInterval = setInterval(async () => {
      try {
        const stats = await pc.getStats();
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            const now = Date.now();
            const elapsed = (now - lastTime) / 1000;
            const bitrate = elapsed > 0 ? Math.round(((report.bytesReceived - lastBytes) * 8) / elapsed) : 0;
            lastBytes = report.bytesReceived;
            lastTime = now;
            state.videoStats = {
              bitrate: bitrate,
              fps: report.framesPerSecond || 0,
              width: report.frameWidth || 0,
              height: report.frameHeight || 0,
              packetsLost: report.packetsLost || 0,
            };
            // Update stats display without full re-render
            const statsEl = document.getElementById('video-stats');
            if (statsEl) {
              const br = bitrate > 1000000 ? `${(bitrate / 1000000).toFixed(1)}M` : `${Math.round(bitrate / 1000)}k`;
              statsEl.textContent = `${br}bps | ${Math.round(state.videoStats.fps)}fps | ${state.videoStats.width}x${state.videoStats.height}`;
            }
          }
        });
      } catch (e) { /* stats not critical */ }
    }, 2000);
  }

  function stopVideoStats() {
    if (state.videoStatsInterval) {
      clearInterval(state.videoStatsInterval);
      state.videoStatsInterval = null;
    }
    state.videoStats = null;
  }

  function setVideoQuality(quality) {
    state.videoQuality = quality;
    localStorage.setItem('paio-video-quality', quality);
    // If video is active, reconnect with new quality
    if (state.videoActive) {
      startVideo();
    }
    render();
  }

  function stopVideo() {
    stopVideoStats();
    if (state.videoPc) {
      state.videoPc.close();
      state.videoPc = null;
    }
    state.videoStream = null;
    state.videoActive = false;
    state.videoConnecting = false;
  }

  // ─── Message Handler ───────────────────────────────────────
  function handleMessage(msg) {
    switch (msg.type) {
      case 'joined':
        state.operatorId = msg.operatorId;
        state.bridgeId = msg.bridgeId;
        state.bridgeName = msg.bridgeName || 'Bridge';
        state.metadata = msg.metadata || {};
        state.hasProject = msg.hasProject || false;
        state.view = 'control';
        state.reconnectAttempt = 0; // Reset on successful connect

        // Save persistent ID for reconnection
        if (msg.persistentId) {
          localStorage.setItem('paio-persistent-id', msg.persistentId);
          localStorage.setItem('paio-bridge-name', msg.bridgeName || 'Bridge');
        }

        // Parse metadata for device info
        parseBridgeMetadata(msg.metadata || {});

        // Start latency pings
        startPingLoop();

        // Query initial state
        queryInitialState();

        render();
        if (state.reconnectAttempt === 0) {
          showToast(`Connected to ${state.bridgeName}`, 'success');
        } else {
          showToast(`Reconnected to ${state.bridgeName}`, 'success');
        }
        break;

      case 'response': {
        const req = state.pendingRequests.get(msg.id);
        if (req) {
          clearTimeout(req.timeout);
          state.pendingRequests.delete(msg.id);
          req.resolve(msg);
        }
        // Also handle inline state updates
        if (msg.atem_state) {
          updateAtemState(msg.atem_state);
        }
        if (msg.mixer) {
          updateMixerState(msg.mixer);
        }
        break;
      }

      case 'event':
        handleEvent(msg.event, msg.data);
        break;

      case 'relay_pong':
        if (msg.ts) {
          state.latencyMs = Math.round(Date.now() - msg.ts);
          const badge = $('.latency-badge');
          if (badge) badge.textContent = `${state.latencyMs}ms`;
        }
        break;

      case 'bridge_disconnected':
        // Save persistent ID for reconnection if provided
        if (msg.persistentId) {
          localStorage.setItem('paio-persistent-id', msg.persistentId);
        }
        showToast('Bridge went offline — reconnecting...', 'error');
        // Don't fully disconnect — let onclose handler trigger auto-reconnect
        clearInterval(state.pingInterval);
        state.pingInterval = null;
        state.pendingRequests.clear();
        // ws will close naturally, triggering onclose → attemptReconnect
        break;

      case 'error':
        showToast(msg.message || 'Error', 'error');
        if (state.view === 'connecting') {
          state.view = 'join';
          render();
        }
        break;
    }
  }

  function handleEvent(eventType, data) {
    if (eventType === 'PROJECT_CONNECTED') {
      // Update labels when a project connects (in case operator joined before project)
      if (data.atem_labels) state.atemLabels = data.atem_labels;
      if (data.mixer_bus != null) state.mixerBus = String(data.mixer_bus);
      render();
    } else if (eventType === 'PROJECT_DISCONNECTED') {
      render();
    } else if (eventType === 'DEVICE_STATUS') {
      // Could update telemetry indicators here
    } else if (eventType === 'ATEM_STATE_CHANGE' || eventType === 'atem_state') {
      updateAtemState(data);
    } else if (eventType === 'MIXER_FADER_CHANGE') {
      // Real-time fader change from X32 listener
      if (data.target === 'ch' && data.index != null) {
        const ch = state.mixerChannels[data.index - 1];
        if (ch) { ch.fader = data.value; }
        // Update visible fader if on current layer
        const layer = MIXER_LAYERS[state.mixerLayer];
        if (layer && layer.target === 'ch' && data.index >= layer.start && data.index <= layer.end) {
          const stripIdx = data.index - layer.start;
          const track = document.querySelectorAll('.mixer-fader-track')[stripIdx];
          if (track) {
            const fill = track.querySelector('.mixer-fader-fill');
            const thumb = track.querySelector('.mixer-fader-thumb');
            const dbLabel = track.parentElement.querySelector('.mixer-db');
            const pct = data.value * 100;
            if (fill) fill.style.height = `${pct}%`;
            if (thumb) thumb.style.bottom = `${pct}%`;
            if (dbLabel) dbLabel.textContent = faderToDb(data.value);
          }
        }
      }
    } else if (eventType === 'MIXER_MUTE_CHANGE') {
      if (data.target === 'ch' && data.index != null) {
        const ch = state.mixerChannels[data.index - 1];
        if (ch) { ch.muted = data.muted; }
        const layer = MIXER_LAYERS[state.mixerLayer];
        if (layer && layer.target === 'ch' && data.index >= layer.start && data.index <= layer.end) {
          const stripIdx = data.index - layer.start;
          const btns = document.querySelectorAll('.mixer-mute-btn');
          const btn = btns[stripIdx];
          if (btn) {
            btn.className = `mixer-mute-btn ${data.muted ? 'muted' : ''}`;
            btn.textContent = data.muted ? 'MUTED' : 'MUTE';
          }
        }
      }
    } else if (eventType === 'MIXER_STATE') {
      updateMixerState(data);
    } else if (eventType === 'METER_UPDATE') {
      // Throttle meter rendering to ~15fps
      const now = Date.now();
      if (data.levels) Object.assign(state.meterLevels, data.levels);
      if (now - state.meterThrottle > 66) {
        state.meterThrottle = now;
        renderMeterBars();
      }
    }
  }

  // ─── Bridge Metadata ───────────────────────────────────────
  function parseBridgeMetadata(meta) {
    state.cameras = meta.cameras || [];
    state.selectedCamera = state.cameras.length > 0 ? state.cameras[0].id : null;
    state.atemInputs = meta.atem_inputs || 8;

    // ATEM source labels: { "1": "CAM 1", "2": "LOWER THIRD", ... }
    if (meta.atem_labels) {
      state.atemLabels = meta.atem_labels;
    }

    // Mixer bus for stream/FOH toggle
    if (meta.mixer_bus != null) {
      state.mixerBus = String(meta.mixer_bus);
    }
  }

  // ─── Initial State Queries ─────────────────────────────────
  async function queryInitialState() {
    // Query ATEM state
    try {
      const resp = await sendCommandWithResponse('QUERY_ATEM_STATE', { atem_id: 'atem1' });
      if (resp.atem_state) {
        updateAtemState(resp.atem_state);
      }
    } catch { /* ok */ }

    // Query mixer state
    try {
      const resp = await sendCommandWithResponse('QUERY_MIXER_STATE', {});
      if (resp.mixer) {
        updateMixerState(resp.mixer);
      }
    } catch { /* ok */ }

    // Load scenes
    try {
      const resp = await sendCommandWithResponse('LOAD_SCENES', { project_name: state.bridgeName });
      if (resp.scenes) {
        state.storedScenes = resp.scenes.map(s => s.id);
        render();
      }
    } catch { /* ok */ }
  }

  // ─── State Updates ─────────────────────────────────────────
  function updateAtemState(atemState) {
    if (!atemState) return;
    // Backend returns { mes: { "0": { program, preview } } } — handle both formats
    const me0 = atemState.mes
      ? (atemState.mes['0'] || atemState.mes[0] || {})
      : (atemState.me0 || atemState);
    if (me0.program != null) state.atemProgram = me0.program;
    if (me0.preview != null) state.atemPreview = me0.preview;
    renderAtemButtons();
  }

  // ─── Mixer Layer Definitions (mirrors MixerControl.jsx) ──────
  const MIXER_LAYERS = [
    { label: '1-8',   start: 1,  end: 8,  target: 'ch' },
    { label: '9-16',  start: 9,  end: 16, target: 'ch' },
    { label: '17-24', start: 17, end: 24, target: 'ch' },
    { label: '25-32', start: 25, end: 32, target: 'ch' },
    { label: 'DCA',   start: 1,  end: 8,  target: 'dca' },
    { label: 'Bus',   start: 1,  end: 16, target: 'bus' },
    { label: 'Main',  start: 0,  end: 0,  target: 'main' },
  ];

  function updateMixerState(mixerData) {
    if (!mixerData) return;
    // Backend returns { channels: {1:{...},2:{...},...}, dcas: {...}, buses: {...}, main: {...} }
    if (mixerData.channels) {
      // Convert object-keyed channels to array indexed by (index-1)
      const chObj = mixerData.channels;
      const arr = [];
      const maxCh = 32;
      for (let i = 1; i <= maxCh; i++) {
        const ch = chObj[i] || chObj[String(i)] || {};
        arr.push({ index: i, name: ch.name || `Ch ${i}`, fader: ch.fader || 0, muted: !!(ch.mute), ...ch });
      }
      state.mixerChannels = arr;
    }
    if (mixerData.dcas) {
      const obj = mixerData.dcas;
      const arr = [];
      for (let i = 1; i <= 8; i++) {
        const d = obj[i] || obj[String(i)] || {};
        arr.push({ index: i, name: d.name || `DCA ${i}`, fader: d.fader || 0, muted: !!(d.mute), ...d });
      }
      state.mixerDcas = arr;
    }
    if (mixerData.buses) {
      const obj = mixerData.buses;
      const arr = [];
      for (let i = 1; i <= 16; i++) {
        const b = obj[i] || obj[String(i)] || {};
        arr.push({ index: i, name: b.name || `Bus ${i}`, fader: b.fader || 0, muted: !!(b.mute), ...b });
      }
      state.mixerBuses = arr;
    }
    if (mixerData.main) {
      state.mixerMain = { index: 0, name: 'Main L/R', fader: mixerData.main.fader || 0, muted: !!(mixerData.main.mute) };
    }
    if (mixerData.mix_bus != null) {
      state.mixerBus = mixerData.mix_bus;
    }
    renderMixerStrips();
  }

  // ─── Ping Loop ─────────────────────────────────────────────
  function startPingLoop() {
    clearInterval(state.pingInterval);
    state.pingInterval = setInterval(() => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({
          type: 'relay_ping',
          pingId: `web_${Date.now()}`,
          ts: Date.now(),
        }));
      }
    }, PING_INTERVAL_MS);
  }

  // ─── ATEM Actions ──────────────────────────────────────────
  function atemSetProgram(input) {
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'program',
      input: input,
      me: 0,
    });
    state.atemProgram = input;
    renderAtemButtons();
  }

  function atemSetPreview(input) {
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'preview',
      input: input,
      me: 0,
    });
    state.atemPreview = input;
    renderAtemButtons();
  }

  function atemCut() {
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'cut',
      me: 0,
    });
    // Swap program/preview locally for instant feedback
    const tmp = state.atemProgram;
    state.atemProgram = state.atemPreview;
    state.atemPreview = tmp;
    renderAtemButtons();
  }

  function atemAuto() {
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'auto',
      me: 0,
      style: state.transitionStyle,
    });
  }

  function atemFTB() {
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'ftb',
      me: 0,
    });
  }

  function atemSetTransitionStyle(style) {
    state.transitionStyle = style;
    sendCommand('ATEM_COMMAND', {
      atem_id: 'atem1',
      command: 'set_transition_style',
      me: 0,
      style: style,
    });
    renderTransitionButtons();
  }

  // ─── PTZ Actions ───────────────────────────────────────────
  function ptzMove(direction, speed) {
    sendCommand('PTZ_MOVE', {
      camera_id: state.selectedCamera,
      direction: direction,
      speed: speed || 5,
    });
  }

  function ptzStop() {
    sendCommand('PTZ_MOVE', {
      camera_id: state.selectedCamera,
      direction: 'stop',
      speed: 0,
    });
  }

  function ptzRecallPreset(presetId) {
    sendCommand('PTZ_RECALL_PRESET', {
      camera_id: state.selectedCamera,
      preset_id: presetId,
    });
    showToast(`Preset ${presetId} recalled`, 'success');
  }

  // ─── PTZ Joystick ──────────────────────────────────────────
  function setupJoystick(joystickEl) {
    let active = false;
    let rect;
    let lastDir = null;

    function getDirection(clientX, clientY) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = (clientX - cx) / (rect.width / 2);
      const dy = (clientY - cy) / (rect.height / 2);
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist < 0.15) return { direction: 'stop', speed: 0 };

      const speed = Math.min(Math.round(dist * 15), 15);
      const angle = Math.atan2(dy, dx) * (180 / Math.PI);

      let direction;
      if (angle >= -22.5 && angle < 22.5) direction = 'right';
      else if (angle >= 22.5 && angle < 67.5) direction = 'down-right';
      else if (angle >= 67.5 && angle < 112.5) direction = 'down';
      else if (angle >= 112.5 && angle < 157.5) direction = 'down-left';
      else if (angle >= 157.5 || angle < -157.5) direction = 'left';
      else if (angle >= -157.5 && angle < -112.5) direction = 'up-left';
      else if (angle >= -112.5 && angle < -67.5) direction = 'up';
      else direction = 'up-right';

      return { direction, speed };
    }

    function onStart(e) {
      e.preventDefault();
      active = true;
      rect = joystickEl.getBoundingClientRect();
      joystickEl.classList.add('active');
      const touch = e.touches ? e.touches[0] : e;
      handleMove(touch.clientX, touch.clientY);
    }

    function onMove(e) {
      if (!active) return;
      e.preventDefault();
      const touch = e.touches ? e.touches[0] : e;
      handleMove(touch.clientX, touch.clientY);
    }

    function handleMove(clientX, clientY) {
      const { direction, speed } = getDirection(clientX, clientY);
      if (direction !== lastDir) {
        lastDir = direction;
        if (direction === 'stop') {
          ptzStop();
        } else {
          ptzMove(direction, speed);
        }
      }
    }

    function onEnd() {
      if (!active) return;
      active = false;
      lastDir = null;
      joystickEl.classList.remove('active');
      ptzStop();
    }

    joystickEl.addEventListener('mousedown', onStart);
    joystickEl.addEventListener('touchstart', onStart, { passive: false });
    _addDocHandler('mousemove', onMove);
    _addDocHandler('touchmove', onMove, { passive: false });
    _addDocHandler('mouseup', onEnd);
    _addDocHandler('touchend', onEnd);
  }

  // ─── Mixer Actions ─────────────────────────────────────────
  function mixerSetFader(index, value, target) {
    target = target || 'ch';
    const cmd = { target, index, value };
    // Stream view: send as bus send command
    if (target === 'ch' && state.mixerViewMode === 'stream' && state.mixerBus) {
      cmd.bus = state.mixerBus;
    }
    sendCommand('MIXER_FADER', cmd);
  }

  function mixerToggleMute(index, currentlyMuted, target) {
    target = target || 'ch';
    const newMuted = !currentlyMuted;
    const cmd = { target, index, muted: newMuted };
    if (target === 'ch' && state.mixerViewMode === 'stream' && state.mixerBus) {
      cmd.bus = state.mixerBus;
    }
    sendCommand('MIXER_MUTE', cmd);
    // Optimistic local update
    const arr = target === 'dca' ? state.mixerDcas :
                target === 'bus' ? state.mixerBuses :
                state.mixerChannels;
    const ch = arr.find(c => c.index === index);
    if (ch) {
      ch.muted = newMuted;
      ch.mute = newMuted;
      renderMixerStrips();
    }
  }

  // ─── Scene Actions ─────────────────────────────────────────
  function recallScene(sceneId) {
    sendCommand('RECALL_SCENE', {
      scene_id: sceneId,
      project_name: state.bridgeName,
    });
    showToast(`Scene ${sceneId} recalled`, 'success');
  }

  // ─── Fader Touch Handler ───────────────────────────────────
  function setupFader(trackEl, channelIndex, target) {
    let active = false;
    let rect;

    function getValue(clientY) {
      const pct = 1 - (clientY - rect.top) / rect.height;
      return Math.max(0, Math.min(1, pct));
    }

    function onStart(e) {
      e.preventDefault();
      active = true;
      rect = trackEl.getBoundingClientRect();
      const touch = e.touches ? e.touches[0] : e;
      update(touch.clientY);
    }

    function onMove(e) {
      if (!active) return;
      e.preventDefault();
      const touch = e.touches ? e.touches[0] : e;
      update(touch.clientY);
    }

    function update(clientY) {
      const val = getValue(clientY);
      const fill = trackEl.querySelector('.mixer-fader-fill');
      const thumb = trackEl.querySelector('.mixer-fader-thumb');
      // db label is in the parent strip, not in the fader-meter-row sibling
      const strip = trackEl.closest('.mixer-strip');
      const dbLabel = strip ? strip.querySelector('.mixer-db') : null;
      if (fill) fill.style.height = `${val * 100}%`;
      if (thumb) thumb.style.bottom = `${val * 100}%`;
      if (dbLabel) dbLabel.textContent = faderToDb(val);
      mixerSetFader(channelIndex, val, target);
    }

    function onEnd() {
      active = false;
    }

    trackEl.addEventListener('mousedown', onStart);
    trackEl.addEventListener('touchstart', onStart, { passive: false });
    _addDocHandler('mousemove', onMove);
    _addDocHandler('touchmove', onMove, { passive: false });
    _addDocHandler('mouseup', onEnd);
    _addDocHandler('touchend', onEnd);
  }

  function faderToDb(val) {
    if (val <= 0) return '-inf';
    // X32 fader curve approximation
    const db = 40 * Math.log10(val);
    if (db < -60) return '-inf';
    return `${db > 0 ? '+' : ''}${db.toFixed(0)}`;
  }

  // ─── Section Toggle ────────────────────────────────────────
  function toggleSection(sectionId) {
    state.collapsedSections[sectionId] = !state.collapsedSections[sectionId];
    const section = document.getElementById(`section-${sectionId}`);
    if (section) {
      section.classList.toggle('collapsed', !!state.collapsedSections[sectionId]);
    }
  }

  // ─── Rendering ─────────────────────────────────────────────
  function render() {
    const container = app();
    container.innerHTML = '';

    switch (state.view) {
      case 'join':
        container.appendChild(renderJoinScreen());
        break;
      case 'connecting':
        container.appendChild(renderConnectingScreen());
        break;
      case 'reconnecting':
        container.appendChild(renderReconnectingScreen());
        break;
      case 'control':
        container.appendChild(renderHeader());
        container.appendChild(renderControlSurface());
        break;
    }
  }

  // ─── Join Screen ───────────────────────────────────────────
  function renderJoinScreen() {
    // Check URL params for pre-filled code
    const params = new URLSearchParams(window.location.search);
    const preCode = params.get('code') || '';
    const savedName = localStorage.getItem('paio-operator-name') || '';
    const savedPersistentId = localStorage.getItem('paio-persistent-id');
    const savedBridgeName = localStorage.getItem('paio-bridge-name');

    const formChildren = [];

    // Reconnect option if we have a saved bridge
    if (savedPersistentId && savedBridgeName) {
      formChildren.push(
        el('button', {
          className: 'btn btn-primary',
          style: { marginBottom: '16px', width: '100%' },
          onClick: () => {
            const name = ($('#join-name') || {}).value || savedName;
            if (name) localStorage.setItem('paio-operator-name', name);
            connect(null, name || 'Web Operator', savedPersistentId);
          },
        }, `Reconnect to ${savedBridgeName}`),
        el('div', {
          style: { textAlign: 'center', color: 'var(--text-dim, #666)', fontSize: '0.85rem', marginBottom: '12px' },
        }, 'or join with a new code'),
      );
    }

    formChildren.push(
      el('label', null, 'Join Code'),
      el('input', {
        type: 'text',
        id: 'join-code',
        placeholder: 'XXXX-YYYY',
        value: preCode,
        maxLength: '9',
        autocomplete: 'off',
        autocapitalize: 'characters',
      }),
      el('label', null, 'Your Name'),
      el('input', {
        type: 'text',
        id: 'join-name',
        className: 'name-input',
        placeholder: 'Operator name',
        value: savedName,
        autocomplete: 'name',
      }),
      el('div', { className: 'join-error', id: 'join-error' }),
      el('button', {
        className: 'btn btn-primary',
        id: 'join-btn',
        onClick: handleJoinClick,
      }, 'Connect'),
    );

    const screen = el('div', { className: 'join-screen' },
      el('div', { className: 'join-logo' }, '\uD83C\uDFAC'),
      el('div', { className: 'join-title' }, 'ProductionAIO'),
      el('div', { className: 'join-subtitle' }, 'Remote Operator'),
      el('div', { className: 'join-form' }, ...formChildren),
    );

    // Auto-format join code input
    setTimeout(() => {
      const input = $('#join-code');
      if (input) {
        input.addEventListener('input', formatJoinCode);
        if (!savedPersistentId) input.focus();
      }
    }, 50);

    return screen;
  }

  function formatJoinCode(e) {
    let val = e.target.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (val.length > 4) {
      val = val.slice(0, 4) + '-' + val.slice(4, 8);
    }
    e.target.value = val;
  }

  function handleJoinClick() {
    const code = ($('#join-code') || {}).value || '';
    const name = ($('#join-name') || {}).value || '';
    const errEl = $('#join-error');

    if (code.replace('-', '').length < 8) {
      if (errEl) errEl.textContent = 'Enter a valid 8-character join code';
      return;
    }

    // Save name for next time
    if (name) localStorage.setItem('paio-operator-name', name);

    connect(code, name);
  }

  // ─── Connecting Screen ─────────────────────────────────────
  function renderConnectingScreen() {
    return el('div', { className: 'join-screen' },
      el('div', { className: 'join-spinner' }),
      el('div', { className: 'join-title', style: { marginTop: '16px' } }, 'Connecting...'),
      el('div', { className: 'join-subtitle' }, 'Joining bridge via relay'),
      el('button', {
        className: 'btn btn-ghost',
        style: { marginTop: '16px', width: '140px' },
        onClick: disconnect,
      }, 'Cancel'),
    );
  }

  function renderReconnectingScreen() {
    const delay = Math.min(1000 * Math.pow(2, state.reconnectAttempt - 1), 30000);
    const delaySec = Math.round(delay / 1000);
    const cancelFn = () => {
      clearTimeout(state.reconnectTimer);
      state.reconnectAttempt = 0;
      state.intentionalDisconnect = true;
      state.view = 'join';
      render();
    };

    // If we have metadata, keep the control surface visible with a banner overlay
    if (state.metadata && Object.keys(state.metadata).length > 0) {
      const wrapper = el('div', { style: { position: 'relative', display: 'contents' } });
      const banner = el('div', { className: 'reconnecting-banner' },
        el('span', { className: 'reconnecting-spinner' }),
        el('span', {}, `Reconnecting… attempt ${state.reconnectAttempt}/${state.reconnectMaxAttempts} (retrying in ${delaySec}s)`),
        el('button', { className: 'reconnecting-banner-cancel', onClick: cancelFn }, '×'),
      );
      const frag = document.createDocumentFragment();
      frag.appendChild(banner);
      frag.appendChild(renderHeader());
      frag.appendChild(renderControlSurface());
      return frag;
    }

    // No metadata (dropped during initial connect) — full screen
    return el('div', { className: 'join-screen' },
      el('div', { className: 'join-spinner' }),
      el('div', { className: 'join-title', style: { marginTop: '16px' } }, 'Reconnecting...'),
      el('div', { className: 'join-subtitle' },
        `Attempt ${state.reconnectAttempt}/${state.reconnectMaxAttempts} — retrying in ${delaySec}s`
      ),
      el('div', { className: 'join-subtitle', style: { marginTop: '8px', opacity: 0.6 } },
        state.bridgeName ? `to ${state.bridgeName}` : ''
      ),
      el('button', {
        className: 'btn btn-ghost',
        style: { marginTop: '16px', width: '140px' },
        onClick: cancelFn,
      }, 'Cancel'),
    );
  }

  // ─── Header ────────────────────────────────────────────────
  function renderHeader() {
    return el('div', { className: 'op-header' },
      el('div', { className: 'connection-dot' }),
      el('div', { className: 'op-header-title' }, state.bridgeName),
      el('div', { className: 'latency-badge' }, state.latencyMs != null ? `${state.latencyMs}ms` : '...'),
      el('button', { className: 'btn-disconnect', onClick: disconnect }, 'Disconnect'),
    );
  }

  // ─── Control Surface ──────────────────────────────────────
  function renderControlSurface() {
    const surface = el('div', { className: 'control-surface' });
    const meta = state.metadata;

    const hasAtem = !!meta.atem_ip;
    const hasCameras = state.cameras.length > 0;
    const hasMixer = !!meta.mixer_type || !!meta.mixer_ip;
    const hasAnything = hasAtem || hasCameras || hasMixer;

    if (!hasAnything && !state.hasProject) {
      surface.appendChild(el('div', { className: 'no-devices' },
        'No devices detected on this bridge. Make sure the client has connected devices.'));
      return surface;
    }

    // Multiview video
    surface.appendChild(renderVideoSection());

    // ATEM section
    if (hasAtem) {
      surface.appendChild(renderAtemSection());
    }

    // PTZ section
    if (hasCameras) {
      surface.appendChild(renderPtzSection());
    }

    // Mixer section
    if (hasMixer) {
      surface.appendChild(renderMixerSection());
    }

    // Scenes section (always show if connected)
    surface.appendChild(renderSceneSection());

    return surface;
  }

  // ─── Video Section ─────────────────────────────────────────
  function renderVideoSection() {
    const collapsed = state.collapsedSections['video'];
    const section = el('div', {
      className: `section ${collapsed ? 'collapsed' : ''}`,
      id: 'section-video',
    });

    section.appendChild(el('div', {
      className: 'section-header',
      onClick: () => toggleSection('video'),
    },
      el('span', { className: 'section-icon' }, '\uD83D\uDCF9'),
      el('span', { className: 'section-title' }, 'Multiview'),
      el('span', { className: 'section-chevron' }, '\u25BC'),
    ));

    const body = el('div', { className: 'section-body' });

    if (state.videoActive && state.videoStream) {
      const video = el('video', {
        id: 'operator-multiview',
        className: 'multiview-video',
        autoplay: '',
        playsinline: '',
        muted: '',
      });
      video.srcObject = state.videoStream;
      body.appendChild(video);

      // Stats bar
      body.appendChild(el('div', { className: 'video-stats-bar' },
        el('span', { id: 'video-stats', className: 'video-stats-text' }, '...'),
        el('span', { className: 'video-quality-label' }, state.videoQuality.toUpperCase()),
      ));

      // Controls row
      const controls = el('div', { className: 'video-controls' });

      // Quality selector
      const qualityGroup = el('div', { className: 'video-quality-group' });
      ['low', 'medium', 'high'].forEach(q => {
        const preset = VIDEO_QUALITY[q];
        qualityGroup.appendChild(el('button', {
          className: `btn-video-quality ${state.videoQuality === q ? 'active' : ''}`,
          onClick: () => setVideoQuality(q),
          title: `${preset.width}x${preset.height}`,
        }, preset.label));
      });
      controls.appendChild(qualityGroup);

      controls.appendChild(el('button', {
        className: 'btn-video-stop',
        onClick: () => { stopVideo(); render(); },
      }, 'Disconnect'));

      body.appendChild(controls);

    } else if (state.videoConnecting) {
      body.appendChild(el('div', { className: 'video-placeholder' },
        el('div', { className: 'video-connecting-spinner' }),
        el('div', { className: 'video-placeholder-text' }, 'Connecting...'),
      ));

    } else {
      // Quality picker before connecting
      const qualityPicker = el('div', { className: 'video-quality-picker' });
      ['low', 'medium', 'high'].forEach(q => {
        const preset = VIDEO_QUALITY[q];
        qualityPicker.appendChild(el('button', {
          className: `btn-video-quality-pick ${state.videoQuality === q ? 'active' : ''}`,
          onClick: () => { state.videoQuality = q; localStorage.setItem('paio-video-quality', q); render(); },
        },
          el('div', { className: 'vqp-label' }, q.charAt(0).toUpperCase() + q.slice(1)),
          el('div', { className: 'vqp-detail' }, `${preset.width}x${preset.height} \u2022 ${preset.label.split('(')[1]?.replace(')', '') || ''}`),
        ));
      });

      body.appendChild(el('div', { className: 'video-placeholder' },
        state.videoError
          ? el('div', { className: 'video-error-text' }, state.videoError)
          : el('div', { className: 'video-placeholder-text' }, 'Select quality and connect'),
        qualityPicker,
        el('button', {
          className: 'btn-video-connect',
          onClick: () => startVideo('decklink-multiview'),
        }, '\uD83D\uDCF9 Connect Multiview'),
      ));
    }

    section.appendChild(body);
    return section;
  }

  // ─── ATEM Section ──────────────────────────────────────────
  function renderAtemSection() {
    const collapsed = state.collapsedSections['atem'];
    const section = el('div', {
      className: `section ${collapsed ? 'collapsed' : ''}`,
      id: 'section-atem',
    });

    section.appendChild(el('div', {
      className: 'section-header',
      onClick: () => toggleSection('atem'),
    },
      el('span', { className: 'section-icon' }, '\uD83C\uDFA5'),
      el('span', { className: 'section-title' }, 'ATEM Switcher'),
      el('span', { className: 'section-chevron' }, '\u25BC'),
    ));

    const body = el('div', { className: 'section-body' });

    // Program row
    body.appendChild(el('div', { className: 'atem-row-label' }, 'Program'));
    const pgmRow = el('div', { className: 'atem-row', id: 'atem-pgm-row' });
    for (let i = 1; i <= state.atemInputs; i++) {
      const label = state.atemLabels[i] || state.atemLabels[String(i)] || String(i);
      const btn = el('button', {
        className: `atem-btn ${state.atemProgram === i ? 'pgm' : ''}`,
        'data-input': String(i),
        title: label,
        onClick: () => atemSetProgram(i),
      }, label);
      pgmRow.appendChild(btn);
    }
    body.appendChild(pgmRow);

    // Preview row
    body.appendChild(el('div', { className: 'atem-row-label' }, 'Preview'));
    const pvwRow = el('div', { className: 'atem-row', id: 'atem-pvw-row' });
    for (let i = 1; i <= state.atemInputs; i++) {
      const label = state.atemLabels[i] || state.atemLabels[String(i)] || String(i);
      const btn = el('button', {
        className: `atem-btn ${state.atemPreview === i ? 'pvw' : ''}`,
        'data-input': String(i),
        title: label,
        onClick: () => atemSetPreview(i),
      }, label);
      pvwRow.appendChild(btn);
    }
    body.appendChild(pvwRow);

    // Transition buttons
    const transRow = el('div', { className: 'atem-transition-row' });
    transRow.appendChild(el('button', { className: 'atem-cut-btn', onClick: atemCut }, 'CUT'));
    transRow.appendChild(el('button', { className: 'atem-auto-btn', onClick: atemAuto }, 'AUTO'));
    transRow.appendChild(el('button', { className: 'atem-ftb-btn', onClick: atemFTB }, 'FTB'));
    body.appendChild(transRow);

    // Transition style buttons
    const styleRow = el('div', { className: 'atem-style-row', id: 'atem-style-row' });
    ['mix', 'dip', 'wipe'].forEach(style => {
      styleRow.appendChild(el('button', {
        className: `atem-style-btn ${state.transitionStyle === style ? 'active' : ''}`,
        'data-style': style,
        onClick: () => atemSetTransitionStyle(style),
      }, style.charAt(0).toUpperCase() + style.slice(1)));
    });
    body.appendChild(styleRow);

    section.appendChild(body);
    return section;
  }

  function renderTransitionButtons() {
    const row = $('#atem-style-row');
    if (!row) return;
    row.querySelectorAll('.atem-style-btn').forEach(btn => {
      btn.className = `atem-style-btn ${btn.dataset.style === state.transitionStyle ? 'active' : ''}`;
    });
  }

  function renderAtemButtons() {
    const pgmRow = $('#atem-pgm-row');
    const pvwRow = $('#atem-pvw-row');
    if (!pgmRow || !pvwRow) return;

    pgmRow.querySelectorAll('.atem-btn').forEach(btn => {
      const input = parseInt(btn.dataset.input);
      const label = state.atemLabels[input] || state.atemLabels[String(input)] || String(input);
      btn.className = `atem-btn ${state.atemProgram === input ? 'pgm' : ''}`;
      btn.textContent = label;
      btn.title = label;
    });
    pvwRow.querySelectorAll('.atem-btn').forEach(btn => {
      const input = parseInt(btn.dataset.input);
      const label = state.atemLabels[input] || state.atemLabels[String(input)] || String(input);
      btn.className = `atem-btn ${state.atemPreview === input ? 'pvw' : ''}`;
      btn.textContent = label;
      btn.title = label;
    });
  }

  // ─── PTZ Section ───────────────────────────────────────────
  function renderPtzSection() {
    const collapsed = state.collapsedSections['ptz'];
    const section = el('div', {
      className: `section ${collapsed ? 'collapsed' : ''}`,
      id: 'section-ptz',
    });

    section.appendChild(el('div', {
      className: 'section-header',
      onClick: () => toggleSection('ptz'),
    },
      el('span', { className: 'section-icon' }, '\uD83D\uDCF9'),
      el('span', { className: 'section-title' }, 'PTZ Camera'),
      el('span', { className: 'section-chevron' }, '\u25BC'),
    ));

    const body = el('div', { className: 'section-body' });

    // Camera tabs
    if (state.cameras.length > 1) {
      const tabs = el('div', { className: 'ptz-camera-tabs' });
      state.cameras.forEach(cam => {
        const isActive = state.selectedCamera === cam.id;
        tabs.appendChild(el('button', {
          className: `ptz-tab ${isActive ? 'active' : ''}`,
          onClick: () => {
            state.selectedCamera = cam.id;
            render();
          },
        }, cam.name || cam.id));
      });
      body.appendChild(tabs);
    }

    // Controls grid
    const controls = el('div', { className: 'ptz-controls' });

    // Joystick
    const joystickArea = el('div', { className: 'ptz-joystick-area' });
    const joystick = el('div', { className: 'ptz-joystick', id: 'ptz-joystick' });
    joystickArea.appendChild(joystick);
    joystickArea.appendChild(el('div', { style: { fontSize: '10px', color: 'var(--text-dim)' } }, 'Drag to pan/tilt'));
    controls.appendChild(joystickArea);

    // Right: zoom + presets
    const rightCol = el('div', { className: 'ptz-right-controls' });

    // Zoom
    rightCol.appendChild(el('div', { className: 'ptz-zoom-label' }, 'Zoom'));
    const zoomRow = el('div', { className: 'ptz-zoom-row' });
    const zoomOutBtn = el('button', { className: 'ptz-zoom-btn' }, '\u2212');
    const zoomInBtn = el('button', { className: 'ptz-zoom-btn' }, '+');

    // Zoom with press-and-hold
    function addZoomHold(btn, direction) {
      let interval;
      function start(e) {
        e.preventDefault();
        ptzMove(direction, 5);
        interval = setInterval(() => ptzMove(direction, 5), 200);
      }
      function stop() {
        clearInterval(interval);
        ptzStop();
      }
      btn.addEventListener('mousedown', start);
      btn.addEventListener('touchstart', start, { passive: false });
      btn.addEventListener('mouseup', stop);
      btn.addEventListener('mouseleave', stop);
      btn.addEventListener('touchend', stop);
      btn.addEventListener('touchcancel', stop);
    }

    addZoomHold(zoomOutBtn, 'zoom-out');
    addZoomHold(zoomInBtn, 'zoom-in');

    zoomRow.appendChild(zoomOutBtn);
    zoomRow.appendChild(zoomInBtn);
    rightCol.appendChild(zoomRow);

    // Presets
    rightCol.appendChild(el('div', { className: 'ptz-preset-label' }, 'Presets'));
    const presetGrid = el('div', { className: 'ptz-presets' });
    for (let i = 1; i <= 8; i++) {
      presetGrid.appendChild(el('button', {
        className: 'ptz-preset-btn',
        onClick: () => ptzRecallPreset(i),
      }, String(i)));
    }
    rightCol.appendChild(presetGrid);

    controls.appendChild(rightCol);
    body.appendChild(controls);
    section.appendChild(body);

    // Setup joystick after DOM insert — clean up previous doc handlers first
    setTimeout(() => {
      _cleanupDocHandlers();
      const jEl = $('#ptz-joystick');
      if (jEl) setupJoystick(jEl);
    }, 0);

    return section;
  }

  // ─── Mixer helpers ─────────────────────────────────────────
  function getMixerStripsForLayer() {
    const layer = MIXER_LAYERS[state.mixerLayer];
    if (!layer) return [];

    if (layer.target === 'main') {
      return [state.mixerMain || { index: 0, name: 'Main L/R', fader: 0, muted: false }];
    }

    const source = layer.target === 'dca' ? state.mixerDcas :
                   layer.target === 'bus' ? state.mixerBuses :
                   state.mixerChannels;

    const strips = [];
    for (let i = layer.start; i <= layer.end; i++) {
      // arrays are 0-based, index 1-based
      const ch = source[i - 1] || { index: i, name: `${layer.target === 'dca' ? 'DCA' : layer.target === 'bus' ? 'Bus' : 'Ch'} ${i}`, fader: 0, muted: false };

      let fader = ch.fader || 0;
      let muted = !!(ch.muted || ch.mute);

      // Stream view: use bus send levels if mix_bus is assigned
      if (layer.target === 'ch' && state.mixerViewMode === 'stream' && state.mixerBus) {
        const busIdx = parseInt(state.mixerBus, 10);
        const sends = ch.sends || {};
        const send = sends[busIdx] || sends[String(busIdx)] || {};
        fader = send.level != null ? send.level : ch.fader || 0;
        muted = send.on === false;
      }

      strips.push({ ...ch, fader, muted });
    }
    return strips;
  }

  function getMixerCommandTarget() {
    const layer = MIXER_LAYERS[state.mixerLayer];
    return layer ? layer.target : 'ch';
  }

  // ─── Mixer Section ─────────────────────────────────────────
  function renderMixerSection() {
    const collapsed = state.collapsedSections['mixer'];
    const section = el('div', {
      className: `section ${collapsed ? 'collapsed' : ''}`,
      id: 'section-mixer',
    });

    section.appendChild(el('div', {
      className: 'section-header',
      onClick: () => toggleSection('mixer'),
    },
      el('span', { className: 'section-icon' }, '\uD83C\uDFB5'),
      el('span', { className: 'section-title' }, 'Audio Mixer'),
      el('span', { className: 'section-chevron' }, '\u25BC'),
    ));

    const body = el('div', { className: 'section-body' });

    // Stream/FOH toggle — only show if mix_bus is configured
    if (state.mixerBus) {
      const toggleRow = el('div', { className: 'mixer-view-toggle' });
      ['foh', 'stream'].forEach(mode => {
        toggleRow.appendChild(el('button', {
          className: `mixer-view-btn ${state.mixerViewMode === mode ? 'active' : ''}`,
          onClick: () => {
            state.mixerViewMode = mode;
            renderMixerStrips();
            // Also update toggle active states without full re-render
            toggleRow.querySelectorAll('.mixer-view-btn').forEach(b => {
              b.classList.toggle('active', b.dataset.mode === mode);
            });
          },
          'data-mode': mode,
        }, mode === 'foh' ? 'FOH Mix' : 'Stream Mix'));
      });
      body.appendChild(toggleRow);
    }

    // Layer tabs
    const tabs = el('div', { className: 'mixer-layer-tabs' });
    MIXER_LAYERS.forEach((layer, i) => {
      tabs.appendChild(el('button', {
        className: `mixer-layer-tab ${state.mixerLayer === i ? 'active' : ''}`,
        onClick: () => {
          state.mixerLayer = i;
          // Update tab active states
          tabs.querySelectorAll('.mixer-layer-tab').forEach((t, ti) => {
            t.classList.toggle('active', ti === i);
          });
          renderMixerStrips();
        },
      }, layer.label));
    });
    body.appendChild(tabs);

    // Fader strips
    const strips = el('div', { className: 'mixer-strips', id: 'mixer-strips' });
    getMixerStripsForLayer().forEach(ch => strips.appendChild(renderMixerStrip(ch)));
    body.appendChild(strips);

    section.appendChild(body);

    // Setup faders after DOM insert — clean up previous doc handlers first
    setTimeout(() => {
      _cleanupDocHandlers();
      const target = getMixerCommandTarget();
      document.querySelectorAll('.mixer-fader-track').forEach((track, idx) => {
        const strips = getMixerStripsForLayer();
        const ch = strips[idx] || {};
        setupFader(track, ch.index != null ? ch.index : idx + 1, target);
      });
    }, 0);

    return section;
  }

  function renderMixerStrip(ch) {
    const faderVal = ch.fader || 0;
    const meterKey = `ch${ch.index}`;
    const meterVal = state.meterLevels[meterKey] || 0;
    const strip = el('div', { className: 'mixer-strip', 'data-ch': String(ch.index) },
      el('div', { className: 'mixer-strip-name', title: ch.name || `Ch ${ch.index}` }, ch.name || `Ch ${ch.index}`),
      el('div', { className: 'mixer-fader-meter-row' },
        // Meter bar
        el('div', { className: 'mixer-meter-track', 'data-meter': meterKey },
          el('div', {
            className: `mixer-meter-fill ${meterVal > 0.9 ? 'clip' : meterVal > 0.75 ? 'hot' : ''}`,
            style: { height: `${meterVal * 100}%` },
          }),
        ),
        // Fader
        el('div', { className: 'mixer-fader-track' },
          el('div', { className: 'mixer-fader-fill', style: { height: `${faderVal * 100}%` } }),
          el('div', { className: 'mixer-fader-thumb', style: { bottom: `${faderVal * 100}%` } }),
        ),
      ),
      el('div', { className: 'mixer-db' }, faderToDb(faderVal)),
      el('button', {
        className: `mixer-mute-btn ${(ch.muted || ch.mute) ? 'muted' : ''}`,
        onClick: () => mixerToggleMute(ch.index, !!(ch.muted || ch.mute), getMixerCommandTarget()),
      }, (ch.muted || ch.mute) ? 'MUTED' : 'MUTE'),
    );
    return strip;
  }

  function renderMixerStrips() {
    const container = $('#mixer-strips');
    if (!container) return;
    container.innerHTML = '';
    const strips = getMixerStripsForLayer();
    strips.forEach(ch => container.appendChild(renderMixerStrip(ch)));

    // Re-setup faders — clean up previous document handlers first
    setTimeout(() => {
      _cleanupDocHandlers();
      const target = getMixerCommandTarget();
      container.querySelectorAll('.mixer-fader-track').forEach((track, idx) => {
        const ch = strips[idx] || {};
        setupFader(track, ch.index != null ? ch.index : idx + 1, target);
      });
      // Re-attach joystick if the PTZ section is still in DOM
      const jEl = $('#ptz-joystick');
      if (jEl) setupJoystick(jEl);
    }, 0);
  }

  function renderMeterBars() {
    // Update meter bars in-place without re-rendering strips
    const layer = MIXER_LAYERS[state.mixerLayer];
    if (!layer || layer.target !== 'ch') return; // meters only for channel strips
    for (const [key, val] of Object.entries(state.meterLevels)) {
      const el = document.querySelector(`[data-meter="${key}"]`);
      if (!el) continue;
      const fill = el.querySelector('.mixer-meter-fill');
      if (!fill) continue;
      fill.style.height = `${val * 100}%`;
      fill.className = `mixer-meter-fill ${val > 0.9 ? 'clip' : val > 0.75 ? 'hot' : ''}`;
    }
  }

  // ─── Scene Section ─────────────────────────────────────────
  function renderSceneSection() {
    const collapsed = state.collapsedSections['scenes'];
    const section = el('div', {
      className: `section ${collapsed ? 'collapsed' : ''}`,
      id: 'section-scenes',
    });

    section.appendChild(el('div', {
      className: 'section-header',
      onClick: () => toggleSection('scenes'),
    },
      el('span', { className: 'section-icon' }, '\uD83C\uDFAD'),
      el('span', { className: 'section-title' }, 'Scenes'),
      el('span', { className: 'section-chevron' }, '\u25BC'),
    ));

    const body = el('div', { className: 'section-body' });
    const grid = el('div', { className: 'scene-grid' });

    for (let i = 1; i <= 8; i++) {
      const isStored = state.storedScenes.includes(i);
      const btn = el('button', {
        className: `scene-btn ${isStored ? 'stored' : ''}`,
        onClick: () => recallScene(i),
      },
        String(i),
        el('span', { className: 'scene-label' }, isStored ? 'Stored' : 'Empty'),
      );
      grid.appendChild(btn);
    }

    body.appendChild(grid);
    section.appendChild(body);
    return section;
  }

  // ─── Init ──────────────────────────────────────────────────
  render();

  // ─── Keyboard Shortcuts ──────────────────────────────────
  const ptzKeysHeld = new Set();

  document.addEventListener('keydown', (e) => {
    // Join screen: Enter to connect
    if (e.key === 'Enter' && state.view === 'join') {
      handleJoinClick();
      return;
    }

    // Control view shortcuts
    if (state.view !== 'control') return;

    // Skip when typing in inputs
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const meta = state.metadata;
    const hasAtem = !!meta.atem_ip;
    const hasCameras = state.cameras.length > 0;

    // 1-8: Set preview (Shift+1-8: set program)
    if (hasAtem && e.key >= '1' && e.key <= '8' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const num = parseInt(e.key);
      if (e.shiftKey) {
        atemSetProgram(num);
      } else {
        atemSetPreview(num);
      }
      return;
    }

    // Space: CUT
    if (e.key === ' ' && hasAtem && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      atemCut();
      return;
    }

    // Enter: AUTO
    if (e.key === 'Enter' && hasAtem && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      atemAuto();
      return;
    }

    // F: Fade to Black
    if ((e.key === 'f' || e.key === 'F') && hasAtem && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      atemFTB();
      return;
    }

    // Arrow keys: PTZ pan/tilt
    if (hasCameras && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const arrowMap = {
        'ArrowLeft': 'left',
        'ArrowRight': 'right',
        'ArrowUp': 'up',
        'ArrowDown': 'down',
      };
      const direction = arrowMap[e.key];
      if (direction) {
        e.preventDefault();
        if (!ptzKeysHeld.has(e.key)) {
          ptzKeysHeld.add(e.key);
          ptzMove(direction, 5);
        }
      }
    }
  });

  document.addEventListener('keyup', (e) => {
    if (ptzKeysHeld.has(e.key)) {
      ptzKeysHeld.delete(e.key);
      if (ptzKeysHeld.size === 0) {
        ptzStop();
      }
    }
  });
})();
