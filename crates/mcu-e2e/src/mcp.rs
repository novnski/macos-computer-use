//! Bounded stdio MCP peer for native guest verification.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, ErrorKind, Write},
    net::Shutdown,
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

fn time_left(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
        .context("MCP request timeout")
}

const DEFAULT_REPLY_LIMIT: usize = 2 * 1024 * 1024;
/// The stdio frame bound of the JavaScript SDK client (2.3.1) that the frozen suites used.
pub const SDK_REPLY_LIMIT: usize = 10 * 1024 * 1024;

pub struct Mcp {
    child: Child,
    io: BufReader<UnixStream>,
    id: u32,
    timeout: Duration,
    write_timeout: Duration,
    reply_limit: usize,
}
impl Mcp {
    pub fn spawn(command: &mut Command) -> Result<Self> {
        let (client, endpoint) = UnixStream::pair()?;
        client.set_write_timeout(Some(Duration::from_secs(5)))?;
        let input = OwnedFd::from(endpoint.try_clone()?);
        let output = OwnedFd::from(endpoint);
        let child = command
            .stdin(Stdio::from(input))
            .stdout(Stdio::from(output))
            .spawn()?;
        Ok(Self {
            child,
            io: BufReader::new(client),
            id: 0,
            timeout: Duration::from_secs(20),
            write_timeout: Duration::from_secs(5),
            reply_limit: DEFAULT_REPLY_LIMIT,
        })
    }
    /// A suite whose valid replies carry images may accept frames up to the frozen client's bound.
    pub fn set_reply_limit(&mut self, bytes: usize) -> Result<()> {
        ensure!(
            (1..=SDK_REPLY_LIMIT).contains(&bytes),
            "MCP reply limit must be between 1 and {SDK_REPLY_LIMIT} bytes"
        );
        self.reply_limit = bytes;
        Ok(())
    }
    pub fn set_request_timeout(&mut self, timeout: Duration) -> Result<()> {
        ensure!(!timeout.is_zero(), "MCP request timeout must be positive");
        self.timeout = timeout;
        self.write_timeout = timeout;
        Ok(())
    }

    pub fn send(&mut self, message: Value) -> Result<()> {
        self.send_until(message, Instant::now() + self.write_timeout)
    }

