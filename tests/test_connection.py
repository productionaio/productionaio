#!/usr/bin/env python3
"""
Test script to verify Python backend is working
Sends test commands directly to the ZMQ socket
"""

import zmq
import json
import time

def test_backend():
    print("🧪 Testing Python Backend Connection...\n")
    
    # Connect to backend
    context = zmq.Context()
    socket = context.socket(zmq.REQ)
    socket.connect("tcp://127.0.0.1:5555")
    
    print("✅ Connected to backend\n")
    
    # Test 1: Load Profiles
    print("Test 1: Loading profiles...")
    socket.send_string(json.dumps({
        "type": "LOAD_PROFILES",
        "data": {}
    }))
    response = json.loads(socket.recv_string())
    print(f"   Response: {response}\n")
    
    # Test 2: Save Profile
    print("Test 2: Saving test profile...")
    socket.send_string(json.dumps({
        "type": "SAVE_PROFILE",
        "data": {
            "profile": {
                "name": "Test Church",
                "cameras": [
                    {"id": "cam1", "ip": "127.0.0.1", "port": 52381}
                ]
            }
        }
    }))
    response = json.loads(socket.recv_string())
    print(f"   Response: {response}\n")

    # Test 3: Connect to Church
    print("Test 3: Connecting to church...")
    socket.send_string(json.dumps({
        "type": "CONNECT_CHURCH",
        "data": {
            "name": "Test Church",
            "cameras": [
                {"id": "cam1", "ip": "127.0.0.1", "port": 52381}
            ]
        }
    }))
    response = json.loads(socket.recv_string())
    print(f"   Response: {response}\n")

    # Test 4: PTZ Move
    print("Test 4: Sending PTZ move command...")
    socket.send_string(json.dumps({
        "type": "PTZ_MOVE",
        "data": {
            "camera_id": "cam1",
            "direction": "left",
            "speed": 5
        }
    }))
    response = json.loads(socket.recv_string())
    print(f"   Response: {response}\n")
    
    # Test 5: Disconnect
    print("Test 5: Disconnecting...")
    socket.send_string(json.dumps({
        "type": "DISCONNECT_CHURCH",
        "data": {}
    }))
    response = json.loads(socket.recv_string())
    print(f"   Response: {response}\n")
    
    socket.close()
    context.term()
    
    print("✅ All tests completed!")

if __name__ == "__main__":
    try:
        test_backend()
    except zmq.error.ZMQError as e:
        print(f"❌ Error: Backend not running. Start the app with 'npm start' first.")
        print(f"   Details: {e}")
    except Exception as e:
        print(f"❌ Error: {e}")
