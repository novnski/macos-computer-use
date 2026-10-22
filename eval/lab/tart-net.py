"""Runs a Tart VM headless on gvproxy's userspace network, so a kill-switch VPN
(includeAllNetworks) cannot block it: the guest's frames go over a datagram socket to gvproxy,
whose connections out are ordinary host sockets (through the VPN like any app), and the guest's
SSH is forwarded to 127.0.0.1:<ssh port>.
Usage: python3 -I tart-net.py <tart vm> <ssh port> [tart run args...]   (runs until the VM stops)
State: ~/Library/Caches/mcu-vm/<vm>/ (sockets, gvproxy.log, tart.log)."""
import json, os, signal, socket, subprocess, sys, time

vm, ssh_port, extra = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
if vm not in ["mcu-macos-14", "mcu-macos-15", "mcu-macos-26", "mcu-macos-27"]:
    sys.exit("Only canonical version VMs are allowed; no per-suite copies")
inventory = json.loads(subprocess.check_output(["tart", "list", "--format", "json"]))
if any(row["State"] == "running" for row in inventory):
    sys.exit("Stop the running VM before starting benchmark networking")
state = os.path.expanduser(f"~/Library/Caches/mcu-vm/{vm}")
os.makedirs(state, exist_ok=True)
gv_sock, vm_sock, api_sock = f"{state}/gv.sock", f"{state}/vm.sock", f"{state}/api.sock"
for path in (gv_sock, vm_sock, api_sock):
    if os.path.exists(path):
        os.unlink(path)
# Each VM has its own gvproxy and network, with a static lease for this VM's own MAC: two lab VMs
# may not share a MAC (Tart then gives one a new address, which would miss a fixed lease).
tart_home = os.environ.get("TART_HOME", os.path.expanduser("~/.tart"))
mac = json.load(open(f"{tart_home}/vms/{vm}/config.json"))["macAddress"]
config = f"{state}/gvproxy.yaml"
with open(config, "w") as out:
    out.write(f"""log-level: info
listen:
  - unix://{api_sock}
interfaces:
  vfkit: unixgram://{gv_sock}
stack:
  mtu: 1500
  subnet: 192.168.127.0/24
  gatewayIP: 192.168.127.1
  deviceIP: 192.168.127.2
  hostIP: 192.168.127.254
  gatewayMacAddress: 5a:94:ef:e4:0c:dd
  forwards:
    127.0.0.1:{ssh_port}: 192.168.127.2:22
  nat:
    192.168.127.254: 127.0.0.1
  gatewayVirtualIPs:
    - 192.168.127.254
  dhcpStaticLeases:
    192.168.127.2: {mac}
""")
gvproxy = subprocess.Popen(
    [os.path.expanduser("~/.local/bin/gvproxy"), "-config", config],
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
    ["tart", "run", vm, "--no-graphics", "--no-clipboard", "--net-fd=3", *extra],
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
