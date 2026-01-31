function VideoPlayer({ streamUrl, label, cameraId }) {
    const videoRef = React.useRef(null);
    const [isConnected, setIsConnected] = React.useState(false);
    const [error, setError] = React.useState(null);

    React.useEffect(() => {
        if (!streamUrl || !videoRef.current) return;

        // For Phase 1, we'll use a placeholder
        // In Phase 2, this will connect via WebRTC to the remote gateway
        const video = videoRef.current;

        // Placeholder: In production, this would establish WebRTC connection
        // For now, we'll show a placeholder or test pattern
        const setupPlaceholder = () => {
            video.style.backgroundColor = '#1a1a1a';
            setIsConnected(false);
        };

        setupPlaceholder();

        // TODO: Phase 2 - Implement WebRTC connection
        // Example WebRTC setup (commented out for now):
        /*
        const pc = new RTCPeerConnection({
            iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
        });

        pc.ontrack = (event) => {
            if (videoRef.current) {
                videoRef.current.srcObject = event.streams[0];
                setIsConnected(true);
            }
        };

        // Connect to remote gateway via WebRTC
        // This would typically involve signaling through a server
        */

        return () => {
            if (videoRef.current && videoRef.current.srcObject) {
                videoRef.current.srcObject.getTracks().forEach(track => track.stop());
            }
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
                            <div className="placeholder-icon">📹</div>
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
                {isConnected ? 'Live' : 'Offline'}
            </div>
        </div>
    );
}
