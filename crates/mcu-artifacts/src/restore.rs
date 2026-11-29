//! Validate before materialization and publish a restored tree without replacing an existing one.
use crate::{
    DIRECTORY, absolute, open_branch,
    snapshot::{Entry, Node, Snapshot, physical},
};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, Mode, OFlags, RenameFlags, Timestamps},
    time::Timespec,
};
use std::{
    ffi::{CString, OsStr},
    fs::File,
    io,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    },
    path::{Component, Path},
    sync::atomic::{AtomicU64, Ordering},
};
fn validate_at(entry: &Entry, dest: &Path) -> Result<()> {
    if matches!(entry.node, Node::Socket) {
        ensure!(
            dest.join(&entry.path).as_os_str().as_bytes().len() < 104,
            "Unix socket restore path too long; choose a shorter destination"
        );
    }
    if let Node::Link(target) = &entry.node {
        let t = Path::new(target);
        ensure!(!t.is_absolute(), "unsafe artifact link");
        let mut parts = Vec::new();
        for c in entry
            .path
            .parent()
            .unwrap_or(Path::new(""))
            .components()
            .chain(t.components())
        {
            match c {
                Component::Normal(n) => parts.push(n),
                Component::ParentDir => {
                    ensure!(parts.pop().is_some(), "unsafe artifact link");
                }
                Component::CurDir => {}
                _ => bail!("unsafe artifact link"),
            }
        }
        // Preserve the frozen destination policy for first components beginning with two dots.
        ensure!(
            !parts
                .first()
                .is_some_and(|n| n.as_bytes().starts_with(b"..")),
            "unsafe artifact link"
        );
    }
    Ok(())
}
fn location<'a>(root: &OwnedFd, entry: &'a Entry) -> Result<(OwnedFd, &'a OsStr)> {
    Ok((
        open_branch(root, entry.path.parent().context("missing parent")?)?,
        entry.path.file_name().context("missing name")?,
    ))
}
fn socket_at(parent: &OwnedFd, name: &OsStr) -> Result<()> {
    let name = name.as_bytes();
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    ensure!(name.len() < addr.sun_path.len(), "socket name too long");
    addr.sun_family = libc::AF_UNIX as _;
    let length = std::mem::offset_of!(libc::sockaddr_un, sun_path) + name.len() + 1;
    addr.sun_len = length as _;
    for (dst, src) in addr.sun_path.iter_mut().zip(name) {
        *dst = *src as _;
    }
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw < 0 {
        return Err(io::Error::last_os_error().into());
    }
    let sock = unsafe { OwnedFd::from_raw_fd(raw) };
    let parent = parent.as_raw_fd();
    let sock = sock.as_raw_fd();
    // Darwin has no bindat. Only the child changes cwd. Use already-prepared
    // arguments and async-signal-safe system calls between fork and _exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error().into());
    }
    if pid == 0 {
        unsafe {
            if libc::fchdir(parent) != 0
                || libc::bind(sock, (&raw const addr).cast(), length as _) != 0
            {
                libc::_exit(*libc::__error());
            }
            libc::_exit(0);
        }
    }
    let mut status = 0;
    loop {
        if unsafe { libc::waitpid(pid, &mut status, 0) } >= 0 {
            break;
        }
        let e = io::Error::last_os_error();
        if e.kind() != io::ErrorKind::Interrupted {
            return Err(e.into());
        }
    }
    ensure!(libc::WIFEXITED(status), "IPC node restore failed");
    let code = libc::WEXITSTATUS(status);
    if code != 0 {
        bail!(
            "IPC node restore failed: {}",
            io::Error::from_raw_os_error(code)
        );
    }
    Ok(())
}
fn timestamp(ms: f64) -> Result<Timespec> {
    let s = ms / 1000.;
    let whole = s.floor();
    ensure!(
        whole >= i64::MIN as f64 && whole < i64::MAX as f64,
        "artifact timestamp out of range"
    );
    Ok(Timespec {
        tv_sec: whole as _,
        tv_nsec: ((s - whole) * 1e9).trunc().clamp(0., 999_999_999.) as _,
    })
}
struct Stage<'a> {
    parent: &'a OwnedFd,
    dir: OwnedFd,
    name: String,
    root_mode: Mode,
    entries: &'a [Entry],
    published: bool,
}
impl<'a> Stage<'a> {
    fn new(parent: &'a OwnedFd, entries: &'a [Entry]) -> Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = loop {
            let n = format!(
                ".mcu-restore-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            match fs::mkdirat(parent, n.as_str(), Mode::from_raw_mode(0o777)) {
                Ok(()) => break n,
                Err(rustix::io::Errno::EXIST) => continue,
                Err(e) => return Err(e.into()),
            }
        };
        let open = (|| -> Result<_> {
            let stat = fs::statat(parent, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            fs::chmodat(
                parent,
                name.as_str(),
                Mode::from_raw_mode(0o700),
                AtFlags::SYMLINK_NOFOLLOW,
            )?;
            let dir = fs::openat(parent, name.as_str(), DIRECTORY, Mode::empty())?;
            let got = fs::fstat(&dir)?;
            ensure!(
                (got.st_dev, got.st_ino) == (stat.st_dev, stat.st_ino),
                "restore staging changed"
            );
            Ok((dir, Mode::from_raw_mode(stat.st_mode & 0o777)))
        })();
        match open {
            Ok((dir, root_mode)) => Ok(Self {
                parent,
                dir,
                name,
                root_mode,
                entries,
                published: false,
            }),
            Err(e) => {
                let _ = fs::unlinkat(parent, name.as_str(), AtFlags::REMOVEDIR);
                Err(e)
            }
        }
    }
    fn populate(&self, s: &Snapshot) -> Result<()> {
        for e in self.entries {
            let (parent, name) = location(&self.dir, e)?;
            match &e.node {
                Node::Directory => {
                    fs::mkdirat(&parent, name, Mode::from_raw_mode(0o700))?;
                    fs::chmodat(
                        &parent,
                        name,
                        Mode::from_raw_mode(0o700),
                        AtFlags::SYMLINK_NOFOLLOW,
                    )?;
                }
                Node::File { digest, size } => {
                    let fd = fs::openat(
                        &parent,
                        name,
                        OFlags::WRONLY
                            | OFlags::CREATE
                            | OFlags::EXCL
                            | OFlags::CLOEXEC
                            | OFlags::NOFOLLOW,
                        Mode::from_raw_mode(0o600),
                    )?;
                    s.copy_object(digest, *size, &mut File::from(fd))?;
                }
                Node::Link(t) => fs::symlinkat(t.as_str(), &parent, name)?,
                Node::Fifo => {
                    let name = CString::new(name.as_bytes())?;
                    let rc =
                        unsafe { libc::mkfifoat(parent.as_raw_fd(), name.as_ptr(), e.mode as _) };
                    if rc != 0 {
                        return Err(io::Error::last_os_error().into());
                    }
                }
                Node::Socket => socket_at(&parent, name)?,
            }
        }
        for e in self.entries.iter().rev() {
            if matches!(e.node, Node::Link(_)) {
                continue;
            }
            let (parent, name) = location(&self.dir, e)?;
            let ts = timestamp(e.mtime)?;
            fs::chmodat(
                &parent,
                name,
                Mode::from_raw_mode(e.mode as _),
                AtFlags::SYMLINK_NOFOLLOW,
            )?;
            fs::utimensat(
                &parent,
                name,
                &Timestamps {
                    last_access: ts,
                    last_modification: ts,
                },
                AtFlags::SYMLINK_NOFOLLOW,
            )?;
        }
        Ok(())
    }
    fn publish(mut self, parent_path: &Path, destination: &OsStr) -> Result<()> {
        ensure!(
            super::snapshot::same_dir(self.parent, &physical(parent_path, false)?)?
                && super::snapshot::same_dir(
                    &self.dir,
                    &fs::openat(self.parent, self.name.as_str(), DIRECTORY, Mode::empty())?
                )?,
            "restore staging changed"
        );
        fs::fchmod(&self.dir, self.root_mode)?;
        fs::renameat_with(
            self.parent,
            self.name.as_str(),
            self.parent,
            destination,
            RenameFlags::NOREPLACE,
        )?;
        self.published = true;
        let actual = fs::statat(self.parent, destination, AtFlags::SYMLINK_NOFOLLOW)?;
        let staged = fs::fstat(&self.dir)?;
        ensure!(
            (actual.st_dev, actual.st_ino) == (staged.st_dev, staged.st_ino)
                && super::snapshot::same_dir(self.parent, &physical(parent_path, false)?)?,
            "published restore directory changed"
        );
        Ok(())
    }
}
impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if self.published {
            return;
        }
        let _ = fs::fchmod(&self.dir, Mode::from_raw_mode(0o700));
        for e in self
            .entries
            .iter()
            .filter(|e| matches!(e.node, Node::Directory))
        {
            if let Ok((p, n)) = location(&self.dir, e) {
                let _ = fs::chmodat(&p, n, Mode::from_raw_mode(0o700), AtFlags::SYMLINK_NOFOLLOW);
            }
        }
        for e in self.entries.iter().rev() {
            if let Ok((p, n)) = location(&self.dir, e) {
                let _ = fs::unlinkat(
                    &p,
                    n,
                    if matches!(e.node, Node::Directory) {
                        AtFlags::REMOVEDIR
                    } else {
                        AtFlags::empty()
                    },
                );
            }
        }
        if let (Ok(stored), Ok(current)) = (
            fs::fstat(&self.dir),
            fs::statat(self.parent, self.name.as_str(), AtFlags::SYMLINK_NOFOLLOW),
        ) && (stored.st_dev, stored.st_ino) == (current.st_dev, current.st_ino)
        {
            let _ = fs::unlinkat(self.parent, self.name.as_str(), AtFlags::REMOVEDIR);
        }
    }
}
pub fn restore(manifest: &Path, destination: &Path) -> Result<()> {
    crate::require_guest()?;
    let snapshot = Snapshot::open(manifest)?;
    let destination = absolute(destination)?;
    for e in &snapshot.entries {
        validate_at(e, &destination)?;
    }
    let leaf = destination
        .file_name()
        .context("existing restore destination")?;
    let parent = physical(
        destination.parent().context("missing restore parent")?,
        true,
    )?;
    ensure!(
        !crate::exists_at(&parent, Path::new(leaf))?,
        "existing restore destination"
    );
    let stage = Stage::new(&parent, &snapshot.entries)?;
    stage.populate(&snapshot)?;
    snapshot.check_identity()?;
    stage.publish(
        destination.parent().context("missing restore parent")?,
        leaf,
    )
}
