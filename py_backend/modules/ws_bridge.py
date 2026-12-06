"""WebSocket bridge — enables remote control of the Production AIO backend.

Supports two modes:

1. **Direct mode** (--bridge): Accepts WebSocket connections from remote
   Electron clients on a local port. Accepts only tailnet peers (Tailscale/Headscale)
   and this machine, and requires a token.

2. **Relay mode** (--relay-url): Connects outbound to the ProductionAIO relay
   server at bridge.productionaio.com. No port-forwarding needed — the bridge
   registers itself and the relay routes operator commands to it.

Architecture:
    Direct:  Remote Electron ──WS──> ws_bridge (port 8765) ──> dispatch_command()
    Relay:   Bridge ──WS outbound──> Relay ◄──WS outbound── Remote Electron

    Real-time PUB events are forwarded to all connected WS clients (direct)
    and/or to the relay server (relay mode).

Usage:
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event
    from modules.ws_bridge import start_relay_client, stop_relay_client

    # Direct mode
    start_bridge(dispatch_fn=dispatch_command, port=8765, auth_token="...")

    # Relay mode
    start_relay_client(dispatch_fn=dispatch_command,
                       relay_url="wss://bridge.productionaio.com/bridge",
                       relay_token="...", bridge_name="Grace Church")
    refresh_relay_token("<new jwt>")   # in-band credential swap, no reconnect
"""

from __future__ import annotations

import asyncio
import hmac
import ipaddress
import json
import platform
import ssl
import threading
import time
from typing import Callable, Dict, Optional, Set, Any


def _get_ssl_context():
    """Create an SSL context with proper CA certificates.

    In PyInstaller builds, the default SSL context can't find CA certs.
    We explicitly use certifi's bundle to ensure wss:// connections work.
    """
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        # certifi not available — fall back to default (works on most systems)
        return ssl.create_default_context()

# ─── Direct Bridge State ─────────────────────────────────────────────
_bridge_thread: Optional[threading.Thread] = None
_loop: Optional[asyncio.AbstractEventLoop] = None
_clients: Set = set()
_dispatch_fn: Optional[Callable] = None
_auth_token: Optional[str] = None
_running = False
_port = 8765

# What a direct client learns on connect: the same project state and device
# metadata the relay hands operators in its `joined` message. Recorded by
# update_relay_project_state()/update_relay_metadata() whether or not the
# relay is running, so a tailnet-only booth reports it too.
_project_state: Dict[str, Any] = {'hasProject': False, 'projectName': '', 'metadata': {}}

# ─── Relay Client State ──────────────────────────────────────────────
_relay_thread: Optional[threading.Thread] = None
_relay_loop: Optional[asyncio.AbstractEventLoop] = None
_relay_ws = None  # websockets connection object
_relay_running = False
_relay_url: Optional[str] = None
_relay_token: Optional[str] = None
_relay_bridge_name: Optional[str] = None
_relay_bridge_id: Optional[str] = None
_relay_join_code: Optional[str] = None
_relay_persistent_id: Optional[str] = None
_relay_dispatch_fn: Optional[Callable] = None
_relay_notify_fn: Optional[Callable] = None
_relay_generation: int = 0  # Incremented on each start; stale threads check and exit
_relay_operators: list = []  # Current connected operator list (synced from relay heartbeats)


# =====================================================================
#  DIRECT BRIDGE MODE (accepts incoming WS connections)
# =====================================================================

def start_bridge(dispatch_fn: Callable, port: int = 8765, auth_token: Optional[str] = None) -> bool:
    """Start the WebSocket bridge server in a background thread.

    A token is required. The bridge dispatches every backend command, including
    destructive ones, and listens on all interfaces, so an unauthenticated
    bridge would hand the booth to anyone on the same LAN or tailnet.
    """
    global _bridge_thread, _dispatch_fn, _auth_token, _running, _port

    if not auth_token:
        print("  🚫 Bridge not started: a token is required (PAIO_BRIDGE_TOKEN or --bridge-token)", flush=True)
        return False

    _dispatch_fn = dispatch_fn
    _auth_token = auth_token
    _port = port
    _running = True

    _bridge_thread = threading.Thread(target=_run_bridge, daemon=True, name='ws-bridge')
    _bridge_thread.start()
    return True


