// Console mock — a live, interactive recreation of the Production AIO app
// for use in the hero section of the marketing site.

const { useState, useEffect, useRef } = React;

function ProductionConsole() {
  const [program, setProgram] = useState(1);
  const [preview, setPreview] = useState(2);
  const [me, setMe] = useState('ME 1');
  const [transition, setTransition] = useState('Mix');
  const [rate, setRate] = useState(1.0);
  const [zoom, setZoom] = useState(50);
  const [speed, setSpeed] = useState(5.25);
  const [ptzPreset, setPtzPreset] = useState(1);
  const [animPreset, setAnimPreset] = useState(1);
  const [tBar, setTBar] = useState(0);
  const [autoFlash, setAutoFlash] = useState(false);

  // Joystick state
  const [joy, setJoy] = useState({ x: 0, y: 0 });
  const dragRef = useRef(null);

  const handleCut = () => {
    const oldProg = program;
    setProgram(preview);
    setPreview(oldProg);
  };

  const handleAuto = () => {
    setAutoFlash(true);
    let t = 0;
    const id = setInterval(() => {
      t += 0.05;
      setTBar(Math.min(1, t));
      if (t >= 1) {
        clearInterval(id);
        const oldProg = program;
        setProgram(preview);
        setPreview(oldProg);
        setTimeout(() => { setTBar(0); setAutoFlash(false); }, 200);
      }
    }, rate * 1000 / 20);
  };

  // Joystick drag
  const onJoyDown = (e) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const onMove = (ev) => {
      const px = (ev.clientX ?? ev.touches?.[0]?.clientX) - cx;
      const py = (ev.clientY ?? ev.touches?.[0]?.clientY) - cy;
      const r = rect.width / 2 - 12;
      const d = Math.hypot(px, py);
      const k = d > r ? r / d : 1;
      setJoy({ x: px * k, y: py * k });
    };
    const onUp = () => {
      setJoy({ x: 0, y: 0 });
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="console" style={{overflow: 'visible'}}>
      {/* macOS title bar */}
      <div className="console-titlebar">
        <div className="console-traffic"><span/><span/><span/></div>
        <div className="console-title">Production AIO — Universal Remote Console</div>
        <div style={{width: 60}}/>
      </div>

      {/* App top bar */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        height: 36, padding: '0 12px',
        background: '#0f1218', borderBottom: '1px solid var(--line)'
      }}>
        <div style={{display: 'flex', alignItems: 'center', gap: 12}}>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8,
            color: 'var(--fg-muted)', fontFamily: 'var(--mono)', fontSize: 12
          }}>
            <span style={{opacity: 0.5}}>‹</span>
            <span style={{color: 'var(--fg)'}}>Demo Church</span>
          </div>
          <span className="pill"><span className="pill-dot"/>Local</span>
        </div>
        <div style={{display: 'flex', gap: 6, alignItems: 'center'}}>
          <button className="btn btn-active" style={{height: 26, fontSize: 11.5, fontFamily: 'var(--mono)'}}>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M5 1 L5 9 M1 5 L9 5" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
            GNP8-PRY4
          </button>
          <button className="btn" style={{height: 26, width: 26, padding: 0, justifyContent: 'center'}}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
              <path d="M2 3h8M2 6h8M2 9h6"/>
            </svg>
          </button>
          <button className="btn" style={{height: 26, width: 26, padding: 0, justifyContent: 'center'}}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
              <circle cx="6" cy="6" r="2"/>
              <path d="M6 1v1.5M6 9.5V11M11 6h-1.5M2.5 6H1M9.5 9.5L8.5 8.5M2.5 2.5l1 1M9.5 2.5l-1 1M2.5 9.5l1-1"/>
            </svg>
          </button>
          <div style={{display: 'flex', gap: 4, marginLeft: 4}}>
            <span style={{width: 7, height: 7, borderRadius: '50%', background: '#ed6a5e'}}/>
            <span style={{width: 7, height: 7, borderRadius: '50%', background: '#f5bf4f'}}/>
            <span style={{width: 7, height: 7, borderRadius: '50%', background: '#61c554'}}/>
          </div>
          <button className="btn" style={{height: 26, fontSize: 11.5, marginLeft: 6}}>Disconnect</button>
        </div>
      </div>

      {/* Main grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: '220px 1fr',
        height: 480,
        background: '#0a0c0f'
      }}>
        {/* PTZ panel */}
        <div style={{borderRight: '1px solid var(--line)', display: 'flex', flexDirection: 'column'}}>
          {/* PTZ Header */}
          <div style={{padding: '8px 12px', borderBottom: '1px solid var(--line)'}}>
            <span className="label" style={{color: 'var(--fg)'}}>PTZ</span>
          </div>

          {/* Joystick */}
          <div style={{padding: 12}}>
            <div
              onMouseDown={onJoyDown}
              style={{
                width: 168, height: 168,
                borderRadius: '50%',
                background: 'radial-gradient(circle at 50% 50%, #14181f 0%, #0c0f14 70%, #080a0d 100%)',
                border: '1px solid var(--line)',
                position: 'relative',
                margin: '0 auto',
                cursor: 'grab',
                userSelect: 'none'
              }}
            >
              {/* crosshair */}
              <div style={{
                position: 'absolute', inset: 0,
                background: `
                  linear-gradient(to right, transparent 49.5%, var(--line) 49.5%, var(--line) 50.5%, transparent 50.5%),
                  linear-gradient(to bottom, transparent 49.5%, var(--line) 49.5%, var(--line) 50.5%, transparent 50.5%)
                `,
                borderRadius: '50%',
                opacity: 0.6
              }}/>
              {/* concentric */}
              <div style={{
                position: 'absolute', top: '50%', left: '50%',
                width: 88, height: 88, marginTop: -44, marginLeft: -44,
                borderRadius: '50%', border: '1px solid var(--line)', opacity: 0.5
              }}/>
              {/* knob */}
              <div style={{
                position: 'absolute', top: '50%', left: '50%',
                width: 28, height: 28,
                marginTop: -14, marginLeft: -14,
                borderRadius: '50%',
                background: 'radial-gradient(circle at 30% 30%, #4a8ef5, #1f5cd1 60%, #0e3a9b)',
                boxShadow: '0 2px 8px rgba(37, 99, 235, 0.4), inset 0 1px 0 rgba(255,255,255,0.2)',
                transform: `translate(${joy.x}px, ${joy.y}px)`,
                transition: joy.x === 0 && joy.y === 0 ? 'transform .25s cubic-bezier(.5,1.5,.5,1)' : 'none',
                cursor: 'grab'
              }}/>
            </div>

            {/* Zoom */}
            <div style={{display: 'flex', alignItems: 'center', gap: 6, marginTop: 12}}>
              <button
                onClick={() => setZoom(Math.min(100, zoom + 10))}
                className="num-btn" style={{width: 32, height: 28, fontSize: 14}}>+</button>
              <span className="label-dim" style={{flex: 1, textAlign: 'center'}}>ZOOM</span>
              <button
                onClick={() => setZoom(Math.max(0, zoom - 10))}
                className="num-btn" style={{width: 32, height: 28, fontSize: 14}}>−</button>
            </div>

            {/* Speed slider */}
            <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 12}}>
              <span className="label-dim" style={{fontSize: 9.5}}>Speed</span>
              <input
                type="range" min="0" max="10" step="0.25" value={speed}
                onChange={(e) => setSpeed(parseFloat(e.target.value))}
                style={{flex: 1, height: 4, accentColor: '#2563eb'}}
              />
              <span className="mono" style={{fontSize: 10.5, color: 'var(--fg-muted)', minWidth: 28}}>
                {speed.toFixed(2)}x
              </span>
            </div>

            {/* Preset buttons row 1 */}
            <div style={{display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4, marginTop: 14}}>
              {[1,2,3,4].map(n => (
                <button key={n}
                  onClick={() => setPtzPreset(n)}
                  className="num-btn"
                  style={{
                    height: 28, fontSize: 11.5,
                    ...(ptzPreset === n ? {borderColor: '#2a4276', color: '#8aaaff'} : {})
                  }}>{n}</button>
              ))}
            </div>
            <div style={{display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4, marginTop: 4}}>
              {[5,6].map(n => (
                <button key={n}
                  onClick={() => setPtzPreset(n)}
                  className="num-btn"
                  style={{
                    height: 28, fontSize: 11.5,
                    ...(ptzPreset === n ? {borderColor: '#2a4276', color: '#8aaaff'} : {})
                  }}>{n}</button>
              ))}
            </div>

            {/* Animations section */}
            <div style={{marginTop: 16, borderTop: '1px solid var(--line)', paddingTop: 10}}>
              <span className="label-dim" style={{fontSize: 9.5}}>Animations</span>
              <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4, marginTop: 8}}>
                {[1,2,3].map(n => (
                  <button key={n}
                    onClick={() => setAnimPreset(n)}
                    className="num-btn"
                    style={{
                      height: 36, fontSize: 11, padding: '4px 0',
                      flexDirection: 'column', gap: 2,
                      ...(animPreset === n ? {borderColor: '#1f5429', color: '#6dd17f', background: 'var(--preview-bg)'} : {})
                    }}>
                    <span style={{fontSize: 11.5}}>{n}</span>
                    <span style={{fontSize: 8, opacity: 0.6}}>{n === 1 ? '17/8' : ''}</span>
                  </button>
                ))}
              </div>
              <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4, marginTop: 4}}>
                {[4,5,6].map(n => (
                  <button key={n}
                    onClick={() => setAnimPreset(n)}
                    className="num-btn"
                    style={{height: 36, fontSize: 11.5}}>{n}</button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Right side */}
        <div style={{display: 'flex', flexDirection: 'column'}}>
          {/* INPUT 1 panel */}
          <div style={{flex: '0 0 auto'}}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '6px 12px', borderBottom: '1px solid var(--line)'
            }}>
              <span className="label" style={{color: 'var(--fg)'}}>INPUT 1</span>
              <button style={{
                background: 'transparent', border: 'none', color: 'var(--fg-dim)',
                fontSize: 14, cursor: 'pointer', padding: 4
              }}>×</button>
            </div>
            <div style={{padding: '8px 12px 4px', borderBottom: '1px solid var(--line)'}}>
              <span className="label-dim">INPUT 1</span>
            </div>
            {/* Video area */}
            <div style={{
              height: 168,
              background: 'linear-gradient(135deg, #0a0c0f 0%, #11151b 100%)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              flexDirection: 'column',
              borderBottom: '1px solid var(--line)',
              position: 'relative'
            }}>
              <div style={{
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8,
                color: 'var(--fg-dim)'
              }}>
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M23 7l-7 5 7 5V7z"/>
                  <rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>
                </svg>
                <span style={{
                  fontFamily: 'var(--mono)', fontSize: 11,
                  letterSpacing: '0.18em', textTransform: 'uppercase'
                }}>No signal</span>
              </div>

              <div style={{
                position: 'absolute', bottom: 8, left: 8,
                display: 'flex', alignItems: 'center', gap: 6,
                fontFamily: 'var(--mono)', fontSize: 10.5,
                color: 'var(--fg-muted)', letterSpacing: '0.05em'
              }}>
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
                  <circle cx="5" cy="5" r="3.5"/>
                  <circle cx="5" cy="5" r="1.5" fill="currentColor"/>
                </svg>
                Offline
              </div>
            </div>
          </div>

          {/* ATEM panel */}
          <div style={{flex: 1, display: 'flex', flexDirection: 'column'}}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '6px 12px', borderBottom: '1px solid var(--line)'
            }}>
              <span className="label" style={{color: 'var(--fg)'}}>ATEM &middot; ATEM1</span>
              <div style={{display: 'flex', alignItems: 'center', gap: 6}}>
                <span className="label-dim">ME</span>
                <select
                  value={me}
                  onChange={(e) => setMe(e.target.value)}
                  style={{
                    background: 'var(--bg-2)', border: '1px solid var(--line)',
                    color: 'var(--fg)', fontFamily: 'var(--mono)', fontSize: 11,
                    padding: '2px 6px', borderRadius: 3
                  }}>
                  <option>ME 1</option><option>ME 2</option>
                </select>
              </div>
            </div>

            {/* PROGRAM */}
            <div style={{padding: '10px 12px 8px'}}>
              <div className="label-dim" style={{marginBottom: 6}}>PROGRAM</div>
              <div style={{display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', gap: 4}}>
                {[1,2,3,4,5,6,7,8].map(n => (
                  <button key={n}
                    onClick={() => setProgram(n)}
                    className={`num-btn${program === n ? ' program' : ''}`}
                    style={{height: 32, fontSize: 12.5}}>{n}</button>
                ))}
              </div>
            </div>

            {/* PREVIEW */}
            <div style={{padding: '4px 12px 8px'}}>
              <div className="label-dim" style={{marginBottom: 6}}>PREVIEW</div>
              <div style={{display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', gap: 4}}>
                {[1,2,3,4,5,6,7,8].map(n => (
                  <button key={n}
                    onClick={() => setPreview(n)}
                    className={`num-btn${preview === n ? ' preview' : ''}`}
                    style={{height: 32, fontSize: 12.5}}>{n}</button>
                ))}
              </div>
            </div>

            {/* CUT / AUTO / FTB row */}
            <div style={{padding: '4px 12px', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 14px', gap: 4, alignItems: 'stretch'}}>
              <button onClick={handleCut} className="num-btn" style={{height: 30, fontSize: 11.5, letterSpacing: '0.1em'}}>CUT</button>
              <button onClick={handleAuto} className="num-btn"
                style={{
                  height: 30, fontSize: 11.5, letterSpacing: '0.1em',
                  ...(autoFlash ? {background: 'var(--program-bg)', borderColor: '#6b2520', color: '#e8867d'} : {})
                }}>AUTO</button>
              <button className="num-btn" style={{height: 30, fontSize: 11.5, letterSpacing: '0.1em'}}>FTB</button>
              <div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'space-between'}}>
                <span className="label-dim" style={{fontSize: 8, writingMode: 'vertical-rl', transform: 'rotate(180deg)'}}>T-BAR</span>
              </div>
            </div>

            {/* Mix/Dip/Wipe */}
            <div style={{padding: '4px 12px 4px', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 14px', gap: 4}}>
              {['Mix','Dip','Wipe'].map(t => (
                <button key={t}
                  onClick={() => setTransition(t)}
                  className="num-btn"
                  style={{
                    height: 24, fontSize: 11,
                    ...(transition === t ? {background: 'var(--active-bg)', borderColor: '#2a4276', color: '#8aaaff'} : {})
                  }}>{t}</button>
              ))}
              <div/>
            </div>

            {/* Rate */}
            <div style={{padding: '8px 12px 0', display: 'flex', alignItems: 'center', gap: 8}}>
              <span className="label-dim" style={{fontSize: 9.5}}>Rate:</span>
              <input
                type="number" step="0.1" min="0.1" max="10" value={rate}
                onChange={(e) => setRate(parseFloat(e.target.value) || 1)}
                style={{
                  width: 50, height: 22,
                  background: 'var(--bg-2)', border: '1px solid var(--line)',
                  color: 'var(--fg)', fontFamily: 'var(--mono)', fontSize: 11,
                  padding: '0 6px', borderRadius: 3, textAlign: 'center'
                }}
              />
              <span className="label-dim" style={{fontSize: 9.5}}>sec</span>
            </div>
          </div>
        </div>
      </div>

      {/* Footer status bar */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '6px 12px', borderTop: '1px solid var(--line)',
        background: '#0a0c0f', height: 26
      }}>
        <div style={{display: 'flex', gap: 14}}>
          <span className="label-dim" style={{color: 'var(--fg-muted)'}}>ATEM &middot; Demo</span>
          <span className="label-dim" style={{color: 'var(--fg-muted)'}}>Cam 1 &middot; Demo</span>
        </div>
        <div style={{display: 'flex', gap: 14, alignItems: 'center'}}>
          <span className="label-dim">Scenes</span>
          <span className="label-dim" style={{color: 'var(--fg-muted)'}}>Connected to Demo Church</span>
        </div>
      </div>
    </div>
  );
}

window.ProductionConsole = ProductionConsole;
