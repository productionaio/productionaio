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
                    if (panDir && tiltDir) {
                        // Send both pan and tilt simultaneously
                        if (onMove) {
                            // Send pan command
                            onMove({ direction: panDir, pan_speed: panSpeed });
                            // Send tilt command shortly after
                            setTimeout(() => {
                                if (onMove) onMove({ direction: tiltDir, tilt_speed: tiltSpeed });
                            }, 50);
                        }
                    } else if (panDir) {
                        if (onMove) onMove({ direction: panDir, pan_speed: panSpeed });
                    } else if (tiltDir) {
                        if (onMove) onMove({ direction: tiltDir, tilt_speed: tiltSpeed });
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
            <div className="ptz-controls">
                <button
                    className="ptz-btn"
                    onMouseDown={() => onMove && onMove({ direction: 'zoom_in' })}
                    onMouseUp={() => onStop && onStop()}
                >
                    Zoom +
                </button>
                <button
                    className="ptz-btn"
                    onMouseDown={() => onMove && onMove({ direction: 'zoom_out' })}
                    onMouseUp={() => onStop && onStop()}
                >
                    Zoom -
                </button>
            </div>
        </div>
    );
}

// PTZ Presets Component
function PTZPresets({ cameraId, onRecall, onStore }) {
    const [presets, setPresets] = React.useState([
        { id: 1, name: 'Preset 1', stored: false },
        { id: 2, name: 'Preset 2', stored: false },
        { id: 3, name: 'Preset 3', stored: false },
        { id: 4, name: 'Preset 4', stored: false },
        { id: 5, name: 'Preset 5', stored: false },
        { id: 6, name: 'Preset 6', stored: false }
    ]);

    const handleRecall = (presetId) => {
        if (onRecall) {
            onRecall(cameraId, presetId);
        }
    };

    const handleStore = (presetId) => {
        if (onStore) {
            onStore(cameraId, presetId);
            // Update local state
            setPresets(prev => prev.map(p => 
                p.id === presetId ? { ...p, stored: true } : p
            ));
        }
    };

    return (
        <div className="ptz-presets">
            <div className="presets-label">Presets</div>
            <div className="presets-grid">
                {presets.map((preset) => (
                    <div key={preset.id} className="preset-item">
                        <button
                            className={`preset-recall-btn ${preset.stored ? 'stored' : 'empty'}`}
                            onClick={() => handleRecall(preset.id)}
                            disabled={!preset.stored}
                            title={preset.stored ? `Recall ${preset.name}` : 'No preset stored'}
                        >
                            {preset.id}
                        </button>
                        <button
                            className="preset-store-btn"
                            onClick={() => handleStore(preset.id)}
                            title={`Store current position as ${preset.name}`}
                        >
                            Store
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
}