def stop_bridge():
    """Stop the WebSocket bridge."""
    global _running, _loop
    _running = False
    if _loop and _loop.is_running():
        _loop.call_soon_threadsafe(_loop.stop)


def broadcast_event(event_type: str, data: Dict[str, Any]):
    """Broadcast a real-time event to all connected WebSocket clients
    AND to the relay server if connected."""

    message = json.dumps({
        'type': 'event',
        'event': event_type,
        'data': data,
        'timestamp': time.time()
    })

    # Direct clients
    if _clients and _loop:
        try:
            asyncio.run_coroutine_threadsafe(_broadcast(message), _loop)
        except Exception:
            pass

    # Relay server
    if _relay_ws and _relay_loop and _relay_running:
        try:
            asyncio.run_coroutine_threadsafe(_relay_send(message), _relay_loop)
        except Exception:
            pass


async def _broadcast(message: str):
    """Send a message to all directly connected clients."""
    if not _clients:
        return
    disconnected = set()
    for ws in _clients.copy():
        try:
            await ws.send(message)
        except Exception:
            disconnected.add(ws)
    _clients -= disconnected


def get_status() -> Dict[str, Any]:
    """Return bridge + relay status info."""
    return {
        'running': _running,
        'port': _port,
        'clients': len(_clients),
        'authenticated': _auth_token is not None,
        'relay': {
            'connected': _relay_ws is not None and _relay_running,
            'url': _relay_url,
            'bridge_id': _relay_bridge_id,
            'bridge_name': _relay_bridge_name,
            'join_code': _relay_join_code,
        },
    }


def get_operator_list() -> list:
    """Return a snapshot of currently connected operators."""
    return list(_relay_operators)


def refresh_relay_token(new_token: str) -> bool:
    """Swap the bridge's relay credential without dropping the connection.

    Phase 1 of the relay redesign moves the relay off one shared secret and onto
    15-minute, tenant-scoped JWTs. A 15-minute credential on a socket that has
    to survive a two-hour service cannot be renewed by reconnecting: the socket
    carries this bridge's registration and its join code, and a church watching
    the join code change mid-service would reasonably think something broke.

    So the desktop main process pushes a fresh token down here at T-2min and we
    send it in-band as ``{'type': 'refresh', 'token': ...}``. The relay
    re-verifies and swaps the socket's identity underneath; nothing reconnects.

    ``_relay_token`` is updated regardless of whether the frame reaches the
    relay, so the *next* reconnect uses the new credential rather than a token
    that is about to expire.

    Returns True if the frame was queued, False if there is no live socket
    (which is not an error — the reconnect will register with the new token).
    """
    global _relay_token
    if not new_token:
        return False
    _relay_token = new_token
    if not _relay_ws or not _relay_loop:
        return False
    try:
        asyncio.run_coroutine_threadsafe(
            _relay_send(json.dumps({'type': 'refresh', 'token': new_token})),
            _relay_loop,
        )
        return True
    except Exception as e:
        print(f"  \u26a0\ufe0f  Relay: could not push refreshed token: {e}", flush=True)
        return False


