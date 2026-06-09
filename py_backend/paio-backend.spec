# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for ProductionAIO Python backend.

Builds a directory-mode binary (not --onefile) so startup is instant.
The binary emits __ZMQ_PORT__:NNNN to stdout, which Electron parses
to connect to the ZMQ REQ/REP socket.

Usage:
    cd py_backend
    pyinstaller paio-backend.spec --clean --noconfirm
"""

import os
import sys

block_cipher = None

# Collect all module .py files as data (they're imported dynamically)
modules_dir = os.path.join(os.path.dirname(os.path.abspath(SPEC)), 'modules')
module_datas = []
for f in os.listdir(modules_dir):
    if f.endswith('.py') and not f.startswith('__'):
        module_datas.append(
            (os.path.join(modules_dir, f), 'modules')
        )

# Bundle certifi CA certificates — required for wss:// connections in packaged builds
try:
    import certifi
    certifi_pem = certifi.where()
    module_datas.append((certifi_pem, 'certifi'))
except ImportError:
    pass

a = Analysis(
    ['main.py'],
    pathex=[],
    binaries=[],
    datas=module_datas,
    hiddenimports=[
        # pyzmq — Cython backend uses lazy loading that PyInstaller misses
        'zmq',
        'zmq.backend',
        'zmq.backend.cython',
        'zmq.sugar',
        'zmq.utils',
        'zmq.utils.strtypes',
        'zmq.utils.jsonapi',
        # visca-over-ip
        'visca_over_ip',
        # PyATEMMax
        'PyATEMMax',
        # websockets v16+ (asyncio-based)
        'websockets',
        'websockets.client',
        'websockets.server',
        'websockets.asyncio',
        'websockets.asyncio.client',
        'websockets.asyncio.server',
        'websockets.asyncio.connection',
        'websockets.asyncio.compatibility',
        'websockets.asyncio.messages',
        'websockets.connection',
        'websockets.exceptions',
        'websockets.frames',
        'websockets.headers',
        'websockets.http',
        'websockets.http11',
        'websockets.imports',
        'websockets.protocol',
        'websockets.streams',
        'websockets.uri',
        'websockets.utils',
        'websockets.extensions',
        'websockets.extensions.permessage_deflate',
        'websockets.legacy',
        'websockets.legacy.client',
        'websockets.legacy.server',
        # requests (for API server / network scanner)
        'requests',
        'certifi',
        'charset_normalizer',
        'idna',
        'urllib3',
        # psutil (optional — network info)
        'psutil',
        # stdlib modules used dynamically
        'http.server',
        'socketserver',
        'subprocess',
        'uuid',
        'signal',
        'argparse',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        # Not used — excluding saves ~50MB
        'tkinter', '_tkinter',
        'matplotlib', 'numpy', 'scipy', 'pandas',
        'PIL', 'cv2', 'IPython', 'jupyter',
        'test', 'unittest', 'doctest',
    ],
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='paio-backend',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,   # UPX disabled — corrupts pyzmq .pyd/.dll on Windows
    console=True,  # MUST be True — Electron reads stdout for __ZMQ_PORT__
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,   # UPX disabled — corrupts pyzmq .pyd/.dll on Windows
    upx_exclude=[],
    name='paio-backend',
)
