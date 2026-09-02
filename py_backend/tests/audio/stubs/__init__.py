"""Protocol doubles for the audio-console adapters.

One module per family. Each stands in at the *socket* boundary — the adapter
above it is the real one, timers and pacer and read-back included — because
the things most likely to be wrong in an adapter are its subscription
renewal, its reconnect and its endianness, and none of those are reachable
from a mocked-out method.
"""