def update_relay_metadata(metadata: Dict[str, Any]):
    """Push updated metadata to the relay server.

    This is sent as an `update_metadata` message over the existing relay
    WebSocket. The relay stores it and includes it when operators join.
    Used to send device info (mixer_type, cameras, etc.) after a project
    connects so remote operators know what's available. Direct clients get
    the same merged metadata in their welcome message.
    """
    if isinstance(metadata, dict):
        _project_state['metadata'] = {**_project_state['metadata'], **metadata}
    if not _relay_ws or not _relay_loop or not _relay_running:
        print("  ⚠️  Relay: cannot update metadata — not connected", flush=True)
        return False

    message = json.dumps({
        'type': 'update_metadata',
        'metadata': metadata,
    })
    try:
        asyncio.run_coroutine_threadsafe(_relay_send(message), _relay_loop)
        print(f"  📤 Relay: metadata updated ({len(metadata)} keys)", flush=True)
        return True
    except Exception as e:
        print(f"  ⚠️  Relay: metadata update failed: {e}", flush=True)
        return False


def update_relay_project_state(has_project: bool, project_name: str = ''):
    """Tell the relay server whether this bridge has a connected project.

    This info is included in the 'joined' response when operators connect,
    so they know if setup is needed or if they can go straight to the control surface.
    Direct clients get it in their welcome message.
    """
    _project_state['hasProject'] = bool(has_project)
    _project_state['projectName'] = project_name or ''
    if not has_project:
        _project_state['metadata'] = {}  # devices belonged to the closed project
    if not _relay_ws or not _relay_loop or not _relay_running:
        return False
    message = json.dumps({
        'type': 'update_project_state',
        'hasProject': has_project,
        'projectName': project_name,
    })
    try:
        asyncio.run_coroutine_threadsafe(_relay_send(message), _relay_loop)
        return True
    except Exception:
        return False


#: Who may open a direct bridge connection. The bridge binds 0.0.0.0 so it
#: follows the tailnet interface wherever it lands, but only tailnet peers and
#: this machine get as far as the token check: the church LAN does not.
#: These are the Tailscale defaults, which Headscale also uses out of the box.
_ALLOWED_PEER_NETS = (
    ipaddress.ip_network('100.64.0.0/10'),        # Tailscale/Headscale IPv4 (CGNAT)
    ipaddress.ip_network('fd7a:115c:a1e0::/48'),  # Tailscale/Headscale IPv6 ULA
)


def _peer_allowed(remote_address: Any) -> bool:
    """True for loopback and tailnet peers; False for everything else.

    Takes the ``websocket.remote_address`` tuple (or a bare host string).
    Anything unparseable is refused.
    """
    host = remote_address[0] if isinstance(remote_address, (tuple, list)) and remote_address else remote_address
    if not isinstance(host, str):
        return False
    try:
        ip = ipaddress.ip_address(host.split('%', 1)[0])
    except ValueError:
        return False
    if getattr(ip, 'ipv4_mapped', None):
        ip = ip.ipv4_mapped
    if ip.is_loopback:
        return True
    return any(ip in net for net in _ALLOWED_PEER_NETS)


def _welcome(client_count: int) -> Dict[str, Any]:
    """Welcome sent to an authenticated direct client.

    Mirrors the relay's `joined` fields so the operator UI handles both the
    same way: which booth this is, whether a project is open, and its devices.
    """
    return {
        'type': 'connected',
        'message': 'Connected to Production AIO bridge',
        'clients': client_count,
        'timestamp': time.time(),
        'bridgeName': platform.node() or 'Production AIO',
        'hasProject': _project_state['hasProject'],
        'projectName': _project_state['projectName'],
        'metadata': dict(_project_state['metadata']),
    }


def _token_matches(auth_data: Any) -> bool:
    """Constant-time check of a client's auth frame against the bridge token."""
    if not _auth_token or not isinstance(auth_data, dict):
        return False
    offered = auth_data.get('token')
    if not isinstance(offered, str):
        return False
    return hmac.compare_digest(offered.encode('utf-8'), _auth_token.encode('utf-8'))


