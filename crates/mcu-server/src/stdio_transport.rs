use std::{
    io,
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd},
        unix::net::UnixStream as StdUnixStream,
    },
};

use tokio::io::{AsyncRead, AsyncWrite};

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

/// Support both anonymous pipes and socketpairs without blocking cancellation.
pub(super) fn stdin_transport() -> io::Result<Box<dyn AsyncRead + Unpin + Send>> {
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

pub(super) fn stdout_transport() -> io::Result<Box<dyn AsyncWrite + Unpin + Send>> {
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
