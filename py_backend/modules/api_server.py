"""REST + SSE API server for external agent control.

Runs alongside the ZMQ backend on port 8080, providing:
  GET  /api/health   - Health check
  GET  /api/state    - Full system state snapshot
  POST /api/command  - Send a command (same JSON format as ZMQ)
  GET  /api/events   - Server-Sent Events stream (meters, state changes)

Zero external dependencies — uses stdlib http.server + threading.
"""

import json
import queue
import threading
import time
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

# Shared reference to the command dispatcher — set by main.py at startup
_dispatch_fn = None

# SSE event bus — listeners subscribe by adding a queue here
_sse_subscribers = []
_sse_lock = threading.Lock()

# Cached system state
_system_state = {
    "connected": False,
    "church_name": None,
    "cameras": {},
    "atem": {"id": None, "ip": None, "connected": False},
}
_state_lock = threading.Lock()


def set_dispatch_fn(fn):
    """Register the command dispatcher (called by main.py)."""
    global _dispatch_fn
    _dispatch_fn = fn


def update_state(key, value):
    """Update a top-level key in the cached system state."""
    with _state_lock:
        _system_state[key] = value


def get_state():
    """Return a copy of the current system state."""
    with _state_lock:
        return dict(_system_state)


def publish_event(event_type, data):
    """Push an event to all SSE subscribers."""
    event = {
        "type": event_type,
        "data": data,
        "timestamp": time.time(),
    }
    with _sse_lock:
        dead = []
        for i, q in enumerate(_sse_subscribers):
            try:
                q.put_nowait(event)
            except queue.Full:
                dead.append(i)
        # Remove dead subscribers (queue full = client gone)
        for i in reversed(dead):
            _sse_subscribers.pop(i)


