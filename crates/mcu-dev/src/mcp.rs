//! Bounded stdio MCP peer for native guest verification.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::Shutdown,
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

pub(crate) struct Mcp {
    child: Child,
    io: BufReader<UnixStream>,
    id: u32,
}
impl Mcp {
    pub(crate) fn spawn(command: &mut Command) -> Result<Self> {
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
        })
    }
    pub(crate) fn send(&mut self, message: Value) -> Result<()> {
        let stream = self.io.get_mut();
        serde_json::to_writer(&mut *stream, &message)?;
        stream.write_all(b"\n")?;
        Ok(())
    }
    pub(crate) fn request(&mut self, method: &str, params: Value) -> Result<Value> {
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
    pub(crate) fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        self.request("tools/call", json!({"name":name,"arguments":args}))
    }
    pub(crate) fn close(&mut self) -> Result<()> {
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

pub(crate) fn tool_payload(reply: &Value) -> Result<Value> {
    if let Some(payload) = reply.pointer("/result/structuredContent") {
        return Ok(payload.clone());
    }
    let text = reply
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .with_context(|| format!("missing tool content: {reply}"))?;
    Ok(serde_json::from_str(text)?)
}