def _run_bridge():
    """Background thread: run the asyncio WebSocket server."""
    global _loop

    try:
        import websockets
    except ImportError:
        print("  ⚠️  websockets package not installed — bridge mode disabled", flush=True)
        print("     Install with: pip install websockets", flush=True)
        return

    _loop = asyncio.new_event_loop()
    asyncio.set_event_loop(_loop)

    async def _handler(websocket, path=None):
        """Handle a single WebSocket client connection."""
        client_addr = websocket.remote_address
        print(f"  🌐 Bridge: client connected from {client_addr}", flush=True)

        # Tailnet peers and this machine only; LAN clients never see the
        # auth handshake, let alone a token guess.
        if not _peer_allowed(client_addr):
            await websocket.close()
            print(f"  🚫 Bridge: {client_addr} is not a tailnet peer, refusing", flush=True)
            return

        # Authentication handshake. Fail closed: never serve a client
        # unauthenticated, even if the bridge somehow runs without a token.
        if not _auth_token:
            await websocket.close()
            print(f"  🚫 Bridge: no token configured, refusing {client_addr}", flush=True)
            return
        if _auth_token:
            try:
                auth_msg = await asyncio.wait_for(websocket.recv(), timeout=10)
                auth_data = json.loads(auth_msg)
                if not _token_matches(auth_data):
                    await websocket.send(json.dumps({
                        'type': 'error',
                        'message': 'Authentication failed'
                    }))
                    await websocket.close()
                    print(f"  🚫 Bridge: auth failed from {client_addr}", flush=True)
                    return
                await websocket.send(json.dumps({
                    'type': 'auth_ok',
                    'message': 'Authenticated'
                }))
            except Exception as e:
                print(f"  🚫 Bridge: auth error from {client_addr}: {e}", flush=True)
                await websocket.close()
                return

        _clients.add(websocket)

        # Send welcome with bridge info
        await websocket.send(json.dumps(_welcome(len(_clients))))

        try:
            async for message in websocket:
                try:
                    msg = json.loads(message)
                    cmd_type = msg.get('type')
                    data = msg.get('data', {})
                    request_id = msg.get('id')

                    if _dispatch_fn and cmd_type:
                        response = _dispatch_fn(cmd_type, data)
                    else:
                        response = {'status': 'error', 'message': 'No command type specified'}

                    if request_id:
                        response['id'] = request_id

                    response['type'] = 'response'
                    await websocket.send(json.dumps(response))

                except json.JSONDecodeError:
                    await websocket.send(json.dumps({
                        'type': 'error',
                        'message': 'Invalid JSON'
                    }))
                except Exception as e:
                    await websocket.send(json.dumps({
                        'type': 'error',
                        'message': str(e)
                    }))

        except Exception:
            pass
        finally:
            _clients.discard(websocket)
            print(f"  🌐 Bridge: client disconnected from {client_addr} "
                  f"({len(_clients)} remaining)", flush=True)

    async def _serve():
        print(f"  🌐 WebSocket bridge listening on ws://0.0.0.0:{_port}", flush=True)
        async with websockets.serve(_handler, '0.0.0.0', _port):
            while _running:
                await asyncio.sleep(1)

    try:
        _loop.run_until_complete(_serve())
    except Exception as e:
        if _running:
            print(f"  ⚠️  Bridge error: {e}", flush=True)
    finally:
        _loop.close()
        _loop = None


# =====================================================================
#  RELAY CLIENT MODE (connects outbound to productionaio.com relay)
# =====================================================================