class APIHandler(BaseHTTPRequestHandler):
    """Handle REST + SSE requests."""

    # Suppress default access log noise
    def log_message(self, format, *args):
        pass

    def _host_allowed(self):
        """Reject requests whose Host header isn't loopback (defeats DNS rebinding)."""
        host = self.headers.get("Host", "")
        port = getattr(self.server, "server_port", None)
        allowed = set()
        if port is not None:
            allowed.update({f"127.0.0.1:{port}", f"localhost:{port}"})
        if host in allowed:
            return True
        try:
            body = json.dumps({"error": "Forbidden host"}).encode()
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception:
            pass
        return False

    def _cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json_response(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self._cors_headers()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if not self._host_allowed():
            return
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def do_GET(self):
        if not self._host_allowed():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")

        if path == "/api/health":
            self._json_response({"status": "ok", "timestamp": time.time()})

        elif path == "/api/state":
            self._handle_state()

        elif path == "/api/events":
            self._handle_sse()

        elif path == "/gostream/state":
            self._handle_gostream_state()

        else:
            self._json_response({"error": "Not found"}, 404)

    def do_POST(self):
        if not self._host_allowed():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")

        if path == "/api/command":
            self._handle_command()
        elif path == "/gostream/connect":
            self._handle_gostream_connect()
        elif path == "/gostream/disconnect":
            self._handle_gostream_disconnect()
        elif path == "/gostream/cut":
            self._handle_gostream_cut()
        elif path == "/gostream/auto":
            self._handle_gostream_auto()
        elif path == "/gostream/program":
            self._handle_gostream_program()
        elif path == "/gostream/preview":
            self._handle_gostream_preview()
        else:
            self._json_response({"error": "Not found"}, 404)

    def _handle_state(self):
        """GET /api/state — return full system state."""
        state = get_state()

        # Enrich with live data from hardware modules
        try:
            from modules.atem_client import get_atem_state

            if state.get("connected"):
                # Add ATEM state
                atem_id = state.get("atem", {}).get("id")
                if atem_id:
                    atem_state = get_atem_state(atem_id)
                    if atem_state:
                        state["atem"]["state"] = atem_state
        except Exception as e:
            state["_enrichment_error"] = str(e)

        self._json_response(state)

    def _handle_command(self):
        """POST /api/command — dispatch a command through the same handler as ZMQ."""
        if _dispatch_fn is None:
            self._json_response({"status": "error", "message": "Dispatcher not ready"}, 503)
            return

        try:
            content_length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(content_length)
            message = json.loads(body)
        except (json.JSONDecodeError, ValueError) as e:
            self._json_response({"status": "error", "message": f"Invalid JSON: {e}"}, 400)
            return

        cmd_type = message.get("type")
        data = message.get("data", {})

        if not cmd_type:
            self._json_response({"status": "error", "message": "Missing 'type' field"}, 400)
            return

        try:
            response = _dispatch_fn(cmd_type, data)
            self._json_response(response)
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    # ── GoStream handlers ──────────────────────────────────────────────────────

    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(length)
            return json.loads(body) if body else {}
        except (json.JSONDecodeError, ValueError):
            return None

    def _handle_gostream_connect(self):
        """POST /gostream/connect — {ip, port}"""
        body = self._read_json_body()
        if body is None:
            self._json_response({"status": "error", "message": "Invalid JSON"}, 400)
            return
        ip = (body.get("ip") or "").strip()
        port = int(body.get("port") or 19010)
        gs_id = body.get("gs_id", "gostream1")
        if not ip:
            self._json_response({"status": "error", "message": "ip required"}, 400)
            return
        try:
            from modules.gostream_client import initialize_gostream_connection
            initialize_gostream_connection(gs_id, ip, port)
            self._json_response({"status": "ok", "message": f"Connecting {gs_id} to {ip}:{port}"})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_disconnect(self):
        """POST /gostream/disconnect — {gs_id} (optional)"""
        body = self._read_json_body() or {}
        gs_id = body.get("gs_id")
        try:
            from modules.gostream_client import disconnect_gostream
            disconnect_gostream(gs_id)
            self._json_response({"status": "ok", "message": "Disconnected"})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_cut(self):
        """POST /gostream/cut — {gs_id}"""
        body = self._read_json_body() or {}
        gs_id = body.get("gs_id", "gostream1")
        try:
            from modules.gostream_client import send_gostream_command
            ok = send_gostream_command(gs_id, "cut", {})
            self._json_response({"status": "ok" if ok else "error", "success": ok})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_auto(self):
        """POST /gostream/auto — {gs_id}"""
        body = self._read_json_body() or {}
        gs_id = body.get("gs_id", "gostream1")
        try:
            from modules.gostream_client import send_gostream_command
            ok = send_gostream_command(gs_id, "auto", {})
            self._json_response({"status": "ok" if ok else "error", "success": ok})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_program(self):
        """POST /gostream/program — {gs_id, input}"""
        body = self._read_json_body() or {}
        gs_id = body.get("gs_id", "gostream1")
        src = body.get("input", 1)
        try:
            from modules.gostream_client import send_gostream_command
            ok = send_gostream_command(gs_id, "program", {"input": src})
            self._json_response({"status": "ok" if ok else "error", "success": ok})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_preview(self):
        """POST /gostream/preview — {gs_id, input}"""
        body = self._read_json_body() or {}
        gs_id = body.get("gs_id", "gostream1")
        src = body.get("input", 1)
        try:
            from modules.gostream_client import send_gostream_command
            ok = send_gostream_command(gs_id, "preview", {"input": src})
            self._json_response({"status": "ok" if ok else "error", "success": ok})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    def _handle_gostream_state(self):
        """GET /gostream/state"""
        try:
            from modules.gostream_client import get_gostream_state, get_status as gs_get_status
            states = {}
            statuses = gs_get_status()
            for gs_id in statuses:
                s = get_gostream_state(gs_id)
                if s:
                    states[gs_id] = s
            self._json_response({"status": "ok", "switchers": states})
        except Exception as e:
            self._json_response({"status": "error", "message": str(e)}, 500)

    # ── SSE handler ────────────────────────────────────────────────────────────

    def _handle_sse(self):
        """GET /api/events — Server-Sent Events stream."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self._cors_headers()
        self.end_headers()

        # Create a queue for this subscriber
        q = queue.Queue(maxsize=100)
        with _sse_lock:
            _sse_subscribers.append(q)

        try:
            # Send initial state
            state_event = json.dumps({"type": "STATE", "data": get_state()})
            self.wfile.write(f"event: state\ndata: {state_event}\n\n".encode())
            self.wfile.flush()

            while True:
                try:
                    event = q.get(timeout=15)
                    event_json = json.dumps(event)
                    self.wfile.write(f"data: {event_json}\n\n".encode())
                    self.wfile.flush()
                except queue.Empty:
                    # Send keepalive comment
                    self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with _sse_lock:
                try:
                    _sse_subscribers.remove(q)
                except ValueError:
                    pass


# ---- Server lifecycle ----

_server = None
_server_thread = None


def start_api_server(port=8080):
    """Start the REST/SSE API server in a background daemon thread."""
    global _server, _server_thread

    if _server is not None:
        return  # Already running

    _server = HTTPServer(("127.0.0.1", port), APIHandler)
    _server_thread = threading.Thread(target=_server.serve_forever, daemon=True)
    _server_thread.start()
    print(f"🌐 REST/SSE API server started on http://127.0.0.1:{port}")
    print(f"   Endpoints: /api/health, /api/state, /api/command, /api/events")


def stop_api_server():
    """Shut down the API server."""
    global _server, _server_thread
    if _server:
        _server.shutdown()
        _server = None
        _server_thread = None
        print("🌐 API server stopped")
