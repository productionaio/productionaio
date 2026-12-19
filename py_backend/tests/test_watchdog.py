"""The parent watchdog must take the whole backend down when the shell dies.

It used to call sys.exit() from its daemon thread, which only ends that
thread: quitting the app left paio-backend running on 5555/8080. This runs
main.py's real watchdog code (sliced out by its markers) in a child process
whose parent we kill, and asserts the child process itself goes away.
"""
import os
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

MAIN = os.path.join(os.path.dirname(__file__), '..', 'main.py')
START = '# ── Parent-process watchdog'
END = '_watchdog_thread.start()'


def _watchdog_source():
    with open(MAIN, encoding='utf-8') as f:
        src = f.read()
    a, b = src.index(START), src.index(END)
    assert src.count(START) == 1 and src.count(END) == 1
    return src[a:b + len(END)]


@unittest.skipIf(sys.platform == 'win32', 'POSIX reparenting path')
class WatchdogTest(unittest.TestCase):
    def test_backend_exits_when_parent_dies(self):
        with tempfile.TemporaryDirectory() as d:
            child_py = os.path.join(d, 'child.py')
            pidfile = os.path.join(d, 'child.pid')
            with open(child_py, 'w', encoding='utf-8') as f:
                f.write(textwrap.dedent('''\
                    import os, sys, threading, time
                    _shutdown_event = threading.Event()
                    def _atexit_cleanup():
                        pass
                    '''))
                f.write(_watchdog_source().replace(
                    '_WATCHDOG_FORCE_EXIT_AFTER = 5.0',
                    '_WATCHDOG_FORCE_EXIT_AFTER = 0.5'))
                # Stand-in for the ZMQ loop: a main thread stuck in dispatch,
                # which never looks at _shutdown_event.
                f.write(f'\nopen({pidfile!r}, "w").write(str(os.getpid()))\n'
                        'while True:\n    time.sleep(1)\n')
            # The intermediate parent spawns the backend, then dies.
            parent = subprocess.Popen(
                [sys.executable, '-c',
                 'import subprocess, sys, time\n'
                 f'subprocess.Popen([sys.executable, {child_py!r}],'
                 ' stdout=subprocess.PIPE, stderr=subprocess.STDOUT)\n'
                 'time.sleep(60)'])
            try:
                deadline = time.time() + 10
                while not os.path.exists(pidfile) and time.time() < deadline:
                    time.sleep(0.05)
                time.sleep(0.2)
                child_pid = int(open(pidfile).read())
            finally:
                parent.kill()
                parent.wait()
            deadline = time.time() + 10
            alive = True
            while time.time() < deadline:
                try:
                    os.kill(child_pid, 0)
                except ProcessLookupError:
                    alive = False
                    break
                time.sleep(0.1)
            if alive:
                os.kill(child_pid, 9)
            self.assertFalse(alive, 'backend kept running after its parent died')


if __name__ == '__main__':
    unittest.main()
