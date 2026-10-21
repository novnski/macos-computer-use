//! Chrome's native messaging framing. Stdout must never contain diagnostics.

use std::{
    io,
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd},
        unix::net::UnixStream as StdUnixStream,
    },
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{MAX_CDP_MESSAGE, MAX_NATIVE_INBOUND, MAX_NATIVE_OUTBOUND, NATIVE_CHUNK_BYTES};

fn duplicate(fd: libc::c_int) -> io::Result<OwnedFd> {
    let duplicate = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
    if duplicate < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(duplicate) })
}

fn descriptor_kind(fd: &OwnedFd) -> io::Result<libc::mode_t> {
    let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::fstat(fd.as_raw_fd(), metadata.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { metadata.assume_init() }.st_mode & libc::S_IFMT)
}

fn socket(fd: OwnedFd) -> io::Result<tokio::net::UnixStream> {
    let stream = unsafe { StdUnixStream::from_raw_fd(fd.into_raw_fd()) };
    stream.set_nonblocking(true)?;
    tokio::net::UnixStream::from_std(stream)
}

/// Chrome commonly supplies anonymous pipes; Bun's VM fixture supplies socketpairs on macOS.
/// Both are reactor-backed so cancellation never waits on Tokio's unabortable blocking stdin.
pub fn stdin_transport() -> io::Result<Box<dyn AsyncRead + Unpin + Send>> {
    let fd = duplicate(libc::STDIN_FILENO)?;
    match descriptor_kind(&fd)? {
        libc::S_IFIFO => Ok(Box::new(tokio::net::unix::pipe::Receiver::from_owned_fd(
            fd,
        )?)),
        libc::S_IFSOCK => Ok(Box::new(socket(fd)?)),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "native stdin is not a pipe or Unix socket",
        )),
    }
}

pub fn stdout_transport() -> io::Result<Box<dyn AsyncWrite + Unpin + Send>> {
    let fd = duplicate(libc::STDOUT_FILENO)?;
    match descriptor_kind(&fd)? {
        libc::S_IFIFO => Ok(Box::new(tokio::net::unix::pipe::Sender::from_owned_fd(fd)?)),
        libc::S_IFSOCK => Ok(Box::new(socket(fd)?)),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "native stdout is not a pipe or Unix socket",
        )),
    }
}

pub async fn read_packet(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<Value>> {
    let mut header = [0_u8; 4];
    if reader.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    // Once a frame begins a peer cannot hold the host indefinitely with a partial header/body.
    tokio::time::timeout(Duration::from_secs(30), async {
        reader.read_exact(&mut header[1..]).await?;
        let size = u32::from_ne_bytes(header) as usize;
        if size == 0 || size > MAX_NATIVE_INBOUND {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid native frame length",
            ));
        }
        let mut body = vec![0; size];
        reader.read_exact(&mut body).await?;
        let packet: Value = serde_json::from_slice(&body)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid native JSON"))?;
        if !packet.is_object() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "native packet must be an object",
            ));
        }
        Ok(Some(packet))
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "incomplete native frame"))?
}

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> io::Result<()> {
    if bytes.is_empty() || bytes.len() > MAX_NATIVE_OUTBOUND {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native output exceeds one MiB",
        ));
    }
    writer
        .write_all(&(bytes.len() as u32).to_ne_bytes())
        .await?;
    writer.write_all(bytes).await?;
    writer.flush().await
}

/// Protocol 2 receives large CDP envelopes as bounded chunks, never an oversized Chrome frame.
/// This stays available for later policy-authorized transfers; RM-051 only dispatches metadata.
pub async fn write_packet(
    writer: &mut (impl AsyncWrite + Unpin),
    packet: &Value,
    protocol_version: u32,
) -> io::Result<()> {
    let bytes =
        serde_json::to_vec(packet).map_err(|_| io::Error::other("native encoding failed"))?;
    if bytes.len() <= MAX_NATIVE_OUTBOUND {
        return write_frame(writer, &bytes).await;
    }
    if protocol_version < 2 || bytes.len() > MAX_CDP_MESSAGE || packet["type"] != "cdp" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native chunk protocol unavailable",
        ));
    }
    let transfer_id = uuid::Uuid::new_v4().to_string();
    let total = bytes.len().div_ceil(NATIVE_CHUNK_BYTES);
    for (sequence, part) in bytes.chunks(NATIVE_CHUNK_BYTES).enumerate() {
        let mut chunk = json!({
            "type": "cdp_chunk", "clientId": packet["clientId"], "transferId": transfer_id,
            "messageId": packet["message"]["id"],
            "sequence": sequence, "total": total, "bytes": bytes.len(), "data": STANDARD.encode(part),
        });
        // The extension compares the outer/decoded identities exactly: absent is not JSON null.
        if let Some(session) = packet["message"].get("sessionId") {
            chunk["sessionId"] = session.clone();
        }
        let encoded =
            serde_json::to_vec(&chunk).map_err(|_| io::Error::other("chunk encoding failed"))?;
        write_frame(writer, &encoded).await?;
    }
    Ok(())
}
