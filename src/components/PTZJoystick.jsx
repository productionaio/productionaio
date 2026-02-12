function PTZJoystick({ cameraId, onMove, onStop }) {
    const [isActive, setIsActive] = React.useState(false);
    const [position, setPosition] = React.useState({ x: 0, y: 0 });
    const joystickRef = React.useRef(null);
    const containerRef = React.useRef(null);
    const moveTimeoutRef = React.useRef(null);
    const lastCommandRef = React.useRef(null);

    const getDirection = (x, y) => {
        const threshold = 0.15;
        let panDir = null;
        let tiltDir = null;
        let panSpeed = 0;
        let tiltSpeed = 0;

        if (Math.abs(x) > threshold) {
            panDir = x > 0 ? 'right' : 'left';
            panSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(x) * 24)));
        }

        if (Math.abs(y) > threshold) {
            tiltDir = y > 0 ? 'down' : 'up';
            tiltSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(y) * 24)));
        }

        return { panDir, tiltDir, panSpeed, tiltSpeed };
    };

    const handleStart = (clientX, clientY) => {
        setIsActive(true);
        updatePosition(clientX, clientY);
    };

    const handleMove = (clientX, clientY) => {
        if (!isActive) return;
        updatePosition(clientX, clientY);
    };

    const handleEnd = () => {
        setIsActive(false);
        setPosition({ x: 0, y: 0 });
        lastCommandRef.current = null;
        if (moveTimeoutRef.current) {
            clearTimeout(moveTimeoutRef.current);
        }
        if (onStop) onStop();
    };

    const updatePosition = (clientX, clientY) => {
        if (!containerRef.current) return;

        const rect = containerRef.current.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;

        let x = (clientX - centerX) / (rect.width / 2);
        let y = (clientY - centerY) / (rect.height / 2);

        // Clamp to circle
        const distance = Math.sqrt(x * x + y * y);
        if (distance > 1) {
            x = x / distance;
            y = y / distance;
        }

        setPosition({ x, y });

        const { panDir, tiltDir, panSpeed, tiltSpeed } = getDirection(x, y);
        
        // Clear any pending timeout
        if (moveTimeoutRef.current) {
            clearTimeout(moveTimeoutRef.current);
        }
        
        if (panDir || tiltDir) {
            // Create command key to avoid duplicate sends
            const commandKey = `${panDir || ''}_${tiltDir || ''}_${panSpeed}_${tiltSpeed}`;
            
            // Only send if command changed
            if (lastCommandRef.current !== commandKey) {
                lastCommandRef.current = commandKey;
                
                // Throttle commands to avoid overwhelming the backend
                moveTimeoutRef.current = setTimeout(() => {
                    if (onMove) {
                        // Send a single command with both pan and tilt speeds
                        const moveData = {};
                        if (panDir) {
                            moveData.direction = panDir;
                            moveData.pan_speed = panSpeed;
                        }
                        if (tiltDir) {
                            moveData.direction = tiltDir;
                            moveData.tilt_speed = tiltSpeed;
                        }
                        // For diagonal: send as combined pantilt
                        if (panDir && tiltDir) {
                            moveData.direction = 'pantilt';
                            moveData.pan_direction = panDir;
                            moveData.tilt_direction = tiltDir;
                        }
                        onMove(moveData);
                    }
                }, 100); // Throttle to 100ms
            }
        } else {
            lastCommandRef.current = null;
            if (onStop) onStop();
        }
    };

    React.useEffect(() => {
        const handleMouseMove = (e) => handleMove(e.clientX, e.clientY);
        const handleMouseUp = () => handleEnd();
        const handleTouchMove = (e) => {
            e.preventDefault();
            if (e.touches.length > 0) {
                handleMove(e.touches[0].clientX, e.touches[0].clientY);
            }
        };
        const handleTouchEnd = () => handleEnd();

        if (isActive) {
            window.addEventListener('mousemove', handleMouseMove);
            window.addEventListener('mouseup', handleMouseUp);
            window.addEventListener('touchmove', handleTouchMove, { passive: false });
            window.addEventListener('touchend', handleTouchEnd);
        }

        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
            window.removeEventListener('touchmove', handleTouchMove);
            window.removeEventListener('touchend', handleTouchEnd);
        };
    }, [isActive]);

    const joystickX = position.x * 40;
    const joystickY = position.y * 40;

    return (
        <div className="ptz-joystick-container">
            <div className="ptz-label">PTZ Control {cameraId ? `- ${cameraId}` : ''}</div>
            <div
                ref={containerRef}
                className="ptz-joystick"
                onMouseDown={(e) => handleStart(e.clientX, e.clientY)}
                onTouchStart={(e) => {
                    e.preventDefault();
                    if (e.touches.length > 0) {
                        handleStart(e.touches[0].clientX, e.touches[0].clientY);
                    }
                }}
            >
                <div className="joystick-background">
                    <div className="joystick-center-line vertical"></div>
                    <div className="joystick-center-line horizontal"></div>
                </div>
                <div
                    ref={joystickRef}
                    className="joystick-handle"
                    style={{
                        transform: `translate(calc(-50% + ${joystickX}px), calc(-50% + ${joystickY}px))`,
                        opacity: isActive ? 1 : 0.5
                    }}
                />
            </div>
            <div className="ptz-zoom-controls">
                <button
                    className="ptz-zoom-btn"
                    onMouseDown={() => onMove && onMove({ direction: 'zoom_in' })}
                    onMouseUp={() => onStop && onStop()}
                    onMouseLeave={() => onStop && onStop()}
                    type="button"
                >
                    +
                </button>
                <span className="ptz-zoom-label">ZOOM</span>
                <button
                    className="ptz-zoom-btn"
                    onMouseDown={() => onMove && onMove({ direction: 'zoom_out' })}
                    onMouseUp={() => onStop && onStop()}
                    onMouseLeave={() => onStop && onStop()}
                    type="button"
                >
                    −
                </button>
            </div>
        </div>
    );
}
