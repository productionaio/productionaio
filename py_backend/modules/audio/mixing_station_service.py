"""Project-lifetime read-only sessions, serialized on PAIO's audio event loop.

One visible client owns the bank at a time. A random session token protects
against delayed queries/cleanup from an old component closing a new session.
This is lifecycle isolation, not a replacement for bridge authentication.
"""
import asyncio
import secrets
import threading
import time

from .mixing_station import MixingStationReader
from .runtime import ConsoleRuntime


class MixingStationSession:
    def __init__(self, factory=MixingStationReader, clock=time.monotonic):
        self.factory, self.clock = factory, clock
        self.token = None
        self.reader = None
        self.connect_task = self.expiry_task = None
        self.port = None
        self.bank_indexes = []
        self.pinned_indexes = []
        self.phase = 'disconnected'
        self.error = None
        self.last_seen = 0
        self.lock = asyncio.Lock()

    async def _open(self, indexes):
        try:
            self.reader = self.factory(port=self.port, indexes=tuple(indexes))
            await self.reader.connect()
            self.phase = 'connected'
        except asyncio.CancelledError:
            raise
        except Exception:
            if self.reader:
                await self.reader.disconnect()
                self.reader = None
            self.phase = 'error'
            self.error = 'Could not read Mixing Station. Check its HTTP REST port and console connection.'

    async def _stop_reader(self):
        if self.connect_task:
            self.connect_task.cancel()
            await asyncio.gather(self.connect_task, return_exceptions=True)
            self.connect_task = None
        if self.reader:
            await self.reader.disconnect()
            self.reader = None

    async def _change_bank(self, indexes):
        try:
            await self.reader.change_indexes(indexes)
            self.phase = 'connected'
        except asyncio.CancelledError:
            raise
        except Exception:
            await self.reader.disconnect()
            self.phase = 'error'
            self.error = 'Could not change audio channels. Reconnect Mixing Station to try again.'

    async def _expire(self, token):
        try:
            while self.token == token:
                await asyncio.sleep(1)
                if self.clock() - self.last_seen > 10:
                    async with self.lock:
                        if self.token == token and self.clock() - self.last_seen > 10:
                            await self._close()
                    return
        except asyncio.CancelledError:
            pass

    async def _close(self):
        self.token = None
        if self.expiry_task and self.expiry_task is not asyncio.current_task():
            self.expiry_task.cancel()
            await asyncio.gather(self.expiry_task, return_exceptions=True)
        self.expiry_task = None
        await self._stop_reader()
        self.phase = 'disconnected'
        self.bank_indexes = []
        self.pinned_indexes = []

    async def close(self):
        async with self.lock:
            await self._close()

    @staticmethod
    def _indexes(data):
        indexes = data.get('indexes', list(range(8)))
        if (not isinstance(indexes, list) or not 1 <= len(indexes) <= 8 or
            any(type(index) is not int or not 0 <= index <= 255 for index in indexes) or
            len(set(indexes)) != len(indexes)):
            raise ValueError('Choose up to eight distinct channel indexes.')
        return indexes

    async def dispatch(self, command, data):
        if not isinstance(data, dict):
            raise ValueError('Invalid audio request.')
        async with self.lock:
            if command == 'MS_AUDIO_CONNECT':
                if self.token:
                    return {'status': 'error', 'message': 'Audio is already open in another session. Close it there or wait ten seconds after leaving it.'}
                port, indexes = data.get('port', 8081), self._indexes(data)
                if type(port) is not int or not 1 <= port <= 65535:
                    raise ValueError('Enter a valid Mixing Station HTTP REST port.')
                self.port = port
                self.bank_indexes, self.pinned_indexes = indexes, []
                self.token = secrets.token_urlsafe(24)
                self.last_seen = self.clock()
                self.phase, self.error = 'connecting', None
                self.connect_task = asyncio.create_task(self._open(indexes))
                self.expiry_task = asyncio.create_task(self._expire(self.token))
                return {'status': 'ok', 'session': self.token}
            if not self.token or not secrets.compare_digest(str(data.get('session', '')), self.token):
                return {'status': 'error', 'message': 'Audio session ended. Connect again.'}
            if command == 'MS_AUDIO_DISCONNECT':
                await self._close()
                return {'status': 'ok'}
            if command == 'MS_AUDIO_BANK':
                indexes = self._indexes(data)
                if self.phase != 'connected' or not self.reader:
                    raise ValueError('Wait for the audio connection before changing banks.')
                pins = data.get('pinnedIndexes', self.pinned_indexes)
                if (not isinstance(pins, list) or len(pins) > 2 or
                    any(type(index) is not int or not 0 <= index <= 255 for index in pins) or
                    len(set(pins)) != len(pins)):
                    raise ValueError('Pin up to two distinct channels.')
                current = self.reader.snapshot()
                if not current.get('connected'):
                    raise ValueError('Reconnect audio before changing the visible channels.')
                known = current.get('availableIndexes', [])
                if any(index not in known for index in indexes + pins):
                    raise ValueError('That channel bank is unavailable on this console.')
                self.bank_indexes, self.pinned_indexes = list(indexes), list(pins)
                # Preserve bank order and subscribe once when a pin is in the bank.
                subscribed = list(dict.fromkeys(indexes + pins))
                self.phase, self.error = 'switching', None
                self.connect_task = asyncio.create_task(self._change_bank(subscribed))
            elif command != 'MS_AUDIO_SNAPSHOT':
                raise ValueError('Unsupported audio command. This integration is read-only.')
            self.last_seen = self.clock()
            snapshot = self.reader.snapshot() if self.reader else {
                'connected': False, 'readOnly': True, 'availableIndexes': [], 'channels': []}
            visible = self.bank_indexes + self.pinned_indexes
            snapshot['channels'] = [c for c in snapshot['channels'] if c['index'] in visible]
            return {'status': 'ok', 'audio': {**snapshot, 'bankIndexes': list(self.bank_indexes),
                'pinnedIndexes': list(self.pinned_indexes), 'phase': self.phase, 'error': self.error or snapshot.get('error')}}


class MixingStationService:
    """Thread-safe dispatch entry; socket work never blocks the ZMQ thread."""
    def __init__(self):
        self.runtime = ConsoleRuntime(thread_name='mixing-station-io')
        self.session = MixingStationSession()
        self.start_lock = threading.Lock()

    def handle(self, command, data):
        with self.start_lock:
            if not self.runtime.is_running():
                self.runtime.start()
            try:
                return self.runtime.call(self.session.dispatch(command, data), timeout=3)
            except Exception as exc:
                return {'status': 'error', 'message': str(exc) if isinstance(exc, ValueError) else 'Audio request could not complete. Reconnect to try again.'}

    def close(self):
        with self.start_lock:
            if self.runtime.is_running():
                try:
                    self.runtime.call(self.session.close(), timeout=4)
                except Exception:
                    pass  # Stopping the runtime below also cancels socket tasks.
                finally:
                    self.runtime.stop()
                    self.session = MixingStationSession()