def start_relay_client(dispatch_fn: Callable, relay_url: str,
                       relay_token: str, bridge_name: str = 'Unnamed Bridge',
                       metadata: Dict[str, Any] = None,
                       persistent_id: str = None,
                       notify_fn: Callable = None) -> bool:
    """Connect to the ProductionAIO relay server in a background thread.

    The bridge registers with the relay and receives operator commands through it.
    No port-forwarding or public IP needed. If already connected, stops the
    existing connection before starting a new one.

    Args:
        dispatch_fn: The command dispatcher
        relay_url: WebSocket URL of the relay server (e.g. wss://bridge.productionaio.com/bridge)
        relay_token: Authentication token (matches RELAY_SECRET on the relay)
        bridge_name: Human-readable name for this bridge
        metadata: Optional dict of extra info (version, connected devices, etc.)
        persistent_id: Stable UUID for this bridge (survives reconnections, enables operator reconnect)
        notify_fn: Optional callback for forwarding events to the frontend (e.g. publish_event)
    """
    global _relay_thread, _relay_dispatch_fn, _relay_url, _relay_token
    global _relay_bridge_name, _relay_running, _relay_persistent_id, _relay_notify_fn
    global _relay_generation

    # Stop any existing relay connection first to prevent duplicate bridges
    if _relay_running or _relay_ws is not None:
        print("  🔄 Relay: stopping existing connection before reconnecting...", flush=True)
        stop_relay_client()
        # Give the old thread a moment to clean up
        if _relay_thread and _relay_thread.is_alive():
            _relay_thread.join(timeout=5)

    _relay_dispatch_fn = dispatch_fn
    _relay_url = relay_url
    _relay_token = relay_token
    _relay_bridge_name = bridge_name
    _relay_persistent_id = persistent_id
    _relay_notify_fn = notify_fn
    _relay_running = True
    _relay_generation += 1
    gen = _relay_generation

    _relay_thread = threading.Thread(
        target=_run_relay_client,
        args=(metadata or {}, gen),
        daemon=True,
        name='ws-relay-client'
    )
    _relay_thread.start()
    return True


def stop_relay_client():
    """Disconnect from the relay server.

    Captures references to the WebSocket and event loop locally before
    clearing globals, to avoid race conditions with the relay thread.
    """
    global _relay_running, _relay_ws, _relay_loop, _relay_join_code, _relay_bridge_id
    _relay_running = False

    # Capture refs locally — the relay thread may clear them concurrently
    ws = _relay_ws
    loop = _relay_loop

    # Close the WebSocket if it's open
    if ws and loop:
        try:
            if loop.is_running():
                asyncio.run_coroutine_threadsafe(ws.close(), loop)
        except Exception:
            pass

    # Stop the event loop so the relay thread can exit
    if loop:
        try:
            if loop.is_running():
                loop.call_soon_threadsafe(loop.stop)
        except Exception:
            pass

    _relay_ws = None
    _relay_join_code = None
    _relay_bridge_id = None


async def _relay_send(message: str):
    """Send a message to the relay server."""
    if _relay_ws:
        try:
            await _relay_ws.send(message)
        except Exception:
            pass


