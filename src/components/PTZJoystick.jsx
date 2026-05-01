// Zoom buttons with window-level mouseup to guarantee stop fires
function ZoomButtons({ onMove, onStop, zoomSpeed }) {
    const zoomingRef = React.useRef(false);
    const speed = Math.max(1, Math.min(7, zoomSpeed || 4));

    const startZoom = (direction) => {
        zoomingRef.current = true;
        if (onMove) onMove({ direction, speed });

        const handleUp = () => {
            if (zoomingRef.current) {
                zoomingRef.current = false;
                // Send zoom_stop specifically (generic 'stop' only stops pan/tilt)
                if (onMove) onMove({ direction: 'zoom_stop' });
            }
            window.removeEventListener('mouseup', handleUp);
            window.removeEventListener('touchend', handleUp);
        };
        window.addEventListener('mouseup', handleUp);
        window.addEventListener('touchend', handleUp);
    };

    return (
        <div className="ptz-zoom-controls">
            <button
                className="ptz-zoom-btn"
                onMouseDown={() => startZoom('zoom_in')}
                onTouchStart={(e) => { e.preventDefault(); startZoom('zoom_in'); }}
                type="button"
            >+</button>
            <span className="ptz-zoom-label">ZOOM</span>
            <button
                className="ptz-zoom-btn"
                onMouseDown={() => startZoom('zoom_out')}
                onTouchStart={(e) => { e.preventDefault(); startZoom('zoom_out'); }}
                type="button"
            >−</button>
        </div>
    );
}

function PTZJoystick({ cameraId, onMove, onStop, speedMultiplier, zoomSpeed }) {
    const speedScale = speedMultiplier || 1.0;
    const [isActive, setIsActive] = React.useState(false);
    const [position, setPosition] = React.useState({ x: 0, y: 0 });
    const joystickRef = React.useRef(null);
    const containerRef = React.useRef(null);
    const lastCommandRef = React.useRef(null);
    const stopTimeoutRef = React.useRef(null);
    const isMovingRef = React.useRef(false);

    const getDirection = (x, y) => {
        const threshold = 0.15;
        let panDir = null;
        let tiltDir = null;
        let panSpeed = 0;
        let tiltSpeed = 0;

        if (Math.abs(x) > threshold) {
            panDir = x > 0 ? 'right' : 'left';
            panSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(x) * 24 * speedScale)));
        }

        if (Math.abs(y) > threshold) {
            tiltDir = y > 0 ? 'up' : 'down';
            tiltSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(y) * 24 * speedScale)));
        }

        return { panDir, tiltDir, panSpeed, tiltSpeed };
    };

    const sendStop = () => {
        if (isMovingRef.current) {
            isMovingRef.current = false;
            lastCommandRef.current = null;
            if (onStop) onStop();
        }
    };

    const handleStart = (clientX, clientY) => {
        setIsActive(true);
        if (stopTimeoutRef.current) {
            clearTimeout(stopTimeoutRef.current);
            stopTimeoutRef.current = null;
        }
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
        // Debounce stop — small delay so it doesn't race with in-flight moves
        if (stopTimeoutRef.current) {
            clearTimeout(stopTimeoutRef.current);
        }
        stopTimeoutRef.current = setTimeout(() => {
            sendStop();
            stopTimeoutRef.current = null;
        }, 50);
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

        if (panDir || tiltDir) {
            // Create command key to avoid duplicate sends
            const commandKey = `${panDir || ''}_${tiltDir || ''}_${panSpeed}_${tiltSpeed}`;

            // Only send if command changed — fire immediately, no throttle
            if (lastCommandRef.current !== commandKey) {
                lastCommandRef.current = commandKey;
                isMovingRef.current = true;

                if (onMove) {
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
            }
        } else {
            // In dead zone while finger still on joystick — just clear command key
            // so next movement outside dead zone will trigger a fresh command.
            // Do NOT send stop here (finger is still down).
            lastCommandRef.current = null;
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

    React.useEffect(() => {
        return () => {
            if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
        };
    }, []);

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
            <ZoomButtons onMove={onMove} onStop={onStop} zoomSpeed={zoomSpeed} />
        </div>
    );
}
