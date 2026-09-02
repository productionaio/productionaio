"""Network scanner for discovering production devices on the local network.

Probes the LAN for common audio/video production equipment:
- Behringer X32/M32 (OSC, UDP 10023)
- Yamaha QL/CL/TF (OSC, UDP 49280)
- Allen & Heath SQ (MIDI TCP, port 51325)
- PTZ Cameras (VISCA over IP, UDP 52381)
- ATEM Switchers (TCP, port 9910)

Uses concurrent.futures.ThreadPoolExecutor for fast parallel scanning.
"""

import socket
import time
import ipaddress
import struct
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import List, Dict, Optional, Any

# ─── VISCA-over-IP probe ─────────────────────────────────────────────
# Sony VISCA-over-IP is UDP-only. 52381 is a UDP listener on every camera
# that implements it — PTZOptics, Sony, Lumens, BirdDog, Fomako, and the
# Datavideo PTC-145 generation onward. Probing it over TCP, as this scanner
# used to, cannot succeed on any of them: connect() has nothing to handshake
# with, so every camera on the subnet was reported as absent.
#
# An empty UDP datagram gets no reply either, so we send a real inquiry and
# wait for a real answer:
#
#   01 10        payload type = VISCA inquiry
#   00 05        payload length
#   00 00 00 01  sequence number
#   81 09 00 02 FF   CAM_VersionInq — universally implemented, read-only
#
# A camera answers with a 0x0111 reply carrying vendor/model/ROM IDs. We only
# care that *something* answered on 52381 speaking VISCA.
VISCA_VERSION_INQUIRY = bytes([
    0x01, 0x10,
    0x00, 0x05,
    0x00, 0x00, 0x00, 0x01,
    0x81, 0x09, 0x00, 0x02, 0xFF,
])

#: Datavideo's own non-VISCA control port (DVIP). Not a VISCA path — PAIO
#: cannot drive a camera through it — but a camera answering here and not on
#: 52381 is almost certainly a PTC-150/150T, which is worth telling the user.
DVIP_PORT = 5002

# ─── Known Device Signatures ─────────────────────────────────────────
DEVICE_PROBES = {
    'behringer': {
        'name': 'Behringer X32/M32',
        'port': 10023,
        'protocol': 'udp',
        'probe_data': b'/info\x00\x00\x00\x00,\x00\x00\x00',  # OSC /info query
        'timeout': 0.5,
    },
    'yamaha': {
        'name': 'Yamaha QL/CL/TF',
        'port': 49280,
        'protocol': 'udp',
        'probe_data': b'/info\x00\x00\x00\x00,\x00\x00\x00',  # OSC /info query
        'timeout': 0.5,
    },
    'allenheath': {
        'name': 'Allen & Heath SQ',
        'port': 51325,
        'protocol': 'tcp',
        'probe_data': None,  # TCP connect-only check
        'timeout': 0.5,
    },
    'visca': {
        'name': 'PTZ Camera (VISCA)',
        'port': 52381,
        'protocol': 'udp',
        'probe_data': VISCA_VERSION_INQUIRY,  # CAM_VersionInq — UDP only
        'timeout': 0.5,
    },
    'atem': {
        'name': 'ATEM Switcher',
        'port': 9910,
        'protocol': 'tcp',
        'probe_data': None,  # TCP connect-only check
        'timeout': 0.5,
    },
}

# ─── Public API ───────────────────────────────────────────────────────

def get_network_interfaces() -> List[Dict[str, Any]]:
    """List all network interfaces with their IPv4 addresses.

    Returns a list of dicts like:
        [
            {
                'name': 'en0',
                'display_name': 'en0 - 192.168.1.100',
                'addresses': ['192.168.1.100'],
                'is_up': True,
                'is_loopback': False,
            },
            ...
        ]

    Filters out loopback and link-local addresses. Prioritises interfaces
    that have a default-route-reachable address.
    """
    try:
        import psutil
    except ImportError:
        print("  ⚠️  psutil not installed — network interface list unavailable", flush=True)
        print("     Install with: pip install psutil", flush=True)
        return []

    interfaces = []
    stats = psutil.net_if_stats()  # {name: snicstats}
    addrs = psutil.net_if_addrs()  # {name: [snicaddr]}

    # Determine the "default" IP so we can mark it
    default_ip = None
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(1)
        s.connect(('8.8.8.8', 80))
        default_ip = s.getsockname()[0]
        s.close()
    except Exception:
        pass

    for iface_name, addr_list in addrs.items():
        stat = stats.get(iface_name)
        is_up = stat.isup if stat else False

        ipv4_addrs = []
        for addr in addr_list:
            # AF_INET = IPv4
            if addr.family == socket.AF_INET:
                ip = addr.address
                # Skip loopback and link-local
                if ip.startswith('127.') or ip.startswith('169.254.'):
                    continue
                ipv4_addrs.append(ip)

        if not ipv4_addrs:
            continue

        is_default = default_ip in ipv4_addrs if default_ip else False
        display = f"{iface_name} — {', '.join(ipv4_addrs)}"
        if is_default:
            display += ' (default)'

        interfaces.append({
            'name': iface_name,
            'display_name': display,
            'addresses': ipv4_addrs,
            'is_up': is_up,
            'is_loopback': False,
            'is_default': is_default,
        })

    # Sort: default first, then up interfaces, then by name
    interfaces.sort(key=lambda x: (not x['is_default'], not x['is_up'], x['name']))
    return interfaces


