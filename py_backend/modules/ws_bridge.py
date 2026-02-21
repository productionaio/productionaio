"""WebSocket bridge — enables remote control of the Production AIO backend.

When running in bridge mode, the backend accepts WebSocket connections from
remote Electron clients alongside the local ZMQ connection. Commands and
real-time events (meters, faders, device status) flow through the same
dispatch_command() function.

Architecture:
    Remote Electron ──WebSocket──> ws_bridge (port 8765) ──> dispatch_command()
    Local  Electron ──ZMQ REQ───> main.py loop            ──> dispatch_command()

    Real-time PUB events are forwarded to all connected WebSocket clients.

Usage:
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event

    start_bridge(dispatch_fn=dispatch_command, port=8765, auth_token="...")
    broadcast_event("METER_UPDATE", {...})  # Send to all connected WS clients
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from typing import Callable, Dict, Optional, Set, Any

_bridge_thread: Optional[threading.Thread] = None
_loop: Optional[asyncio.AbstractEventLoop] = None
_clients: Set = set()
_dispatch_fn: Optional[Callable] = None
_auth_token: Optional[str] = None
_running = False
_port = 8765


def start_bridge(dispatch_fn: Callable, port: int = 8765, auth_token: str = None) -> bool:
    """Start the WebSocket bridge server in a background thread.

    Args:
        dispatch_fn: The command dispatcher (same one used by ZMQ loop)
        port: WebSocket port to listen on
        auth_token: Optional auth token that clients must provide to connect
    """
    global _bridge_thread, _dispatch_fn, _auth_token, _running, _port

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
    """Broadcast a real-time event to all connected WebSocket clients.

    This is called from the ZMQ PUB forwarder to relay meter updates,
    fader positions, device status, etc. to remote clients.
    """
    if not _clients or not _loop:
        return

    message = json.dumps({
        'type': 'event',
        'event': event_type,
        'data': data,
        'timestamp': time.time()
    })

    # Schedule broadcast on the event loop
    try:
        asyncio.run_coroutine_threadsafe(_broadcast(message), _loop)
    except Exception:
        pass


async def _broadcast(message: str):
    """Send a message to all connected clients."""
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
    """Return bridge status info."""
    return {
        'running': _running,
        'port': _port,
        'clients': len(_clients),
        'authenticated': _auth_token is not None,
    }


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

        # Authentication handshake
        if _auth_token:
            try:
                auth_msg = await asyncio.wait_for(websocket.recv(), timeout=10)
                auth_data = json.loads(auth_msg)
                if auth_data.get('token') != _auth_token:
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
        await websocket.send(json.dumps({
            'type': 'connected',
            'message': 'Connected to Production AIO bridge',
            'clients': len(_clients),
            'timestamp': time.time()
        }))

        try:
            async for message in websocket:
                try:
                    msg = json.loads(message)
                    cmd_type = msg.get('type')
                    data = msg.get('data', {})
                    request_id = msg.get('id')  # Optional request ID for matching responses

                    # Dispatch command (same as ZMQ/REST)
                    if _dispatch_fn and cmd_type:
                        response = _dispatch_fn(cmd_type, data)
                    else:
                        response = {'status': 'error', 'message': 'No command type specified'}

                    # Add request ID for response matching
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
