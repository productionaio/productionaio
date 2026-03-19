function VideoPlayer({ streamUrl, label, cameraId, go2rtcPort }) {
    const videoRef = React.useRef(null);
    const peerConnectionRef = React.useRef(null);
    const [isConnected, setIsConnected] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [connectionStatus, setConnectionStatus] = React.useState('disconnected');
    const retryTimerRef = React.useRef(null);
    const mountedRef = React.useRef(true);
    const retryCountRef = React.useRef(0);
    const connectWebRTCRef = React.useRef(null);

    const port = go2rtcPort || 1984;
    const MAX_RETRY_DELAY = 30000; // Cap at 30s
    const BASE_RETRY_DELAY = 3000; // Start at 3s
    const MAX_RETRIES = 8; // Stop after 8 retries (~3min total)

    React.useEffect(() => {
        mountedRef.current = true;
        retryCountRef.current = 0;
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

                const pc = new RTCPeerConnection({
                    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
                });
                peerConnectionRef.current = pc;

                pc.addTransceiver('video', { direction: 'recvonly' });
                pc.addTransceiver('audio', { direction: 'recvonly' });

                pc.ontrack = (event) => {
                    if (mountedRef.current && videoRef.current && event.streams[0]) {
                        videoRef.current.srcObject = event.streams[0];
                        setIsConnected(true);
                        setConnectionStatus('connected');
                        retryCountRef.current = 0; // Reset backoff on success
                    }
                };

                pc.oniceconnectionstatechange = () => {
                    if (!mountedRef.current) return;
                    const state = pc.iceConnectionState;
                    setConnectionStatus(state);
                    if (state === 'connected' || state === 'completed') {
                        setIsConnected(true);
                        retryCountRef.current = 0; // Reset backoff on success
                    } else if (state === 'failed' || state === 'disconnected') {
                        setIsConnected(false);
                        scheduleRetry(srcId);
                    }
                };

                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);

                // go2rtc WebRTC signaling: POST SDP offer, get SDP answer
                const signalingUrl = `http://localhost:${port}/api/webrtc?src=${encodeURIComponent(srcId)}`;
                const resp = await fetch(signalingUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/sdp' },
                    body: pc.localDescription.sdp
                });

                if (!resp.ok) {
                    throw new Error(`go2rtc signaling failed: ${resp.status}`);
                }

                const answerSdp = await resp.text();
                await pc.setRemoteDescription(new RTCSessionDescription({
                    type: 'answer',
                    sdp: answerSdp
                }));

            } catch (err) {
                if (!mountedRef.current) return;
                // Only log the first failure and when backoff resets, not every retry
                if (retryCountRef.current === 0) {
                    console.warn(`WebRTC [${label || srcId}]: ${err.message} — will retry with backoff`);
                }
                setError(err.message);
                setConnectionStatus('failed');
                setIsConnected(false);
                scheduleRetry(srcId);
            }
        };

        const connectDirect = (url) => {
            // Direct HTTP/HTTPS video stream (HLS, DASH)
            video.src = url;
            video.addEventListener('loadedmetadata', () => {
                if (mountedRef.current) {
                    setIsConnected(true);
                    setConnectionStatus('connected');
                }
            });
            video.addEventListener('error', () => {
                if (mountedRef.current) {
                    setError('Failed to load video stream');
                    setConnectionStatus('failed');
                }
            });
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
    }, [streamUrl, cameraId, port]);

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
                    <div className="video-placeholder" onClick={connectionStatus === 'gave_up' ? () => {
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
                    } : undefined} style={connectionStatus === 'gave_up' ? { cursor: 'pointer' } : undefined}>
                        <div className="placeholder-content">
                            <div className="placeholder-icon">
                                {connectionStatus === 'connecting' ? 'CONNECTING' : connectionStatus === 'gave_up' ? 'OFFLINE' : 'NO VIDEO'}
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