def get_local_subnet() -> Optional[str]:
    """Auto-detect the most likely LAN subnet by finding the default route interface.

    Returns a CIDR string like '192.168.1.0/24' or None if detection fails.
    """
    try:
        # Connect to a public address (no data sent) to find the local IP
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(1)
        s.connect(('8.8.8.8', 80))
        local_ip = s.getsockname()[0]
        s.close()

        # Assume /24 subnet (most common for home/church networks)
        network = ipaddress.IPv4Network(f"{local_ip}/24", strict=False)
        return str(network)
    except Exception:
        return None


def scan_network(subnet: str = None, device_types: List[str] = None,
                 max_workers: int = 50, timeout: float = 0.5,
                 source_ip: str = None) -> Dict[str, Any]:
    """Scan the local network for production devices.

    Args:
        subnet: CIDR notation (e.g., '192.168.1.0/24'). Auto-detected if None.
        device_types: List of device types to scan for (keys from DEVICE_PROBES).
                     Scans for all types if None.
        max_workers: Max concurrent probe threads.
        timeout: Per-probe timeout in seconds.
        source_ip: Local IP to bind sockets to (multi-NIC setups).

    Returns:
        {
            'subnet': '192.168.1.0/24',
            'devices': [
                {'ip': '192.168.1.50', 'port': 10023, 'device_type': 'behringer',
                 'device_name': 'Behringer X32/M32', 'response_time_ms': 12},
                ...
            ],
            'scan_time_ms': 3200,
            'hosts_scanned': 254,
        }
    """
    if not subnet:
        subnet = get_local_subnet()
        if not subnet:
            return {
                'subnet': None,
                'devices': [],
                'scan_time_ms': 0,
                'hosts_scanned': 0,
                'error': 'Could not detect local subnet',
            }

    # Determine which device types to probe
    if device_types:
        probes = {k: v for k, v in DEVICE_PROBES.items() if k in device_types}
    else:
        probes = DEVICE_PROBES

    # Build list of (ip, device_type) pairs to probe
    try:
        network = ipaddress.IPv4Network(subnet, strict=False)
    except ValueError as e:
        return {
            'subnet': subnet,
            'devices': [],
            'scan_time_ms': 0,
            'hosts_scanned': 0,
            'error': f'Invalid subnet: {e}',
        }

    hosts = [str(ip) for ip in network.hosts()]
    tasks = []
    for ip in hosts:
        for dev_type, probe_cfg in probes.items():
            tasks.append((ip, dev_type, probe_cfg))

    # Scan in parallel
    start_time = time.time()
    found_devices = []

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {}
        for ip, dev_type, probe_cfg in tasks:
            future = executor.submit(
                _probe_device,
                ip,
                probe_cfg['port'],
                probe_cfg['protocol'],
                probe_cfg.get('probe_data'),
                timeout or probe_cfg.get('timeout', 0.5),
                source_ip,
            )
            futures[future] = (ip, dev_type, probe_cfg)

        for future in as_completed(futures):
            ip, dev_type, probe_cfg = futures[future]
            try:
                result = future.result()
                if result['reachable']:
                    found_devices.append({
                        'ip': ip,
                        'port': probe_cfg['port'],
                        'device_type': dev_type,
                        'device_name': probe_cfg['name'],
                        'response_time_ms': result['response_time_ms'],
                    })
            except Exception:
                pass

    scan_time = round((time.time() - start_time) * 1000)

    # Sort by IP then device type
    found_devices.sort(key=lambda d: (
        [int(x) for x in d['ip'].split('.')],
        d['device_type']
    ))

    return {
        'subnet': subnet,
        'devices': found_devices,
        'scan_time_ms': scan_time,
        'hosts_scanned': len(hosts),
    }


