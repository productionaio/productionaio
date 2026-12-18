/**
 * GamepadController — Maps standard gamepads (Xbox, ROG Ally, PS) to production controls.
 *
 * ╔════════════════════════════════════════════════════════════╗
 * ║  LB  Zoom Out                         Zoom In  RB        ║
 * ║  LT  AUTO Trans                           CUT  RT        ║
 * ║                                                           ║
 * ║   D↑ Trans Style+        Y  FTB                          ║
 * ║  D←→ Cycle Preview      X  Scene Recall                  ║
 * ║   D↓ Trans Style-        A  Cycle PTZ Cam                ║
 * ║                                                           ║
 * ║  R-Stick  PTZ Pan/Tilt (inv Y)                           ║
 * ║  R3       PTZ Home                                       ║
 * ║  Select   Prev M/E       Start    Next M/E               ║
 * ╚════════════════════════════════════════════════════════════╝
 */

// Identity of a PTZ move for the held-stick dedupe: same key ⇒ the camera is
// already doing exactly this, so resending it is pure queue pressure.
function ptzMoveKey(m) {
    return [m.direction, m.pan_direction, m.tilt_direction, m.speed, m.pan_speed, m.tilt_speed].join('|');
}

// eslint-disable-next-line no-unused-vars
function GamepadController({
    // ATEM
    onCut,
    onAuto,
    onSetPreview,
    onSetProgram,
    onSetTransitionStyle,
    onFTB,
    onSetME,
    // PTZ
    onPTZMove,
    onPTZStop,
    onPTZZoom,
    onPTZHome,
    onCyclePTZCamera,
    // Scenes
    onRecallScene,
    // State (read-only)
    atemInputCount = 8,
    currentPreview,
    currentME = 0,
    maxME = 1,
    transitionStyles = ['mix', 'dip', 'wipe'],
    currentTransitionStyle = 'mix',
    cameras = [],
    selectedCamera,
    enabled = true,
}) {
    const rafRef = React.useRef(null);
    const prevButtonsRef = React.useRef(null);
    const prevAxesRef = React.useRef(null);
    const connectedRef = React.useRef(false);
    const [gamepadName, setGamepadName] = React.useState(null);

    // Debounce refs for repeating actions (D-pad, stick-based selection)
    const dpadRepeatRef = React.useRef({});
    const stickRepeatRef = React.useRef({});

    // Analog state tracking for PTZ (to know when to send stop)
    const ptzActiveRef = React.useRef(false);
    const zoomActiveRef = React.useRef(false);
    // Last command actually sent, so a held stick/bumper sends once, not per frame
    const lastPtzKeyRef = React.useRef(null);
    const lastZoomRef = React.useRef(null);

    // Trigger state for hysteresis (prevents analog flutter on LT/RT)
    const ltActiveRef = React.useRef(false);
    const rtActiveRef = React.useRef(false);

    // Latest stop handlers, kept in refs so stopAllMotion can be called from
    // contexts that would otherwise close over stale props (the []-dep
    // gamepaddisconnected listener most importantly — its first-render
    // closure captured selectedCamera=null upstream, so calling the prop
    // directly there would silently no-op).
    const onPTZStopRef = React.useRef(onPTZStop);
    const onPTZZoomRef = React.useRef(onPTZZoom);
    React.useEffect(() => {
        onPTZStopRef.current = onPTZStop;
        onPTZZoomRef.current = onPTZZoom;
    });

    // If the camera is mid-move when the gamepad goes away (disconnect),
    // gets disabled (a modal opened), or the poll loop throws, the last
    // VISCA move command keeps the head panning until something sends stop.
    // This is the single choke point that sends those stops — a runaway
    // camera mid-service is the worst failure mode this app can produce.
    const stopAllMotion = () => {
        if (ptzActiveRef.current) {
            ptzActiveRef.current = false;
            try { onPTZStopRef.current?.(); } catch (_) {}
        }
        if (zoomActiveRef.current) {
            zoomActiveRef.current = false;
            try { onPTZZoomRef.current?.('zoom_stop'); } catch (_) {}
        }
        lastPtzKeyRef.current = null;
        lastZoomRef.current = null;
        // Clear trigger hysteresis so a re-enable doesn't inherit stale state.
        ltActiveRef.current = false;
        rtActiveRef.current = false;
    };

    // Dead zones & thresholds
    const STICK_DEADZONE = 0.18;
    const TRIGGER_ON = 0.6;   // Trigger activates above this
    const TRIGGER_OFF = 0.3;  // Trigger deactivates below this (hysteresis)
    const DPAD_REPEAT_MS = 250; // Repeat rate for D-pad cycle actions
    const STICK_SELECT_MS = 300; // Repeat rate for stick-based channel select

    // Standard Gamepad Button indices (W3C mapping)
    const BTN = {
        A: 0, B: 1, X: 2, Y: 3,
        LB: 4, RB: 5, LT: 6, RT: 7,
        SELECT: 8, START: 9,
        L3: 10, R3: 11,
        DPAD_UP: 12, DPAD_DOWN: 13, DPAD_LEFT: 14, DPAD_RIGHT: 15,
    };

    // Standard axes: 0=LX, 1=LY, 2=RX, 3=RY
    const AXIS = { LX: 0, LY: 1, RX: 2, RY: 3 };

    const isPressed = (buttons, idx) => {
        if (!buttons || idx >= buttons.length) return false;
        const b = buttons[idx];
        return typeof b === 'object' ? b.pressed : b > 0.5;
    };

    const wasPressed = (prev, idx) => {
        if (!prev || idx >= prev.length) return false;
        return prev[idx] > 0.5;
    };

    // Returns true on rising edge (just pressed this frame)
    const justPressed = (current, prev, idx) => {
        return isPressed(current, idx) && !wasPressed(prev, idx);
    };

    // Debounced repeat for D-pad (fires on press, then repeats)
    const dpadAction = (key, current, prev, idx, action) => {
        const now = Date.now();
        const pressed = isPressed(current, idx);
        const was = wasPressed(prev, idx);

        if (pressed && !was) {
            // Just pressed — fire immediately
            action();
            dpadRepeatRef.current[key] = now;
        } else if (pressed && was) {
            // Held — repeat at interval
            if (now - (dpadRepeatRef.current[key] || 0) > DPAD_REPEAT_MS) {
                action();
                dpadRepeatRef.current[key] = now;
            }
        }
    };

    const pollGamepad = React.useCallback(() => {
        if (!enabled) {
            // Disabled mid-move (a settings modal opened, which flips the
            // enabled prop): the stick may still be deflected — without an
            // explicit stop the camera keeps panning behind the modal.
            stopAllMotion();
            rafRef.current = requestAnimationFrame(pollGamepad);
            return;
        }

        const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
        let gp = null;
        for (let i = 0; i < gamepads.length; i++) {
            if (gamepads[i] && gamepads[i].connected) {
                gp = gamepads[i];
                break;
            }
        }

        if (!gp) {
            if (connectedRef.current) {
                connectedRef.current = false;
                setGamepadName(null);
            }
            // Controller vanished from the poll (battery died, USB yanked)
            // possibly without a gamepaddisconnected event — stop any motion
            // the last frame commanded.
            stopAllMotion();
            rafRef.current = requestAnimationFrame(pollGamepad);
            return;
        }

        if (!connectedRef.current) {
            connectedRef.current = true;
            setGamepadName(gp.id);
        }

        try {

        const btns = gp.buttons;
        const axes = gp.axes;
        const prev = prevButtonsRef.current;

        // ═══ SWITCHING ═══════════════════════════════════════════

        // RT → CUT (analog trigger with hysteresis to prevent flutter)
        const rtVal = typeof btns[BTN.RT] === 'object' ? btns[BTN.RT].value : (btns[BTN.RT] || 0);
        if (!rtActiveRef.current && rtVal > TRIGGER_ON) {
            rtActiveRef.current = true;
            onCut?.();
        } else if (rtActiveRef.current && rtVal < TRIGGER_OFF) {
            rtActiveRef.current = false;
        }

        // LT → AUTO (analog trigger with hysteresis to prevent flutter)
        const ltVal = typeof btns[BTN.LT] === 'object' ? btns[BTN.LT].value : (btns[BTN.LT] || 0);
        if (!ltActiveRef.current && ltVal > TRIGGER_ON) {
            ltActiveRef.current = true;
            onAuto?.();
        } else if (ltActiveRef.current && ltVal < TRIGGER_OFF) {
            ltActiveRef.current = false;
        }

        // D-pad Left/Right → Cycle preview source (with repeat)
        dpadAction('left', btns, prev, BTN.DPAD_LEFT, () => {
            const next = (currentPreview || 1) - 1;
            onSetPreview?.(next < 1 ? atemInputCount : next);
        });
        dpadAction('right', btns, prev, BTN.DPAD_RIGHT, () => {
            const next = (currentPreview || 1) + 1;
            onSetPreview?.(next > atemInputCount ? 1 : next);
        });

        // D-pad Up/Down → Cycle transition style
        if (justPressed(btns, prev, BTN.DPAD_UP)) {
            const idx = transitionStyles.indexOf(currentTransitionStyle);
            const next = (idx + 1) % transitionStyles.length;
            onSetTransitionStyle?.(transitionStyles[next]);
        }
        if (justPressed(btns, prev, BTN.DPAD_DOWN)) {
            const idx = transitionStyles.indexOf(currentTransitionStyle);
            const next = (idx - 1 + transitionStyles.length) % transitionStyles.length;
            onSetTransitionStyle?.(transitionStyles[next]);
        }

        // Y → Fade to Black
        if (justPressed(btns, prev, BTN.Y)) {
            onFTB?.();
        }

        // Select/Start → Cycle M/E
        if (justPressed(btns, prev, BTN.SELECT)) {
            onSetME?.(Math.max(0, currentME - 1));
        }
        if (justPressed(btns, prev, BTN.START)) {
            onSetME?.(Math.min(maxME, currentME + 1));
        }

        // ═══ PTZ ═════════════════════════════════════════════════

        // Right stick → Pan/Tilt (analog proportional)
        const rx = Math.abs(axes[AXIS.RX]) > STICK_DEADZONE ? axes[AXIS.RX] : 0;
        const ry = Math.abs(axes[AXIS.RY]) > STICK_DEADZONE ? axes[AXIS.RY] : 0;

        if (rx !== 0 || ry !== 0) {
            // Map stick magnitude to PTZ speed (1-24)
            const panSpeed = Math.max(1, Math.round(Math.abs(rx) * 20));
            const tiltSpeed = Math.max(1, Math.round(Math.abs(ry) * 20));

            let move;
            if (Math.abs(rx) > STICK_DEADZONE && Math.abs(ry) > STICK_DEADZONE) {
                // Diagonal
                move = {
                    direction: 'pantilt',
                    pan_direction: rx > 0 ? 'right' : 'left',
                    tilt_direction: ry > 0 ? 'up' : 'down', // Stick down (positive) = tilt up
                    pan_speed: panSpeed,
                    tilt_speed: tiltSpeed,
                };
            } else if (Math.abs(rx) > Math.abs(ry)) {
                move = { direction: rx > 0 ? 'right' : 'left', speed: panSpeed };
            } else {
                move = { direction: ry > 0 ? 'up' : 'down', speed: tiltSpeed };
            }
            // The poll loop runs every animation frame (~60 Hz). A held stick
            // used to send ~60 identical moves a second into main.js's serial
            // ZMQ queue, each one blocking up to 100 ms on the camera ack, so
            // the release-stop queued behind seconds of stale moves and the
            // head kept drifting. Only send when the command actually changes.
            const key = ptzMoveKey(move);
            if (lastPtzKeyRef.current !== key) {
                lastPtzKeyRef.current = key;
                onPTZMove?.(move);
            }
            ptzActiveRef.current = true;
        } else if (ptzActiveRef.current) {
            onPTZStop?.();
            ptzActiveRef.current = false;
            lastPtzKeyRef.current = null;
        }

        // LB/RB → Zoom (same per-frame dedupe as the stick)
        const zoomIn = isPressed(btns, BTN.RB);
        const zoomOut = isPressed(btns, BTN.LB);
        if (zoomIn || zoomOut) {
            const zoomDir = zoomIn ? 'zoom_in' : 'zoom_out';
            if (lastZoomRef.current !== zoomDir) {
                lastZoomRef.current = zoomDir;
                onPTZZoom?.(zoomDir);
            }
            zoomActiveRef.current = true;
        } else if (zoomActiveRef.current) {
            onPTZZoom?.('zoom_stop');
            zoomActiveRef.current = false;
            lastZoomRef.current = null;
        }

        // A → Cycle PTZ camera
        if (justPressed(btns, prev, BTN.A)) {
            onCyclePTZCamera?.();
        }

        // R3 → PTZ Home (preset 1)
        if (justPressed(btns, prev, BTN.R3)) {
            onPTZHome?.();
        }

        // ═══ SCENES ══════════════════════════════════════════════

        // X → Quick scene recall (last stored, or cycle 1-8)
        if (justPressed(btns, prev, BTN.X)) {
            onRecallScene?.();
        }

        // ═══ Save state for next frame ═══════════════════════════

        // Store button values (not references — gamepad objects are live)
        prevButtonsRef.current = Array.from(btns).map(b =>
            typeof b === 'object' ? (b.pressed ? 1.0 : 0.0) : b
        );
        prevAxesRef.current = Array.from(axes);

        } catch (err) {
            // Anything throwing mid-frame (a handler upstream, a hostile
            // gamepad object) must not leave the camera mid-move with no
            // follow-up stop — fail safe, keep the loop alive.
            console.error('[Gamepad] poll error — sending PTZ stop:', err);
            stopAllMotion();
        }

        rafRef.current = requestAnimationFrame(pollGamepad);
    }, [
        enabled, onCut, onAuto, onSetPreview, onSetProgram,
        onSetTransitionStyle, onFTB, onSetME,
        onPTZMove, onPTZStop, onPTZZoom, onPTZHome, onCyclePTZCamera,
        onRecallScene,
        currentPreview, currentME, maxME, atemInputCount,
        transitionStyles, currentTransitionStyle,
        cameras, selectedCamera,
    ]);

    // Start/stop poll loop
    React.useEffect(() => {
        rafRef.current = requestAnimationFrame(pollGamepad);
        return () => {
            if (rafRef.current) cancelAnimationFrame(rafRef.current);
        };
    }, [pollGamepad]);

    // Unmount-only safety net (leaving the control view mid-move). Kept
    // separate from the [pollGamepad] effect above on purpose: that cleanup
    // runs on every re-render, and injecting stops between frames would
    // stutter an active move. stopAllMotion only touches refs, so the
    // first-render closure is fine.
    React.useEffect(() => () => stopAllMotion(), []);

    // Listen for connect/disconnect events
    React.useEffect(() => {
        const onConnect = (e) => {
            setGamepadName(e.gamepad.id);
            connectedRef.current = true;
        };
        const onDisconnect = () => {
            setGamepadName(null);
            connectedRef.current = false;
            // Resetting the refs alone left the camera moving: the last move
            // command had been sent and nothing ever followed with a stop.
            // stopAllMotion clears the refs AND emits PTZ/zoom stops (via the
            // handler refs, so this []-dep listener isn't calling a stale
            // first-render closure).
            stopAllMotion();
        };
        window.addEventListener('gamepadconnected', onConnect);
        window.addEventListener('gamepaddisconnected', onDisconnect);
        return () => {
            window.removeEventListener('gamepadconnected', onConnect);
            window.removeEventListener('gamepaddisconnected', onDisconnect);
        };
    }, []);

    // Render a tiny indicator when gamepad is connected
    if (!gamepadName) return null;

    return React.createElement('div', {
        className: 'gamepad-indicator',
        title: gamepadName,
    },
        React.createElement('svg', {
            width: 14, height: 14, viewBox: '0 0 24 24',
            fill: 'none', stroke: 'currentColor', strokeWidth: 2,
            strokeLinecap: 'round', strokeLinejoin: 'round',
        },
            // Simple gamepad icon
            React.createElement('rect', { x: 2, y: 6, width: 20, height: 12, rx: 4 }),
            React.createElement('line', { x1: 8, y1: 10, x2: 8, y2: 14 }),
            React.createElement('line', { x1: 6, y1: 12, x2: 10, y2: 12 }),
            React.createElement('circle', { cx: 16, cy: 10, r: 1, fill: 'currentColor' }),
            React.createElement('circle', { cx: 18, cy: 12, r: 1, fill: 'currentColor' }),
        ),
        ' Gamepad'
    );
}
