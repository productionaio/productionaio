function VideoPlayer({ streamUrl, label, cameraId, go2rtcPort, isRemote }) {
    const videoRef = React.useRef(null);
    const peerConnectionRef = React.useRef(null);
    const [isConnected, setIsConnected] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [connectionStatus, setConnectionStatus] = React.useState('disconnected');
    const retryTimerRef = React.useRef(null);
    const mountedRef = React.useRef(true);
    const retryCountRef = React.useRef(0);
    const iceAttemptRef = React.useRef(0);
    const connectWebRTCRef = React.useRef(null);
    const cleanupDirectRef = React.useRef(null); // cleanup fn for connectDirect listeners

    const port = go2rtcPort || 1984;
    const MAX_RETRY_DELAY = 30000; // Cap at 30s
    const BASE_RETRY_DELAY = 3000; // Start at 3s
    const MAX_RETRIES = 8; // Stop after 8 retries (~3min total)

    // ICE configs: STUN-only first, then STUN+TURN, then TURN-only (for remote)
    const ICE_CONFIGS = React.useMemo(() => isRemote ? [
        { iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
        ] },
        { iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'turn:bridge.productionaio.com:3478', username: 'paio', credential: 'productionaio-turn' },
        ] },
        { iceServers: [
            { urls: 'turn:bridge.productionaio.com:3478', username: 'paio', credential: 'productionaio-turn' },
        ], iceTransportPolicy: 'relay' },
    ] : [
        { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
    ], [isRemote]);

    React.useEffect(() => {
        mountedRef.current = true;
        retryCountRef.current = 0;
        iceAttemptRef.current = 0;
        if (!streamUrl || !videoRef.current) return;

        const video = videoRef.current;

        const cleanup = () => {
            if (retryTimerRef.current) {
                clearTimeout(retryTimerRef.current);
                retryTimerRef.current = null;
            }
            if (peerConnectionRef.current) {
                peerConnectionRef.current.close();
                peerConnectionRef.current = null;
            }
            if (video.srcObject) {
                video.srcObject.getTracks().forEach(track => track.stop());
                video.srcObject = null;
            }
            if (cleanupDirectRef.current) {
                cleanupDirectRef.current();
                cleanupDirectRef.current = null;
            }
        };

        const getRetryDelay = () => {
            // Exponential backoff: 3s, 6s, 12s, 24s, 30s (capped)
            const delay = Math.min(BASE_RETRY_DELAY * Math.pow(2, retryCountRef.current), MAX_RETRY_DELAY);
            retryCountRef.current++;
            return delay;
        };

        const scheduleRetry = (srcId) => {
            if (retryCountRef.current >= MAX_RETRIES) {
                setConnectionStatus('gave_up');
                setError('Stream unavailable — click to retry');
                return;
            }
            const delay = getRetryDelay();
            retryTimerRef.current = setTimeout(() => {
                if (mountedRef.current) connectWebRTC(srcId);
            }, delay);
        };

        const connectWebRTC = async (srcId) => {
            cleanup();
            if (!mountedRef.current) return;

            try {
                setConnectionStatus('connecting');
                setError(null);

                const iceConfig = ICE_CONFIGS[iceAttemptRef.current] || ICE_CONFIGS[0];
                const pc = new RTCPeerConnection(iceConfig);
                peerConnectionRef.current = pc;

                pc.addTransceiver('video', { direction: 'recvonly' });
                pc.addTransceiver('audio', { direction: 'recvonly' });

                pc.ontrack = (event) => {
                    if (mountedRef.current && videoRef.current && event.streams[0]) {
                        videoRef.current.srcObject = event.streams[0];
                        setIsConnected(true);
                        setConnectionStatus('connected');
                        retryCountRef.current = 0; // Reset backoff on success
                        iceAttemptRef.current = 0; // Reset ICE cascade on success
                    }
                };

                // ICE failure timeout for remote — try next config after 8s
                let iceTimeout = null;
                pc.oniceconnectionstatechange = () => {
                    if (!mountedRef.current) return;
                    const iceState = pc.iceConnectionState;
                    setConnectionStatus(iceState);
                    if (iceState === 'connected' || iceState === 'completed') {
                        clearTimeout(iceTimeout);
                        setIsConnected(true);
                        retryCountRef.current = 0;
                        iceAttemptRef.current = 0;
                    } else if (iceState === 'failed') {
                        clearTimeout(iceTimeout);
                        setIsConnected(false);
                        // Try next ICE config before doing full retry
                        if (isRemote && iceAttemptRef.current + 1 < ICE_CONFIGS.length) {
                            iceAttemptRef.current++;
                            connectWebRTC(srcId);
                        } else {
                            iceAttemptRef.current = 0;
                            scheduleRetry(srcId);
                        }
                    } else if (iceState === 'disconnected') {
                        setIsConnected(false);
                        iceTimeout = setTimeout(() => {
                            if (pc.iceConnectionState === 'disconnected') {
                                scheduleRetry(srcId);
                            }
                        }, 5000);
                    }
                };

                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);

                // Wait for all ICE candidates to be gathered before sending offer.
                // go2rtc /api/webrtc is a one-shot HTTP exchange with no trickle channel.
                await new Promise((resolve) => {
                    if (pc.iceGatheringState === 'complete') { resolve(); return; }
                    const timeout = setTimeout(resolve, 6000);
                    pc.onicegatheringstatechange = () => {
                        if (pc.iceGatheringState === 'complete') {
                            clearTimeout(timeout);
                            resolve();
                        }
                    };
                });

                let answerSdp;
                if (isRemote) {
                    // Remote mode: send SDP offer through relay → bridge → go2rtc
                    const { ipcRenderer } = require('electron');
                    const resp = await ipcRenderer.invoke('send-command', {
                        type: 'VIDEO_OFFER',
                        data: { src: srcId, offer: pc.localDescription.sdp, quality: 'medium' }
                    });
                    if (!resp || resp.status === 'error') {
                        const msg = resp?.message || 'VIDEO_OFFER failed';
                        // Bridge returns "WebRTC signaling failed: HTTP Error 500" for unregistered streams.
                        if (/\b(404|500|502|503|504)\b/.test(msg) || /no stream/i.test(msg)) {
                            const e = new Error('Signal lost');
                            e.signalLost = true;
                            throw e;
                        }
                        throw new Error(msg);
                    }
                    answerSdp = resp.answer;
                    if (!answerSdp) {
                        throw new Error('No SDP answer from bridge');
                    }
                } else {
                    // Local mode: direct HTTP to go2rtc
                    const signalingUrl = `http://localhost:${port}/api/webrtc?src=${encodeURIComponent(srcId)}`;
                    const resp = await fetch(signalingUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/sdp' },
                        body: pc.localDescription.sdp
                    });
                    if (!resp.ok) {
                        // 4xx/5xx from go2rtc almost always means the stream isn't registered
                        // (or the source isn't producing data yet). Surface "SIGNAL LOST"
                        // immediately instead of grinding through 8 retries.
                        if (resp.status >= 400) {
                            const e = new Error('Signal lost');
                            e.signalLost = true;
                            throw e;
                        }
                        throw new Error(`go2rtc signaling failed: ${resp.status}`);
                    }
                    answerSdp = await resp.text();
                }

                await pc.setRemoteDescription(new RTCSessionDescription({
                    type: 'answer',
                    sdp: answerSdp
                }));

            } catch (err) {
                if (!mountedRef.current) return;
                // Stream isn't registered with go2rtc — don't hammer it with retries,
                // surface the state immediately and let the user click to retry.
                if (err && err.signalLost) {
                    setError('Stream not registered — click to retry');
                    setConnectionStatus('signal_lost');
                    setIsConnected(false);
                    return;
                }
                // Only log the first failure and when backoff resets, not every retry
                if (retryCountRef.current === 0) {
                    console.warn(`WebRTC [${label || srcId}]: ${err.message} — will retry with backoff`);
                }
                setError(err.message);
                setConnectionStatus('failed');
                setIsConnected(false);
                // Try next ICE config before doing full retry
                if (isRemote && iceAttemptRef.current + 1 < ICE_CONFIGS.length) {
                    iceAttemptRef.current++;
                    connectWebRTC(srcId);
                } else {
                    iceAttemptRef.current = 0;
                    scheduleRetry(srcId);
                }
            }
        };

        const connectDirect = (url) => {
            // Direct HTTP/HTTPS video stream (HLS, DASH)
            const onLoad = () => {
                if (mountedRef.current) {
                    setIsConnected(true);
                    setConnectionStatus('connected');
                }
            };
            const onError = () => {
                if (mountedRef.current) {
                    setError('Failed to load video stream');
                    setConnectionStatus('failed');
                }
            };
            video.src = url;
            video.addEventListener('loadedmetadata', onLoad);
            video.addEventListener('error', onError);
            cleanupDirectRef.current = () => {
                video.removeEventListener('loadedmetadata', onLoad);
                video.removeEventListener('error', onError);
                video.src = '';
            };
        };

        // Store ref for manual retry
        connectWebRTCRef.current = connectWebRTC;

        // Determine stream type
        if (streamUrl.startsWith('rtsp://') || streamUrl.startsWith('rtmp://')) {
            // RTSP/RTMP: use go2rtc as WebRTC gateway.
            // The camera_id (used as go2rtc source ID) should match what was
            // registered via stream_server.add_stream(). If the streamUrl IS the
            // camera ID (no protocol), use it directly as srcId.
            const srcId = cameraId || streamUrl;
            connectWebRTC(srcId);
        } else if (streamUrl.startsWith('http://') || streamUrl.startsWith('https://')) {
            connectDirect(streamUrl);
        } else {
            // Treat as a go2rtc source ID directly (prefer cameraId if provided)
            connectWebRTC(cameraId || streamUrl);
        }

        return () => {
            mountedRef.current = false;
            cleanup();
            setIsConnected(false);
            setConnectionStatus('disconnected');
        };
    }, [streamUrl, cameraId, port, isRemote, ICE_CONFIGS]);

    return (
        <div className="video-player">
            <div className="video-label">{label || cameraId || 'Camera Feed'}</div>
            <div className="video-container">
                <video
                    ref={videoRef}
                    className="video-element"
                    autoPlay
                    playsInline
                    muted
                />
                {!isConnected && (
                    <div
                        className="video-placeholder"
                        onClick={
                            (connectionStatus === 'gave_up' || connectionStatus === 'signal_lost')
                                ? () => {
                                    retryCountRef.current = 0;
                                    setError(null);
                                    setConnectionStatus('connecting');
                                    // Re-trigger the effect by toggling a state
                                    const srcId = cameraId || streamUrl;
                                    if (streamUrl.startsWith('rtsp://') || streamUrl.startsWith('rtmp://')) {
                                        connectWebRTCRef.current?.(srcId);
                                    } else if (!streamUrl.startsWith('http://') && !streamUrl.startsWith('https://')) {
                                        connectWebRTCRef.current?.(streamUrl);
                                    }
                                }
                                : undefined
                        }
                        style={(connectionStatus === 'gave_up' || connectionStatus === 'signal_lost') ? { cursor: 'pointer' } : undefined}
                    >
                        <div className="placeholder-content">
                            <div className="placeholder-icon">
                                {connectionStatus === 'connecting'
                                    ? 'CONNECTING'
                                    : connectionStatus === 'signal_lost'
                                        ? 'SIGNAL LOST'
                                        : connectionStatus === 'gave_up'
                                            ? 'OFFLINE'
                                            : 'NO VIDEO'}
                            </div>
                            {error && <div className="placeholder-error">{error}</div>}
                        </div>
                    </div>
                )}
            </div>
            <div className="video-status">
                <span className={`status-indicator ${isConnected ? 'connected' : 'disconnected'}`}>
                    {isConnected ? '\u25CF' : '\u25CB'}
                </span>
                <span className="status-text">
                    {isConnected ? 'Live' : connectionStatus === 'connecting' ? 'Connecting...' : 'Offline'}
                </span>
            </div>
        </div>
    );
}