def test_device(ip: str, port: int = None, device_type: str = None,
                timeout: float = 1.0, source_ip: str = None) -> Dict[str, Any]:
    """Test connectivity to a single device.

    Args:
        ip: Device IP address.
        port: Port to test. If None, inferred from device_type.
        device_type: One of the DEVICE_PROBES keys (e.g., 'behringer').
        timeout: Connection timeout in seconds.
        source_ip: Local IP to bind sockets to (multi-NIC setups).

    Returns:
        {
            'ip': '192.168.1.50',
            'port': 10023,
            'device_type': 'behringer',
            'device_name': 'Behringer X32/M32',
            'reachable': True,
            'response_time_ms': 8,
        }
    """
    probe_cfg = DEVICE_PROBES.get(device_type, {})

    if port is None:
        port = probe_cfg.get('port')
        if port is None:
            return {
                'ip': ip,
                'port': None,
                'device_type': device_type,
                'device_name': probe_cfg.get('name', 'Unknown'),
                'reachable': False,
                'response_time_ms': -1,
                'error': 'No port specified and unknown device type',
            }

    protocol = probe_cfg.get('protocol', 'tcp')
    probe_data = probe_cfg.get('probe_data')

    result = _probe_device(ip, port, protocol, probe_data, timeout, source_ip=source_ip)

    return {
        'ip': ip,
        'port': port,
        'device_type': device_type or 'unknown',
        'device_name': probe_cfg.get('name', 'Unknown Device'),
        'reachable': result['reachable'],
        'response_time_ms': result['response_time_ms'],
    }


def probe_ptz_camera(ip: str, port: int = 52381, timeout: float = 0.5,
                     source_ip: str = None, check_dvip: bool = False) -> Dict[str, Any]:
    """Single-camera VISCA-over-IP reachability check.

    Answers the one question the camera dialog needs before the operator hits
    Connect: *is there a VISCA listener at this address?* A plain connect test
    cannot answer it — VISCA-over-IP is UDP — so this sends a real
    CAM_VersionInq and waits for a real reply.

    ``check_dvip`` additionally probes Datavideo's proprietary DVIP port on a
    miss. A camera that answers on 5002 but not on 52381 is a PTC-150-class
    unit: reachable, powered, on the right subnet, and permanently unusable
    over VISCA. Distinguishing that from "wrong IP" is the entire point —
    otherwise the operator retypes an address that was correct all along.

    Returns::

        {'ip', 'port', 'reachable', 'response_time_ms', 'dvip_reachable'}

    ``dvip_reachable`` is None when the DVIP probe wasn't requested or wasn't
    needed (i.e. VISCA answered).
    """
    result = _probe_udp(ip, port, VISCA_VERSION_INQUIRY, timeout, source_ip=source_ip)

    dvip_reachable = None
    if check_dvip and not result['reachable']:
        # Shorter budget — this is a refinement of an answer we already have.
        dvip = _probe_tcp(ip, DVIP_PORT, min(timeout, 0.4), source_ip=source_ip)
        dvip_reachable = bool(dvip['reachable'])

    return {
        'ip': ip,
        'port': port,
        'reachable': result['reachable'],
        'response_time_ms': result['response_time_ms'],
        'dvip_reachable': dvip_reachable,
    }


# ─── Internal Helpers ─────────────────────────────────────────────────

def _probe_device(ip: str, port: int, protocol: str, probe_data: bytes = None,
                  timeout: float = 0.5, source_ip: str = None) -> Dict[str, Any]:
    """Probe a single IP:port to see if a device is listening.

    For TCP: attempts a connect().
    For UDP: sends a probe packet and waits for any response.
    """
    start = time.time()

    try:
        if protocol == 'tcp':
            return _probe_tcp(ip, port, timeout, source_ip=source_ip)
        elif protocol == 'udp':
            return _probe_udp(ip, port, probe_data, timeout, source_ip=source_ip)
        else:
            return {'reachable': False, 'response_time_ms': -1}
    except Exception:
        return {'reachable': False, 'response_time_ms': -1}


def _probe_tcp(ip: str, port: int, timeout: float, source_ip: str = None) -> Dict[str, Any]:
    """TCP connect probe — device is reachable if connect() succeeds."""
    start = time.time()
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    if source_ip:
        s.bind((source_ip, 0))

    try:
        s.connect((ip, port))
        elapsed = round((time.time() - start) * 1000)
        s.close()
        return {'reachable': True, 'response_time_ms': elapsed}
    except (socket.timeout, ConnectionRefusedError, OSError):
        return {'reachable': False, 'response_time_ms': -1}
    finally:
        try:
            s.close()
        except Exception:
            pass


def _probe_udp(ip: str, port: int, probe_data: bytes = None,
               timeout: float = 0.5, source_ip: str = None) -> Dict[str, Any]:
    """UDP probe — send a packet and see if we get any response.

    For OSC devices (Behringer, Yamaha) we send an /info query; for VISCA
    cameras, a CAM_VersionInq. If the device responds within timeout, it's
    alive. An empty datagram is only a last resort — most devices ignore it.
    """
    start = time.time()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    if source_ip:
        s.bind((source_ip, 0))

    try:
        if probe_data:
            s.sendto(probe_data, (ip, port))
        else:
            # Send an empty packet as a ping
            s.sendto(b'\x00', (ip, port))

        # Wait for any response
        try:
            data, addr = s.recvfrom(1024)
            elapsed = round((time.time() - start) * 1000)
            return {'reachable': True, 'response_time_ms': elapsed}
        except socket.timeout:
            return {'reachable': False, 'response_time_ms': -1}
    except OSError:
        return {'reachable': False, 'response_time_ms': -1}
    finally:
        try:
            s.close()
        except Exception:
            pass