def _run_relay_client(metadata: Dict[str, Any], generation: int = 0):
    """Background thread: connect to relay and handle commands from operators."""
    global _relay_loop, _relay_ws, _relay_bridge_id

    try:
        import websockets
    except ImportError:
        print("  ⚠️  websockets package not installed — relay mode disabled", flush=True)
        return

    _relay_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(_relay_loop)

    async def _relay_connection():
        global _relay_ws, _relay_bridge_id, _relay_join_code

        reconnect_delay = 2  # Start at 2s, exponential backoff up to 60s

        ssl_ctx = _get_ssl_context() if _relay_url.startswith('wss') else None

        while _relay_running and generation == _relay_generation:
            try:
                print(f"  🔗 Relay: connecting to {_relay_url}...", flush=True)
                async with websockets.connect(_relay_url, ssl=ssl_ctx) as ws:
                    _relay_ws = ws
                    reconnect_delay = 2  # Reset on successful connect

                    # Register with relay
                    reg_payload = {
                        'type': 'register',
                        'token': _relay_token,
                        'name': _relay_bridge_name,
                        'metadata': metadata,
                    }
                    if _relay_persistent_id:
                        reg_payload['persistent_id'] = _relay_persistent_id
                    await ws.send(json.dumps(reg_payload))

                    # Wait for registration response
                    reg_raw = await asyncio.wait_for(ws.recv(), timeout=10)
                    reg_msg = json.loads(reg_raw)

                    if reg_msg.get('type') == 'error':
                        print(f"  🚫 Relay: registration failed: {reg_msg.get('message')}",
                              flush=True)
                        return  # Don't retry on auth failure

                    if reg_msg.get('type') == 'registered':
                        # Stale thread — a newer generation has taken over
                        if generation != _relay_generation:
                            print("  ⚠️  Relay: stale thread detected after registration, exiting", flush=True)
                            await ws.close()
                            return

                        _relay_bridge_id = reg_msg.get('bridgeId')
                        _relay_join_code = reg_msg.get('joinCode')
                        id_short = _relay_bridge_id[:8] if _relay_bridge_id else '???'
                        print(f"  ✅ Relay: registered as \"{_relay_bridge_name}\" "
                              f"(ID: {id_short}...)", flush=True)
                        if _relay_join_code:
                            print(f"  🔑 Join code: {_relay_join_code}", flush=True)

                        # Notify frontend that relay bridge is connected
                        if _relay_notify_fn:
                            try:
                                _relay_notify_fn('RELAY_BRIDGE_STATUS', {
                                    'connected': True, 'reconnecting': False,
                                    'join_code': _relay_join_code,
                                })
                            except Exception:
                                pass

                    # Main message loop
                    heartbeat_task = asyncio.ensure_future(_relay_heartbeat(ws))

                    try:
                        async for raw in ws:
                            try:
                                msg = json.loads(raw)
                                await _handle_relay_message(ws, msg)
                            except json.JSONDecodeError:
                                pass
                            except Exception as e:
                                print(f"  ⚠️  Relay message error: {e}", flush=True)
                    finally:
                        heartbeat_task.cancel()

            except Exception as e:
                _relay_ws = None
                _relay_bridge_id = None
                _relay_join_code = None
                if _relay_running:
                    print(f"  ⚠️  Relay: connection failed ({type(e).__name__}: {e}), "
                          f"reconnecting in {reconnect_delay}s...", flush=True)
                    # Notify frontend that relay bridge is reconnecting
                    if _relay_notify_fn:
                        try:
                            _relay_notify_fn('RELAY_BRIDGE_STATUS', {
                                'connected': False, 'reconnecting': True,
                                'join_code': None,
                            })
                        except Exception:
                            pass
                    await asyncio.sleep(reconnect_delay)
                    reconnect_delay = min(reconnect_delay * 2, 60)

        _relay_ws = None
        _relay_bridge_id = None
        _relay_join_code = None

    try:
        _relay_loop.run_until_complete(_relay_connection())
    except Exception as e:
        if _relay_running:
            print(f"  ⚠️  Relay client error: {e}", flush=True)
    finally:
        _relay_loop.close()
        _relay_loop = None


async def _relay_heartbeat(ws):
    """Send periodic heartbeats to keep the relay connection alive."""
    while _relay_running:
        try:
            await asyncio.sleep(25)
            await ws.send(json.dumps({'type': 'heartbeat', 'timestamp': time.time()}))
        except Exception:
            break


