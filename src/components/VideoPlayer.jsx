function VideoPlayer({ streamUrl, label, cameraId }) {
    const videoRef = React.useRef(null);
    const peerConnectionRef = React.useRef(null);
    const [isConnected, setIsConnected] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [connectionStatus, setConnectionStatus] = React.useState('disconnected');

    React.useEffect(() => {
        if (!streamUrl || !videoRef.current) return;

        const video = videoRef.current;
        let pc = null;

        const setupWebRTC = async () => {
            try {
                setConnectionStatus('connecting');
                setError(null);

                // Check if streamUrl is a WebRTC URL (starts with webrtc:// or ws://)
                if (streamUrl.startsWith('webrtc://') || streamUrl.startsWith('ws://') || streamUrl.startsWith('wss://')) {
                    // WebRTC connection via signaling server
                    pc = new RTCPeerConnection({
                        iceServers: [
                            { urls: 'stun:stun.l.google.com:19302' },
                            { urls: 'stun:stun1.l.google.com:19302' }
                        ]
                    });

                    pc.ontrack = (event) => {
                        if (videoRef.current) {
                            videoRef.current.srcObject = event.streams[0];
                            setIsConnected(true);
                            setConnectionStatus('connected');
                        }
                    };

                    pc.oniceconnectionstatechange = () => {
                        const state = pc.iceConnectionState;
                        setConnectionStatus(state);
                        if (state === 'connected' || state === 'completed') {
                            setIsConnected(true);
                        } else if (state === 'failed' || state === 'disconnected') {
                            setIsConnected(false);
                            setError('Connection lost');
                        }
                    };

                    // Create offer and connect (simplified - would need signaling server in production)
                    const offer = await pc.createOffer();
                    await pc.setLocalDescription(offer);
                    
                    // In production, send offer to signaling server and receive answer
                    // For now, we'll show a placeholder
                    console.log('WebRTC offer created, signaling required');
                    setError('WebRTC signaling not implemented - requires signaling server');
                } else if (streamUrl.startsWith('rtsp://')) {
                    // RTSP streams need to be converted to WebRTC or HLS by a gateway
                    // For now, show placeholder
                    setError('RTSP streams require a gateway (WebRTC or HLS conversion)');
                } else if (streamUrl.startsWith('http://') || streamUrl.startsWith('https://')) {
                    // Direct HTTP/HTTPS video stream (HLS, DASH, etc.)
                    video.src = streamUrl;
                    video.addEventListener('loadedmetadata', () => {
                        setIsConnected(true);
                        setConnectionStatus('connected');
                    });
                    video.addEventListener('error', () => {
                        setError('Failed to load video stream');
                        setConnectionStatus('failed');
                    });
                } else {
                    // Placeholder for other protocols
                    video.style.backgroundColor = '#1a1a1a';
                    setError('Unsupported stream protocol');
                }

                peerConnectionRef.current = pc;
            } catch (err) {
                console.error('WebRTC setup error:', err);
                setError(err.message);
                setConnectionStatus('failed');
                setIsConnected(false);
            }
        };

        setupWebRTC();

        return () => {
            if (peerConnectionRef.current) {
                peerConnectionRef.current.close();
                peerConnectionRef.current = null;
            }
            if (videoRef.current && videoRef.current.srcObject) {
                videoRef.current.srcObject.getTracks().forEach(track => track.stop());
                videoRef.current.srcObject = null;
            }
            setIsConnected(false);
            setConnectionStatus('disconnected');
        };
    }, [streamUrl]);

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
                    <div className="video-placeholder">
                        <div className="placeholder-content">
                            <div className="placeholder-icon">NO VIDEO</div>
                            <div className="placeholder-text">
                                {streamUrl ? `Connecting to ${streamUrl}...` : 'No stream URL'}
                            </div>
                            {error && <div className="placeholder-error">{error}</div>}
                        </div>
                    </div>
                )}
            </div>
            <div className="video-status">
                <span className={`status-indicator ${isConnected ? 'connected' : 'disconnected'}`}>
                    {isConnected ? '●' : '○'}
                </span>
                <span className="status-text">
                    {isConnected ? 'Live' : connectionStatus === 'connecting' ? 'Connecting...' : 'Offline'}
                </span>
            </div>
        </div>
    );
}
