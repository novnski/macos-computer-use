"""Runs a Tart VM headless on gvproxy's userspace network, so a kill-switch VPN
(includeAllNetworks) cannot block it: the guest's frames go over a datagram socket to gvproxy,
whose connections out are ordinary host sockets (through the VPN like any app), and the guest's
SSH is forwarded to 127.0.0.1:<ssh port>.
Usage: python3 -I tart-net.py <tart vm> <ssh port> [tart run args...]   (runs until the VM stops)
State: ~/Library/Caches/mcu-vm/<vm>/ (sockets, gvproxy.log, tart.log)."""
import os, signal, socket, subprocess, sys, time

vm, ssh_port, extra = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
state = os.path.expanduser(f"~/Library/Caches/mcu-vm/{vm}")
os.makedirs(state, exist_ok=True)
gv_sock, vm_sock, api_sock = f"{state}/gv.sock", f"{state}/vm.sock", f"{state}/api.sock"
for path in (gv_sock, vm_sock, api_sock):
    if os.path.exists(path):
        os.unlink(path)
gvproxy = subprocess.Popen(
    [os.path.expanduser("~/.local/bin/gvproxy"), "-listen-vfkit", f"unixgram://{gv_sock}",
     "-listen", f"unix://{api_sock}", "-ssh-port", str(ssh_port), "-mtu", "1500"],
    stdout=open(f"{state}/gvproxy.log", "w"), stderr=subprocess.STDOUT)
for _ in range(100):
    if os.path.exists(gv_sock):
        break
    time.sleep(0.05)
else:
    gvproxy.kill(); sys.exit("gvproxy did not create its socket")
sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
sock.bind(vm_sock)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1 << 20)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
sock.connect(gv_sock)
sock.send(b"VFKT")  # vfkit's greeting: gvproxy learns the VM side's address from it
fd = sock.fileno()
tart = subprocess.Popen(
    ["tart", "run", vm, "--no-graphics", "--net-fd=3", *extra],
    pass_fds=(3,), preexec_fn=lambda: os.dup2(fd, 3),
    stdout=open(f"{state}/tart.log", "w"), stderr=subprocess.STDOUT)
open(f"{state}/pids", "w").write(f"{os.getpid()} {tart.pid} {gvproxy.pid}\n")
def stop(*_):
    tart.terminate()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
code = tart.wait()
gvproxy.terminate()
gvproxy.wait(10)
sys.exit(code)
