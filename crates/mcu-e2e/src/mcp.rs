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

pub struct Mcp {
    child: Child,
    io: BufReader<UnixStream>,
    id: u32,
    timeout: Duration,
    write_timeout: Duration,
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
        })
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
                line.len() + count <= 2 * 1024 * 1024,
                "{method}: oversized MCP reply"
            );
            line.extend_from_slice(&chunk[..count]);
            self.io.consume(count);
            if newline.is_some() {
                return Ok(line);
            }
        }
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        let start = Instant::now();
        let deadline = start + self.timeout;
        self.id += 1;
        self.send_until(
            json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}),
            deadline.min(start + self.write_timeout),
        )?;
        loop {
            let line = self.frame(method, deadline)?;
            let row: Value = serde_json::from_slice(&line)?;
            ensure!(
                row["jsonrpc"] == "2.0",
                "invalid JSON-RPC version for {method}"
            );
            if row["id"] == self.id {
                let success =
                    row.get("result").is_some_and(Value::is_object) && row.get("error").is_none();
                let failure = row.get("result").is_none()
                    && row["error"]["code"].is_i64()
                    && row["error"]["message"].is_string();
                ensure!(success || failure, "invalid JSON-RPC response for {method}");
                return Ok(row);
            }
            ensure!(
                row.get("id").is_none() && row["method"].is_string(),
                "unexpected MCP frame while waiting for {method}"
            );
        }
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