    fn send_until(&mut self, message: Value, deadline: Instant) -> Result<()> {
        let mut frame = serde_json::to_vec(&message)?;
        frame.push(b'\n');
        let stream = self.io.get_mut();
        let mut remaining = frame.as_slice();
        while !remaining.is_empty() {
            stream.set_write_timeout(Some(time_left(deadline)?))?;
            match stream.write(remaining) {
                Ok(0) => anyhow::bail!("MCP write closed"),
                Ok(n) => remaining = &remaining[n..],
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    fn frame(&mut self, method: &str, deadline: Instant) -> Result<Vec<u8>> {
        let mut line = Vec::new();
        loop {
            self.io
                .get_ref()
                .set_read_timeout(Some(time_left(deadline)?))?;
            let chunk = match self.io.fill_buf() {
                Ok(chunk) => chunk,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.into()),
            };
            ensure!(!chunk.is_empty(), "{method}: incomplete MCP reply");
            let newline = chunk.iter().position(|b| *b == b'\n');
            let count = newline.map_or(chunk.len(), |i| i + 1);
            ensure!(
                line.len() + count <= self.reply_limit,
                "{method}: oversized MCP reply"
            );
            line.extend_from_slice(&chunk[..count]);
            self.io.consume(count);
            if newline.is_some() {
                return Ok(line);
            }
        }
    }

    fn begin(&mut self, method: &str, params: Value, deadline: Instant) -> Result<u32> {
        self.id = self.id.checked_add(1).context("MCP request ID overflow")?;
        self.send_until(
            json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}),
            deadline.min(Instant::now() + self.write_timeout),
        )?;
        Ok(self.id)
    }
    fn response(&mut self, method: &str, deadline: Instant) -> Result<(u64, Value)> {
        loop {
            let row: Value = serde_json::from_slice(&self.frame(method, deadline)?)?;
            ensure!(
                row["jsonrpc"] == "2.0",
                "invalid JSON-RPC version for {method}"
            );
            if row.get("id").is_none() && row["method"].is_string() {
                continue;
            }
            let id = row["id"]
                .as_u64()
                .context("unexpected MCP frame without request ID")?;
            let success =
                row.get("result").is_some_and(Value::is_object) && row.get("error").is_none();
            let failure = row.get("result").is_none()
                && row["error"]["code"].is_i64()
                && row["error"]["message"].is_string();
            ensure!(success || failure, "invalid JSON-RPC response for {method}");
            return Ok((id, row));
        }
    }
    pub(super) fn initialize(&mut self, client: &str) -> Result<()> {
        let hello = self.request("initialize",json!({"protocolVersion":"2025-11-25","clientInfo":{"name":client,"version":"1"},"capabilities":{}}))?;
        let init = hello.get("result").context("MCP initialization failed")?;
        ensure!(
            matches!(
                init["protocolVersion"].as_str(),
                Some("2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05" | "2024-10-07")
            ) && init["serverInfo"]["name"].is_string()
                && init["serverInfo"]["version"].is_string()
                && init["capabilities"]["tools"].is_object(),
            "invalid MCP initialization"
        );
        self.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        Ok(())
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        let deadline = Instant::now() + self.timeout;
        let expected = self.begin(method, params, deadline)?;
        let (id, row) = self.response(method, deadline)?;
        ensure!(
            id == u64::from(expected),
            "unexpected MCP frame while waiting for {method}"
        );
        Ok(row)
    }
    /// Submit both calls on the same session before reading either reply.
    pub(super) fn concurrent_tools(&mut self, name: &str, args: Value) -> Result<[Value; 2]> {
        let deadline = Instant::now() + self.timeout;
        let params = json!({"name":name,"arguments":args});
        let ids = [
            self.begin("tools/call", params.clone(), deadline)?,
            self.begin("tools/call", params, deadline)?,
        ];
        let mut replies = [None, None];
        for _ in 0..2 {
            let (id, row) = self.response("tools/call", deadline)?;
            let slot = ids
                .iter()
                .position(|x| u64::from(*x) == id)
                .context("unknown concurrent reply ID")?;
            ensure!(replies[slot].is_none(), "duplicate concurrent reply ID");
            replies[slot] = Some(
                row.get("result")
                    .context("concurrent tool protocol error")?
                    .clone(),
            );
        }
        let [a, b] = replies;
        Ok([
            a.context("first reply missing")?,
            b.context("second reply missing")?,
        ])
    }

    /// Collect the whole negotiated catalog in wire order, including subsequent pages.
    pub fn list_tools(&mut self, max_tools: usize) -> Result<Vec<Value>> {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        let mut last_start: Option<usize> = None;
        for _ in 0..64 {
            let params = cursor
                .as_deref()
                .map_or_else(|| json!({}), |value| json!({"cursor":value}));
            let reply = self.request("tools/list", params)?;
            let result = &reply["result"];
            let page = result["tools"]
                .as_array()
                .context("missing tools/list array")?;
            let next = result
                .get("nextCursor")
                .map(|v| v.as_str().context("invalid tools/list cursor"))
                .transpose()?;
            if next.is_some()
                && next == cursor.as_deref()
                && last_start.is_some_and(|i| tools[i..] == page[..])
            {
                return Ok(tools);
            }
            ensure!(
                page.len() <= max_tools - tools.len(),
                "extra tools in the negotiated catalog"
            );
            last_start = Some(tools.len());
            tools.extend(page.iter().cloned());
            let Some(next) = next else { return Ok(tools) };
            cursor = Some(next.to_owned());
        }
        anyhow::bail!("tools/list did not terminate within 64 pages")
    }

    pub fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        self.request("tools/call", json!({"name":name,"arguments":args}))
    }
    pub fn close(&mut self) -> Result<()> {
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

pub fn tool_payload(reply: &Value) -> Result<Value> {
    if let Some(payload) = reply.pointer("/result/structuredContent") {
        return Ok(payload.clone());
    }
    let text = reply
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .with_context(|| format!("missing tool content: {reply}"))?;
    Ok(serde_json::from_str(text)?)
}
