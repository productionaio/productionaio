"""Experimental read-only Mixing Station transport; not yet a registered adapter.

The church SQ capture verified ch.10 = FOH L, mix.lvl, mix.on, and scalar
type-0 meters. Keep API dB values intact: the exact meter tap/reference and
effective DCA mute semantics have not been verified. No control writes exist.
Each subscription requests one index so a scalar can be mapped unambiguously.
"""
from __future__ import annotations

import asyncio
import copy
import json
import math
import time


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def decode_meter(body):
    """Normalize only the two verified/documented single-meter JSON forms."""
    value = body.get("v") if isinstance(body, dict) else None
    if finite(value):
        return [value]
    if (isinstance(value, list) and len(value) == 1 and
            isinstance(value[0], list) and len(value[0]) in (1, 2) and
            all(finite(item) for item in value[0])):
        return list(value[0])
    return None


def flatten_paths(node, prefix="", result=None, depth=0):
    if result is None:
        result = set()
    if not isinstance(node, dict) or depth > 24:
        raise ValueError("Invalid parameter tree")
    values, children = node.get("val", []), node.get("child", {})
    if not isinstance(values, list) or not isinstance(children, dict):
        raise ValueError("Invalid parameter tree")
    for key in values:
        if not isinstance(key, str):
            raise ValueError("Invalid parameter path")
        result.add(f"{prefix}.{key}" if prefix else key)
    for key, child in children.items():
        flatten_paths(child, f"{prefix}.{key}" if prefix else key, result, depth + 1)
    if len(result) > 100000:
        raise ValueError("Too many parameter paths")
    return result


FIELDS = ("cfg.name", "cfg.color", "info.isActive", "info.isStereo", "mix.lvl", "mix.on")


def valid_value(field, value):
    if field == "cfg.name":
        return isinstance(value, str) and len(value) <= 256
    if field == "cfg.color":
        return type(value) is int
    if field in ("info.isActive", "info.isStereo", "mix.on"):
        return type(value) is bool
    return field == "mix.lvl" and finite(value)


