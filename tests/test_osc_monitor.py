#!/usr/bin/env python3
"""
OSC Monitor - Listens for OSC messages and displays them
Use this to verify OSC commands are being sent correctly
"""

from pythonosc import dispatcher
from pythonosc import osc_server
import sys

def print_osc_handler(address, *args):
    """Print received OSC messages"""
    print(f"📡 OSC Message received:")
    print(f"   Address: {address}")
    print(f"   Arguments: {args}")
    print()

def main():
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    else:
        port = 9000
    
    print(f"🎧 OSC Monitor listening on port {port}")
    print(f"   Configure your mixer IP as 127.0.0.1:{port} to test")
    print(f"   Press Ctrl+C to stop\n")
    
    dispatcher_obj = dispatcher.Dispatcher()
    dispatcher_obj.map("/*", print_osc_handler)  # Listen to all addresses
    
    server = osc_server.ThreadingOSCUDPServer(("127.0.0.1", port), dispatcher_obj)
    
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n👋 OSC Monitor stopped")

if __name__ == "__main__":
    main()
