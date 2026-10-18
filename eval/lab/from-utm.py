"""Makes a Tart VM from a UTM (Apple backend) bundle as APFS clones, so it runs headless with
userspace networking (tart-net.py) instead of UTM's vmnet, which a kill-switch VPN blocks.
Usage: python3 -I tart-from-utm.py <bundle.utm> <tart vm name> [--cpus N] [--memory-gb N]"""
import base64, json, os, plistlib, subprocess, sys

bundle, name = sys.argv[1], sys.argv[2]
args = sys.argv[3:]
cpus = int(args[args.index("--cpus") + 1]) if "--cpus" in args else 6
memory = int(args[args.index("--memory-gb") + 1]) if "--memory-gb" in args else 8
config = plistlib.load(open(f"{bundle}/config.plist", "rb"))
assert config["Backend"] == "Apple" and config["System"]["Boot"]["OperatingSystem"] == "macOS"
platform = config["System"]["MacPlatform"]
drive = config["Drive"][0]["ImageName"]
display = config["Display"][0]
target = os.path.expanduser(f"~/.tart/vms/{name}")
if os.path.exists(target):
    sys.exit(f"{target} exists; delete it with tart delete {name} first")
os.makedirs(target)
subprocess.run(["cp", "-c", f"{bundle}/Data/{drive}", f"{target}/disk.img"], check=True)
subprocess.run(["cp", "-c", f"{bundle}/Data/{platform['AuxiliaryStoragePath']}", f"{target}/nvram.bin"], check=True)
json.dump({
    "version": 1, "os": "darwin", "arch": "arm64", "diskFormat": "raw",
    "cpuCount": cpus, "cpuCountMin": 2,
    "memorySize": memory << 30, "memorySizeMin": 4 << 30,
    "display": {"width": display["WidthPixels"], "height": display["HeightPixels"]},
    "hardwareModel": base64.b64encode(platform["HardwareModel"]).decode(),
    "ecid": base64.b64encode(platform["MachineIdentifier"]).decode(),
    # A MAC of its own (locally administered): tart-net.py gives this MAC gvproxy's static lease,
    # so the guest is always 192.168.127.2 on its own network.
    "macAddress": "5a:94:ef:" + ":".join(f"{b:02x}" for b in os.urandom(3)),
}, open(f"{target}/config.json", "w"), indent=2)
print(f"{name}: {target}")