class MixingStationReader:
    """One venue-local socket, bounded bank, cached snapshots, no setters.

    Call connect/disconnect on the audio event loop. snapshot() performs no I/O.
    Reconnect is explicit and always discards previous state; no commands replay.
    The session service serializes cross-thread snapshot access.
    """
    def __init__(self, port=8081, indexes=(0,), *, connector=None,
                 clock=time.monotonic, timeout=5.0, poll_interval=2.0):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Invalid local API port")
        if (not 1 <= len(indexes) <= 16 or len(set(indexes)) != len(indexes) or
                any(type(i) is not int or not 0 <= i <= 255 for i in indexes)):
            raise ValueError("Select 1–16 distinct channel indexes from 0–255")
        if not finite(timeout) or timeout <= 0 or not finite(poll_interval) or poll_interval < 0.1:
            raise ValueError("Invalid timeout or poll interval")
        self.url = f"ws://127.0.0.1:{port}"
        self.indexes = tuple(indexes)
        self.connector, self.clock = connector, clock
        self.timeout, self.poll_interval = timeout, poll_interval
        self._socket = None
        self._reader = self._poller = None
        self._pending = None
        self._lock = asyncio.Lock()
        self._configuration_lock = asyncio.Lock()
        self._online = self._ready = False
        self._channels = {}
        self._available_indexes = []
        self._paths = set()
        self._next_subscription = 256
        self.error = None

    async def connect(self):
        if self._socket is not None:
            raise RuntimeError("Disconnect before reconnecting")
        self._channels = {}
        self._available_indexes = []
        self.error = None
        try:
            connector = self.connector
            if connector is None:
                from websockets import connect
                connector = connect
            self._socket = await connector(self.url, open_timeout=self.timeout,
                                           close_timeout=2, max_size=2 * 1024 * 1024)
            self._reader = asyncio.create_task(self._receive())
            state = await self._get("/app/state")
            if not isinstance(state, dict) or state.get("topState") != "connected":
                raise RuntimeError("Mixing Station is not connected to a console")
            self._online = True
            paths = flatten_paths(await self._get("/console/data/paths"))
            self._paths = paths
            self._available_indexes = sorted({int(path.split('.')[1]) for path in paths
                if path.startswith('ch.') and len(path.split('.')) > 2 and
                path.split('.')[1].isdigit() and 0 <= int(path.split('.')[1]) <= 255})
            for index in self.indexes:
                prefix = f"ch.{index}."
                available = [field for field in FIELDS if prefix + field in paths]
                if not available:
                    raise RuntimeError(f"Channel index {index} was not discovered")
                self._channels[index] = {"available": available, "parameters": {}, "meter": None,
                                         "levelDefinition": None, "subscription": index}
                if "mix.lvl" in available:
                    definition = await self._get(f"/console/data/definitions2/{prefix}mix.lvl")
                    self._channels[index]["levelDefinition"] = definition
            await self._refresh()
            for index in self.indexes:
                await self._subscribe(index, self._channels[index]["subscription"])
            self._ready = True
            self._poller = asyncio.create_task(self._poll())
        except BaseException:
            await self.disconnect()
            raise

    async def _subscribe(self, index, subscription):
        # Empty params clears just this subscription (documented API behavior).
        await self._socket.send(json.dumps({
            "path": "/console/metering2/subscribe", "method": "POST",
            "body": {"id": subscription, "interval": 100, "binary": False,
                     "params": [] if index is None else [{"type": 0, "index": index}]},
        }))

    async def change_indexes(self, indexes):
        """Retain shared meters while replacing a bank on the same socket.

        Removed subscription IDs are never reused on this connection, so delayed
        frames cannot become fresh readings when a channel is added again.
        A partial API failure invalidates the connection; no automatic retry.
        """
        if (not isinstance(indexes, (list, tuple)) or not 1 <= len(indexes) <= 16 or
                any(type(i) is not int or i not in self._available_indexes for i in indexes) or
                len(set(indexes)) != len(indexes)):
            raise ValueError("Select discovered, distinct channel indexes")
        async with self._configuration_lock:
            if not self._online or not self._ready:
                raise RuntimeError("Reconnect Mixing Station before changing banks")
            try:
                old = self._channels
                # No await while publishing the desired set: snapshots never
                # label an old bank as a newly requested one.
                self._channels = {i: old[i] for i in indexes if i in old}
                self.indexes = tuple(indexes)
                for index, channel in old.items():
                    if index not in self._channels:
                        await self._subscribe(None, channel["subscription"])
                for index in indexes:
                    if index in self._channels:
                        continue
                    available = [f for f in FIELDS if f"ch.{index}.{f}" in self._paths]
                    if not available:
                        raise RuntimeError("Channel has no supported readings")
                    subscription = self._next_subscription
                    self._next_subscription += 1
                    channel = {"available": available, "parameters": {}, "meter": None,
                               "levelDefinition": None, "subscription": subscription}
                    self._channels[index] = channel
                    if "mix.lvl" in available:
                        channel["levelDefinition"] = await self._get(
                            f"/console/data/definitions2/ch.{index}.mix.lvl")
                    await self._refresh_channel(index, channel)
                    await self._subscribe(index, subscription)
                self._channels = {i: self._channels[i] for i in indexes}
            except BaseException:
                await self.disconnect()
                raise

    async def _get(self, path):
        # Internal callers construct only GET endpoints from validated indexes
        # and fixed field names. There is no public arbitrary-command entry point.
        async with self._lock:
            if self._reader is None or self._reader.done():
                raise RuntimeError("Mixing Station transport is unavailable")
            future = asyncio.get_running_loop().create_future()
            self._pending = (path, future)
            try:
                await self._socket.send(json.dumps({"path": path, "method": "GET", "body": None}))
                return await asyncio.wait_for(future, self.timeout)
            finally:
                self._pending = None

    async def _receive(self):
        try:
            async for raw in self._socket:
                if not isinstance(raw, str):
                    raise ValueError("Unexpected binary API message")
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError("Invalid API message")
                if message.get("error") is not None:
                    raise RuntimeError("Mixing Station API rejected a read/subscription")
                path, body = message.get("path"), message.get("body")
                if path == "/app/state" and self._online:
                    if not isinstance(body, dict) or body.get("topState") != "connected":
                        raise RuntimeError("Console connection lost")
                if self._pending and path == self._pending[0] and message.get("method") == "GET":
                    future = self._pending[1]
                    if not future.done():
                        future.set_result(body)
                if isinstance(path, str) and path.startswith("/console/metering2/"):
                    for index, channel in self._channels.items():
                        if path == f"/console/metering2/{channel['subscription']}":
                            values = decode_meter(body)
                            channel["meter"] = (values, self.clock()) if values is not None else None
                            break
            raise RuntimeError("Mixing Station connection closed")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.error = str(exc)
        finally:
            self._online = self._ready = False
            if self._pending and not self._pending[1].done():
                self._pending[1].set_exception(RuntimeError(self.error or "Reader stopped"))
            await self._socket.close()

    async def _refresh(self):
        for index, channel in self._channels.items():
            await self._refresh_channel(index, channel)

    async def _refresh_channel(self, index, channel):
        for field in channel["available"]:
            body = await self._get(f"/console/data/get/ch.{index}.{field}/val")
            if not isinstance(body, dict) or body.get("format") != "val" or not valid_value(field, body.get("value")):
                channel["parameters"].pop(field, None)
            else:
                channel["parameters"][field] = (body["value"], self.clock())

    async def _poll(self):
        try:
            while self._online:
                await asyncio.sleep(self.poll_interval)
                async with self._configuration_lock:
                    await self._get("/app/state")
                    await self._refresh()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.error = str(exc)
            self._online = self._ready = False
            await self._socket.close()

    def snapshot(self):
        now, connected = self.clock(), self._online and self._ready
        channels = []
        for index, channel in self._channels.items():
            parameters = {}
            for field in channel["available"]:
                observation = channel["parameters"].get(field)
                age = max(0, now - observation[1]) if observation else None
                fresh = connected and age is not None and age <= max(5, self.poll_interval * 2.5)
                parameters[field] = {"value": observation[0] if fresh else None, "fresh": fresh, "ageSeconds": age}
            meter = channel["meter"]
            age = max(0, now - meter[1]) if meter else None
            fresh = connected and age is not None and age <= 1.0
            channels.append({"index": index, "parameters": parameters,
                             "levelDefinition": copy.deepcopy(channel["levelDefinition"]),
                             "meter": {"valuesDb": list(meter[0]) if fresh else None,
                                       "fresh": fresh, "ageSeconds": age}})
        return {"connected": connected, "readOnly": True, "error": self.error,
                "availableIndexes": list(self._available_indexes), "channels": channels}

    async def disconnect(self):
        self._online = self._ready = False
        tasks = [task for task in (self._reader, self._poller) if task is not None]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if self._socket:
            await self._socket.close()
        self._socket = self._reader = self._poller = None
        self._pending = None
