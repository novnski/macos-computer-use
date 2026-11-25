//! Verify the signed candidate through its CLI, scripting helper, public catalog, and MCP wire.
//! Fail on missing package evidence, incomplete native catalogs, or an executable JavaScript route.
use std::{
    collections::BTreeSet,
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::Shutdown,
    os::fd::OwnedFd,
    os::unix::{
        fs::{OpenOptionsExt, PermissionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

const HELPER: &str =
    "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts";
const MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";
const REMOVED: [&str; 4] = ["js", "js_reset", "mcu_rust_js", "mcu_rust_js_reset"];

fn checked(command: &mut Command) -> Result<Output> {
    let result = command
        .output()
        .with_context(|| format!("starting {command:?}"))?;
    ensure!(
        result.status.success(),
        "{command:?} exited {}: {}",
        result.status,
        String::from_utf8_lossy(&result.stderr).trim()
    );
    Ok(result)
}

fn package(app: &Path, evidence: &mut Vec<Value>) -> Result<Value> {
    let manifest: Value = serde_json::from_slice(&fs::read(app.join(MANIFEST))?)?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
        "missing Rust build identity"
    );
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app),
    )?;
    crate::inventory::verify(app, &manifest["resources"], true)?;
    let declared: BTreeSet<&str> = manifest["products"]
        .as_array()
        .context("missing products")?
        .iter()
        .map(|v| v["path"].as_str().context("missing product path"))
        .collect::<Result<_>>()?;
    let required = [
        "Contents/MacOS/macos-computer-use-worker",
        "Contents/MacOS/mcu",
        "Contents/MacOS/mcu-server",
        "Contents/MacOS/mcu-gateway",
        "Contents/MacOS/mcu-substitution-guard",
        HELPER,
    ];
    ensure!(
        declared == BTreeSet::from(required),
        "unexpected manifest products: {declared:?}"
    );
    let mut inspected = BTreeSet::new();
    for row in manifest["resources"]
        .as_array()
        .context("missing resources")?
    {
        let name = row["path"].as_str().context("missing resource path")?;
        let lower = name.to_ascii_lowercase();
        let plain = lower.strip_suffix(".map").unwrap_or(&lower);
        ensure!(
            !plain.rsplit_once('.').is_some_and(|(_, s)| matches!(
                s,
                "js" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "jsx"
            )) && !lower.contains("browser-host")
                && !lower.contains("/extension/"),
            "retired resource {name}"
        );
        let path = app.join(name);
        let mut magic = [0u8; 4];
        let mut file = fs::File::open(&path)?;
        if let Err(error) = file.read_exact(&mut magic) {
            if error.kind() == std::io::ErrorKind::UnexpectedEof {
                continue;
            }
            return Err(error.into());
        }
        if !matches!(
            u32::from_be_bytes(magic),
            0xfeedface
                | 0xcefaedfe
                | 0xfeedfacf
                | 0xcffaedfe
                | 0xcafebabe
                | 0xbebafeca
                | 0xcafebabf
                | 0xbfbafeca
        ) {
            continue;
        }
        ensure!(declared.contains(name), "undeclared Mach-O {name}");
        let dylibs = checked(
            Command::new("/usr/bin/otool")
                .args(["-arch", "all", "-L"])
                .arg(&path),
        )?;
        let dylibs = String::from_utf8(dylibs.stdout)?;
        let linked: Vec<_> = dylibs
            .lines()
            .filter_map(|line| {
                line.trim()
                    .split_once(" (compatibility version")
                    .map(|(p, _)| p)
            })
            .collect();
        ensure!(
            !linked.is_empty(),
            "no dylib load commands inspected for {name}"
        );
        for library in &linked {
            let lower = library.to_ascii_lowercase();
            ensure!(
                !["javascriptcore", "quickjs", "libv8", "libnode", "mozjs"]
                    .iter()
                    .any(|marker| lower.contains(marker)),
                "JS engine dependency {library} in {name}"
            );
        }
        let symbols = checked(
            Command::new("/usr/bin/nm")
                .args(["-arch", "all"])
                .arg(&path),
        )?;
        let mut count = 0;
        for line in String::from_utf8_lossy(&symbols.stdout).lines() {
            let Some((_, symbol)) = line.trim_end().rsplit_once(' ') else {
                continue;
            };
            if symbol.ends_with(':') {
                continue;
            }
            ensure!(
                ![
                    "rquickjs",
                    "quickjs",
                    "_JS_NewRuntime",
                    "_JS_Eval",
                    "_JS_NewContext",
                    "_JS_ExecutePendingJob",
                    "_JSEvaluateScript"
                ]
                .iter()
                .any(|marker| symbol.contains(marker)),
                "JS engine symbol in {name}: {symbol}"
            );
            count += 1;
        }
        ensure!(count != 0, "nm returned no symbol rows for {name}");
        inspected.insert(name);
        evidence.push(
            json!({"check":"Mach-O","path":name,"linkedLibraries":linked,"symbolRows":count}),
        );
    }
    ensure!(
        inspected == declared,
        "Mach-O products differ from verified manifest {inspected:?}"
    );
    evidence.push(json!({"check":"signed package","buildId":manifest["buildId"],"resources":manifest["resources"].as_array().map(Vec::len),"machO":inspected.len()}));
    Ok(manifest)
}