async def _handle_relay_message(ws, msg: Dict[str, Any]):
    """Handle a message from the relay server.

    Messages are either:
    - operator_joined / operator_left notifications
    - heartbeat_ack
    - Commands from operators (forwarded by relay, include operatorId)
    """
    global _relay_operators
    msg_type = msg.get('type')

    if msg_type == 'heartbeat_ack':
        # Sync operator list from relay (fallback in case join/leave events were missed)
        operator_list = msg.get('operatorList', [])
        if operator_list is not None:
            _relay_operators = [{'operatorId': o.get('operatorId', ''), 'name': o.get('name', 'Unknown')} for o in operator_list]
        if _relay_notify_fn and operator_list is not None:
            _relay_notify_fn('OPERATOR_LIST_SYNC', {
                'operators': operator_list,
                'count': msg.get('operators', len(operator_list)),
            })
        return

    if msg_type == 'refresh_ok':
        # In-band credential swap accepted. The socket, the registration and the
        # join code all survive; only the identity behind them was replaced.
        print(f"  \U0001f510 Relay: token refreshed (expires {msg.get('exp')})", flush=True)
        return

    if msg_type == 'refresh_rejected':
        # NOT fatal, and deliberately not a disconnect. The token already in use
        # is valid until its own expiry, and tearing down a church's bridge
        # mid-service over one rejected refresh would be a self-inflicted
        # outage. The desktop retries on its own schedule.
        print("  \u26a0\ufe0f  Relay: token refresh rejected \u2014 keeping the current credential",
              flush=True)
        return

    if msg_type == 'relay_ping':
        # Respond immediately — no command dispatch, no logging (fires every 5s)
        await ws.send(json.dumps({
            'type': 'relay_pong',
            'pingId': msg.get('pingId'),
            'ts': msg.get('ts'),
            'operatorId': msg.get('operatorId'),
        }))
        return

    if msg_type == 'operator_joined':
        name = msg.get('name', 'Unknown')
        total = msg.get('totalOperators', 0)
        op_id = msg.get('operatorId', '')
        print(f"  👤 Relay: operator \"{name}\" joined ({total} total)", flush=True)
        _relay_operators = [o for o in _relay_operators if o.get('operatorId') != op_id]
        _relay_operators.append({'operatorId': op_id, 'name': name})
        if _relay_notify_fn:
            _relay_notify_fn('OPERATOR_JOINED', {
                'operatorId': op_id,
                'name': name,
                'totalOperators': total,
            })
        return

    if msg_type == 'operator_left':
        name = msg.get('name', 'Unknown')
        total = msg.get('totalOperators', 0)
        op_id = msg.get('operatorId', '')
        print(f"  👤 Relay: operator \"{name}\" left ({total} remaining)", flush=True)
        _relay_operators = [o for o in _relay_operators if o.get('operatorId') != op_id]
        if _relay_notify_fn:
            _relay_notify_fn('OPERATOR_LEFT', {
                'operatorId': op_id,
                'name': name,
                'totalOperators': total,
            })
        return

    # push_config from operator — save profile and connect hardware
    if msg_type == 'push_config':
        operator_id = msg.get('operatorId')
        config = msg.get('config', {})
        request_id = msg.get('id')
        print(f"  📋 Relay: received push_config from operator", flush=True)
        if _relay_dispatch_fn:
            try:
                # Save the profile first (SAVE_PROFILE expects { profile: {...} })
                save_resp = _relay_dispatch_fn('SAVE_PROFILE', {'profile': config})
                # Then connect to the hardware (CONNECT_CHURCH expects the config directly)
                connect_resp = _relay_dispatch_fn('CONNECT_CHURCH', config)
                response = connect_resp
                # Notify frontend that config was pushed remotely
                if _relay_notify_fn:
                    _relay_notify_fn('CONFIG_PUSHED', {
                        'config': config,
                        'response': connect_resp,
                    })
                # Update relay project state
                await ws.send(json.dumps({
                    'type': 'update_project_state',
                    'hasProject': True,
                    'projectName': config.get('name', ''),
                }))
            except Exception as e:
                response = {'status': 'error', 'message': str(e)}

            response['type'] = 'response'
            response['operatorId'] = operator_id
            if request_id:
                response['id'] = request_id
            await ws.send(json.dumps(response))
        return

    # Command from operator — dispatch locally and send response back through relay
    operator_id = msg.get('operatorId')
    cmd_type = msg.get('type')
    data = msg.get('data', {})
    request_id = msg.get('id')

    if cmd_type and _relay_dispatch_fn:
        try:
            response = _relay_dispatch_fn(cmd_type, data)
        except Exception as e:
            response = {'status': 'error', 'message': str(e)}

        # Send response back to relay, tagged with operator ID for routing
        response['type'] = 'response'
        response['operatorId'] = operator_id
        if request_id:
            response['id'] = request_id

        await ws.send(json.dumps(response))
