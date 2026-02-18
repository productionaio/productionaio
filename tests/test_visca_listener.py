#!/usr/bin/env python3
"""
VISCA UDP Listener - Listens for VISCA-over-IP commands
Use this to verify VISCA commands are being sent correctly
"""

import socket
import sys

def hex_dump(data):
    """Convert bytes to hex string for display"""
    return ' '.join(f'{b:02X}' for b in data)

def main():
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    else:
        port = 52381
    
    print(f"📹 VISCA Listener listening on port {port}")
    print(f"   Configure your camera IP as 127.0.0.1:{port} to test")
    print(f"   Press Ctrl+C to stop\n")
    
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(("127.0.0.1", port))
    
    try:
        while True:
            data, addr = sock.recvfrom(1024)
            print(f"📹 VISCA Command from {addr[0]}:{addr[1]}")
            print(f"   Hex: {hex_dump(data)}")
            print(f"   Length: {len(data)} bytes")
            print()
    except KeyboardInterrupt:
        print("\n👋 VISCA Listener stopped")
    finally:
        sock.close()

if __name__ == "__main__":
    main()