fn names(catalog: &Value) -> Result<BTreeSet<&str>> {
    let rows = catalog["tools"].as_array().context("missing tools")?;
    let mut names = BTreeSet::new();
    for row in rows {
        let name = row["name"].as_str().context("missing tool name")?;
        ensure!(
            !REMOVED.contains(&name)
                && names.insert(name)
                && row["inputSchema"]["type"] == "object",
            "unexpected, duplicate or malformed tool {name}"
        );
    }
    Ok(names)
}

fn catalogs(server: &Path, evidence: &mut Vec<Value>) -> Result<()> {
    let core = BTreeSet::from([
        "turn_ended",
        "macos_list_apps",
        "macos_start_app",
        "macos_activate_app",
        "macos_observe",
        "macos_find",
        "macos_screenshot",
        "macos_zoom",
        "macos_click",
        "macos_type_text",
        "macos_press_key",
        "macos_scroll",
        "macos_drag",
        "macos_menu",
        "macos_wait",
        "macos_batch",
    ]);
    for (profile, count) in [("core", 16), ("full", 39)] {
        let result = checked(
            Command::new(server)
                .arg("--catalog")
                .env("MACOS_COMPUTER_USE_TOOL_PROFILE", profile),
        )?;
        let catalog: Value = serde_json::from_slice(&result.stdout)?;
        let tools = names(&catalog)?;
        ensure!(
            tools.len() == count && core.is_subset(&tools),
            "invalid {profile} catalog {tools:?}"
        );
        if profile == "full" {
            let script = catalog["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["name"] == "macos_script")
                .context("missing AppleScript tool")?;
            ensure!(
                script["inputSchema"]["properties"]["language"]["enum"] == json!(["applescript"]),
                "script schema still accepts alternate languages"
            );
        }
        evidence.push(json!({"check":"production catalog","profile":profile,"tools":tools}));
    }
    let retired = Command::new(server)
        .arg("--catalog")
        .env("MACOS_COMPUTER_USE_TOOL_PROFILE", "js-only")
        .output()?;
    let reason = String::from_utf8_lossy(&retired.stderr);
    ensure!(
        retired.status.code() == Some(78)
            && retired.stdout.is_empty()
            && reason.contains("js-only")
            && reason.to_lowercase().contains("removed"),
        "unexpected js-only catalog result: {reason}"
    );
    evidence.push(json!({"check":"retired profile","exit":78,"diagnostic":reason.trim()}));
    Ok(())
}

struct Mcp {
    child: Child,
    io: BufReader<UnixStream>,
    id: u32,
}
impl Mcp {
    fn start(binary: &Path) -> Result<Self> {
        let (client, endpoint) = UnixStream::pair()?;
        client.set_write_timeout(Some(Duration::from_secs(5)))?;
        let input = OwnedFd::from(endpoint.try_clone()?);
        let output = OwnedFd::from(endpoint);
        let child = Command::new(binary)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env("MACOS_COMPUTER_USE_TOOL_PROFILE", "full")
            .env_remove("MACOS_COMPUTER_USE_ENGINE_SOCKET")
            .stdin(Stdio::from(input))
            .stdout(Stdio::from(output))
            .spawn()?;
        Ok(Self {
            child,
            io: BufReader::new(client),
            id: 0,
        })
    }
    fn send(&mut self, message: Value) -> Result<()> {
        let stream = self.io.get_mut();
        serde_json::to_writer(&mut *stream, &message)?;
        stream.write_all(b"\n")?;
        Ok(())
    }
    fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))?;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .context("MCP response timeout")?;
            self.io.get_ref().set_read_timeout(Some(remaining))?;
            let mut line = Vec::new();
            (&mut self.io)
                .take(2 * 1024 * 1024)
                .read_until(b'\n', &mut line)?;
            ensure!(
                line.last() == Some(&b'\n'),
                "{method}: missing or oversized reply"
            );
            let row: Value = serde_json::from_slice(&line)?;
            if row["id"] == self.id {
                return Ok(row);
            }
            ensure!(
                row["id"].is_null() && row["method"].is_string(),
                "unexpected MCP frame while waiting for {method}"
            );
        }
    }
    fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        self.request("tools/call", json!({"name":name,"arguments":args}))
    }
    fn close(&mut self) -> Result<()> {
        self.io.get_mut().shutdown(Shutdown::Write)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(exit) = self.child.try_wait()? {
                ensure!(exit.success(), "MCP server exit {exit}");
                return Ok(());
            }
            ensure!(Instant::now() < deadline, "MCP server did not stop");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn tool_payload(reply: &Value) -> Result<Value> {
    if let Some(payload) = reply.pointer("/result/structuredContent") {
        return Ok(payload.clone());
    }
    let text = reply
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .with_context(|| format!("missing tool content: {reply}"))?;
    Ok(serde_json::from_str(text)?)
}

fn protocol(server: &Path, evidence: &mut Vec<Value>) -> Result<()> {
    let mut peer = Mcp::start(server)?;
    let initialize=peer.request("initialize",json!({"protocolVersion":"2025-11-25","clientInfo":{"name":"native-distribution","version":"1"},"capabilities":{}}))?;
    let init = &initialize["result"];
    ensure!(
        init["serverInfo"]["name"] == "macos-computer-use"
            && init["protocolVersion"].is_string()
            && init["capabilities"]["tools"].is_object(),
        "invalid MCP initialize {init}"
    );
    evidence.push(json!({"check":"initialize","protocol":init["protocolVersion"],"server":init["serverInfo"]}));
    peer.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
    let list = peer.request("tools/list", json!({}))?;
    let probe = names(&list["result"])?;
    ensure!(
        probe.contains("mcu_migration_status")
            && probe.contains("mcu_rust_observe")
            && probe.contains("mcu_rust_screenshot"),
        "missing native probe tools"
    );
    evidence.push(json!({"check":"MCP migration probe catalog","tools":probe}));
    for name in REMOVED {
        let args = if name.ends_with("reset") {
            json!({})
        } else {
            json!({"code":"31 + 47"})
        };
        let reply = peer.tool(name, args)?;
        let error = &reply["error"];
        let message = error["message"].as_str().unwrap_or("").to_lowercase();
        ensure!(
            reply.get("result").is_none()
                && error["code"] == -32602
                && (message.contains("tool not found") || message.contains("unknown tool")),
            "{name} did not refuse as an unknown tool: {reply}"
        );
        evidence.push(json!({"check":"removed MCP tool","name":name,"error":error}));
    }
    let jxa = peer.tool(
        "macos_script",
        json!({"app":"com.apple.finder","language":"javascript","script":"31 + 47"}),
    )?;
    let failure = tool_payload(&jxa)?;
    ensure!(
        jxa["result"]["isError"] == true
            && failure["ok"] == false
            && failure["error"]["code"] == "invalid_input"
            && failure["error"]["message"]
                .as_str()
                .is_some_and(|m| m.contains("language")),
        "JXA must fail language validation: {jxa}"
    );
    evidence.push(json!({"check":"JXA schema refusal","error":failure["error"]}));
    let reply = peer.tool("macos_list_apps", json!({"includeBackground":true}))?;
    let result = tool_payload(&reply)?;
    ensure!(
        result["ok"] == true && reply["result"]["isError"] != true,
        "native app list failed: {}",
        result["error"]
    );
    let rows = result["data"]["apps"]
        .as_array()
        .context("missing native app rows")?;
    ensure!(
        rows.iter().any(|r| r["pid"].as_i64().is_some_and(|p| p > 0)
            && r["name"].as_str().is_some_and(|n| !n.is_empty())
            && r["isRunning"] == true),
        "no running native app metadata"
    );
    evidence.push(json!({"check":"public app inventory over MCP","runningRows":rows.len()}));
    let status = tool_payload(&peer.tool("mcu_migration_status", json!({}))?)?;
    ensure!(
        status["runtime"] == "rust" && status["legacyFallbacks"] == 0,
        "invalid native status: {status}"
    );
    evidence.push(json!({"check":"embedded native status","response":status}));
    peer.close()
}

fn scenarios(root: &Path, evidence: &mut Vec<Value>) -> Result<()> {
    let app = env::var_os("MACOS_COMPUTER_USE_APP_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("build/macOS Computer Use Worker.app"))
        .canonicalize()?;
    let manifest = package(&app, evidence)?;
    let cli = app.join("Contents/MacOS/mcu");
    let out = checked(
        Command::new(&cli)
            .args(["version", "--json"])
            .env("MACOS_COMPUTER_USE_WORKER_APP", &app),
    )?;
    let version: Value = serde_json::from_slice(&out.stdout)?;
    let data = &version["data"];
    ensure!(
        version["ok"] == true
            && data["runtime"] == "rust"
            && data["layout"] == "bundle"
            && data["executable"] == json!(cli)
            && data["sourceBuildId"] == manifest["buildId"]
            && data["buildId"]
                == crate::provenance::sha256(&fs::read(
                    app.join("Contents/MacOS/macos-computer-use-worker")
                )?),
        "CLI version is not this candidate {version}"
    );
    evidence.push(json!({"check":"packaged CLI","identity":data}));
    let temp = tempfile::tempdir()?;
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700))?;
    let mut input = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(temp.path().join("request.json"))?;
    serde_json::to_writer(
        &mut input,
        &json!({"targetPid":std::process::id(),"targetName":"native verification","language":"JavaScript","source":"31 + 47"}),
    )?;
    drop(input);
    let helper = Command::new(app.join(HELPER))
        .arg("--request")
        .arg(temp.path())
        .output()?;
    ensure!(
        helper.status.code() == Some(65) && fs::read_dir(temp.path())?.count() == 1,
        "scripting helper accepted JXA or began execution: {}",
        helper.status
    );
    evidence.push(json!({"check":"direct JXA helper refusal","exit":65,"createdFiles":0}));
    let server = app.join("Contents/MacOS/mcu-server");
    catalogs(&server, evidence)?;
    protocol(&server, evidence)
}

pub fn run(root: &Path, artifact: &Path) -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && checked(Command::new("/usr/sbin/sysctl").args(["-n", "kern.hv_vmm_present"]))?
                .stdout
                .trim_ascii()
                == b"1",
        "verify-native is guest-only"
    );
    // The Tart Guest Agent does not supply a controlling terminal for a job-control supervisor.
    // Keep the deadline in the verifier; dropping the sender disarms it on normal return.
    let (_watchdog, done) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if matches!(
            done.recv_timeout(Duration::from_secs(180)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ) {
            eprintln!("verify-native exceeded its 180-second guest deadline");
            std::process::exit(124);
        }
    });
    let artifact = root.join(artifact);
    let directory = artifact.parent().context("expected evidence file")?;
    fs::create_dir_all(directory)?;
    let mut checks = Vec::new();
    let result = scenarios(root, &mut checks);
    let receipt = json!({"suite":"native-distribution","outcome":if result.is_ok(){"passed"}else{"failed"},"failure":result.as_ref().err().map(|e|format!("{e:#}")),"checks":checks});
    let file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer_pretty(file.as_file(), &receipt)?;
    file.persist(&artifact)?;
    result
}
