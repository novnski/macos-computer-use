//! Guest-side producer of immutable, deduplicated v1/v2 snapshots.
use crate::directories::{output_parent, physical, same_dir};
use crate::publication::{Lock, publish};
use crate::snapshot::{MANIFEST, flush_guest};
use crate::{
    DIRECTORY, MARKER, MARKER_BYTES, absolute, atomic_file, exists_at, kind, names, open_branch,
    output_capacity, policy, require_guest,
};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, FileType, Mode, OFlags, Stat},
    io::Errno,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::OsStr,
    fs::File,
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
};

const STORE: &str = "_artifact-objects";
const LIMIT: usize = 100_000;
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Stamp {
    dev: u64,
    ino: u64,
    size: i64,
    mode: u32,
    mtime: i64,
    mtime_ns: i64,
    ctime: i64,
    ctime_ns: i64,
}
impl Stamp {
    // VirtioFS can report the ctime from before staging-name removal until cache refresh.
    fn matches_except_ctime(self, other: Self) -> bool {
        Self {
            ctime: other.ctime,
            ctime_ns: other.ctime_ns,
            ..self
        } == other
    }
}
fn stamp(s: &Stat) -> Stamp {
    Stamp {
        dev: s.st_dev as u64,
        ino: s.st_ino,
        size: s.st_size,
        mode: s.st_mode.into(),
        mtime: s.st_mtime,
        mtime_ns: s.st_mtime_nsec,
        ctime: s.st_ctime,
        ctime_ns: s.st_ctime_nsec,
    }
}
fn located(dir: &OwnedFd, name: &OsStr) -> Result<Stamp> {
    Ok(stamp(&fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?))
}
fn current(f: &File) -> Result<Stamp> {
    Ok(stamp(&fs::fstat(f)?))
}
fn parts<'a>(root: &OwnedFd, path: &'a Path) -> Result<(OwnedFd, &'a OsStr)> {
    Ok((
        open_branch(root, path.parent().context("missing artifact parent")?)?,
        path.file_name().context("missing artifact name")?,
    ))
}
fn checked(cancel: &impl Fn() -> bool) -> Result<()> {
    ensure!(!cancel(), "artifact export cancelled");
    Ok(())
}
fn existing_dir(parent: &OwnedFd, name: &str) -> Result<OwnedFd> {
    match fs::mkdirat(parent, name, Mode::from_raw_mode(0o777)) {
        Ok(()) | Err(Errno::EXIST) => {}
        Err(e) => return Err(e.into()),
    }
    fs::openat(parent, name, DIRECTORY, Mode::empty()).context("redirected artifact directory")
}
#[derive(Serialize)]
struct Entry {
    path: String,
    kind: &'static str,
    mode: u32,
    mtime: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip)]
    identity: Stamp,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    store: &'static str,
    entries: Vec<Entry>,
    added_bytes: u64,
    logical_bytes: u64,
}
struct Object {
    entry: usize,
    identity: Option<Stamp>,
}
struct Scan {
    manifest: Manifest,
    objects: Vec<Object>,
    root_identity: Stamp,
}
fn regular_at(dir: &OwnedFd, name: &OsStr, expected: Stamp) -> Result<File> {
    let f = File::from(fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let st = fs::fstat(&f)?;
    ensure!(
        kind(&st) == FileType::RegularFile && stamp(&st) == expected,
        "artifact changed during export"
    );
    Ok(f)
}
fn read_bytes(
    f: &mut File,
    expected: u64,
    cancel: &impl Fn() -> bool,
    mut consume: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    let mut buf = [0u8; 64 * 1024];
    let mut read = 0u64;
    loop {
        checked(cancel)?;
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        read += n as u64;
        ensure!(read <= expected, "artifact changed during export");
        consume(&buf[..n])?;
    }
    ensure!(read == expected, "artifact changed during export");
    Ok(())
}
fn hash(f: &mut File, size: u64, cancel: &impl Fn() -> bool) -> Result<String> {
    let mut h = Sha256::new();
    read_bytes(f, size, cancel, |buf| {
        h.update(buf);
        Ok(())
    })?;
    Ok(hex::encode(h.finalize()))
}
fn children(
    dir: &OwnedFd,
    relative: &Path,
    remaining: usize,
    stack: &mut Vec<PathBuf>,
) -> Result<()> {
    let mut list = Vec::new();
    names(dir, |n| {
        if relative.as_os_str().is_empty() && n.to_bytes() == b".vm-export-pending" {
            return Ok(());
        }
        ensure!(list.len() < remaining, "artifact entry budget exceeded");
        list.push(n.to_str().context("artifact name is not UTF-8")?.to_owned());
        Ok(())
    })?;
    list.sort_unstable_by(|a, b| {
        if a.is_ascii() && b.is_ascii() {
            a.cmp(b)
        } else {
            a.encode_utf16().cmp(b.encode_utf16())
        }
    });
    stack.extend(list.into_iter().rev().map(|n| relative.join(n)));
    Ok(())
}
impl Scan {
    fn read(root: &OwnedFd, budget: u64, cancel: &impl Fn() -> bool) -> Result<Self> {
        let root_identity = stamp(&fs::fstat(root)?);
        let mut entries = Vec::new();
        let mut objects = Vec::<Object>::new();
        let mut by_content = HashMap::<String, usize>::new();
        let mut inodes = HashMap::<Stamp, String>::new();
        let mut stack = Vec::new();
        children(root, Path::new(""), LIMIT, &mut stack)?;
        let mut logical = 0;
        let mut version = 1;
        while let Some(path) = stack.pop() {
            checked(cancel)?;
            let (parent, name) = parts(root, &path)?;
            let st = fs::statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
            let identity = stamp(&st);
            let mut entry = Entry {
                path: path.to_str().context("invalid artifact path")?.into(),
                kind: "file",
                mode: identity.mode & 0o777,
                mtime: identity
                    .mtime
                    .checked_mul(1000)
                    .and_then(|n| n.checked_add(identity.mtime_ns / 1_000_000))
                    .context("artifact timestamp outside range")?,
                size: None,
                sha256: None,
                target: None,
                identity,
            };
            match kind(&st) {
                FileType::Directory => {
                    entry.kind = "directory";
                    let dir = fs::openat(&parent, name, DIRECTORY, Mode::empty())?;
                    ensure!(
                        stamp(&fs::fstat(&dir)?) == identity,
                        "artifact changed during export"
                    );
                    children(
                        &dir,
                        &path,
                        LIMIT - entries.len() - stack.len() - 1,
                        &mut stack,
                    )?;
                }
                FileType::Symlink => {
                    entry.kind = "link";
                    entry.target = Some(
                        fs::readlinkat(&parent, name, Vec::new())?
                            .into_string()
                            .context("invalid artifact link text")?,
                    );
                }
                FileType::Fifo => {
                    entry.kind = "fifo";
                    version = 2;
                }
                FileType::Socket => {
                    entry.kind = "socket";
                    version = 2;
                }
                FileType::RegularFile => {
                    let size = u64::try_from(st.st_size)?;
                    logical += size;
                    ensure!(logical <= budget, "artifact budget exceeded: run");
                    let digest = if let Some(d) = inodes.get(&identity) {
                        d.clone()
                    } else {
                        let mut f = regular_at(&parent, name, identity)?;
                        let d = hash(&mut f, size, cancel)?;
                        ensure!(current(&f)? == identity, "artifact changed during export");
                        if st.st_nlink > 1 {
                            inodes.insert(identity, d.clone());
                        }
                        d
                    };
                    // The frozen map retains first insertion order and uses the last copy as its source.
                    let i = *by_content.entry(digest.clone()).or_insert_with(|| {
                        objects.push(Object {
                            entry: entries.len(),
                            identity: None,
                        });
                        objects.len() - 1
                    });
                    objects[i].entry = entries.len();
                    entry.size = Some(size);
                    entry.sha256 = Some(digest);
                }
                _ => bail!("unsupported artifact file: {}", path.display()),
            }
            entries.push(entry);
        }
        Ok(Self {
            manifest: Manifest {
                version,
                store: "../_artifact-objects",
                entries,
                added_bytes: 0,
                logical_bytes: logical,
            },
            objects,
            root_identity,
        })
    }
    fn check_source(&self, root: &OwnedFd, cancel: &impl Fn() -> bool) -> Result<()> {
        ensure!(
            stamp(&fs::fstat(root)?) == self.root_identity,
            "artifact changed during export"
        );
        for e in &self.manifest.entries {
            checked(cancel)?;
            let (p, n) = parts(root, Path::new(&e.path))?;
            ensure!(
                located(&p, n)? == e.identity,
                "artifact changed during export"
            );
        }
        Ok(())
    }
}
fn verify_digest(
    shard: &OwnedFd,
    name: &OsStr,
    id: Stamp,
    digest: &str,
    size: u64,
    cancel: &impl Fn() -> bool,
) -> Result<()> {
    let mut file = regular_at(shard, name, id)?;
    ensure!(
        hash(&mut file, size, cancel)? == digest
            && current(&file)? == id
            && located(shard, name)? == id,
        "object digest or identity changed"
    );
    Ok(())
}

fn retain(
    root: &OwnedFd,
    store: &OwnedFd,
    scan: &mut Scan,
    mut retained: u64,
    budget: u64,
    cancel: &impl Fn() -> bool,
) -> Result<u64> {
    for o in &mut scan.objects {
        checked(cancel)?;
        let e = &scan.manifest.entries[o.entry];
        let digest = e.sha256.as_deref().unwrap();
        let size = e.size.unwrap();
        let name = format!("{digest}.blob");
        let test = (|| -> Result<Option<Stamp>> {
            let shard = match fs::openat(store, &digest[..2], DIRECTORY, Mode::empty()) {
                Ok(d) => d,
                Err(Errno::NOENT) => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            let st = match fs::statat(&shard, name.as_str(), AtFlags::SYMLINK_NOFOLLOW) {
                Ok(s) => s,
                Err(Errno::NOENT) => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            ensure!(
                kind(&st) == FileType::RegularFile && st.st_size == size as i64,
                "unexpected object type or size"
            );
            let id = stamp(&st);
            verify_digest(&shard, OsStr::new(&name), id, digest, size, cancel)?;
            Ok(Some(id))
        })();
        o.identity = test.with_context(|| format!("corrupt artifact object: {digest}"))?;
        if o.identity.is_none() {
            retained = retained
                .checked_add(size.div_ceil(4096) * 4096)
                .context("artifact budget exceeded: store")?;
        }
    }
    ensure!(
        retained <= budget,
        "artifact budget exceeded: store; preserve guest artifacts and review retention"
    );
    for o in &mut scan.objects {
        if o.identity.is_some() {
            continue;
        }
        checked(cancel)?;
        let e = &scan.manifest.entries[o.entry];
        let digest = e.sha256.as_deref().unwrap();
        let size = e.size.unwrap();
        let name = format!("{digest}.blob");
        let shard = existing_dir(store, &digest[..2])?;
        let f = publish(&shard, &name, Mode::from_raw_mode(0o600), |temp| {
            let (parent, leaf) = parts(root, Path::new(&e.path))?;
            let mut input = regular_at(&parent, leaf, e.identity)?;
            read_bytes(&mut input, size, cancel, |b| {
                temp.write_all(b)?;
                Ok(())
            })?;
            ensure!(
                current(&input)? == e.identity,
                "artifact changed during export"
            );
            temp.rewind()?;
            ensure!(
                hash(temp, size, cancel)? == digest,
                "artifact changed during export"
            );
            fs::fchmod(&*temp, Mode::from_raw_mode(0o444))?;
            checked(cancel)
        })
        .with_context(|| format!("publishing artifact object {digest}"))?;
        let id = current(&f)?;
        ensure!(
            located(&shard, OsStr::new(&name))? == id,
            "corrupt artifact object: {digest}"
        );
        o.identity = Some(id);
        scan.manifest.added_bytes += size;
    }
    Ok(retained)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
    outcome: &'static str,
    message: &'static str,
    entries: usize,
    added_bytes: u64,
    logical_bytes: u64,
    retained_bytes: u64,
    budget: u64,
    awaiting_host_verification: bool,
}

pub fn export(source: &Path, destination: &Path, cancel: impl Fn() -> bool) -> Result<Exported> {
    require_guest()?;
    let source = absolute(source)?;
    let destination = absolute(destination)?;
    let output = destination
        .parent()
        .context("missing artifact output parent")?;
    let root = physical(&source, false).context("artifact source must be a real directory")?;
    ensure!(
        destination != source && !output.starts_with(&source),
        "artifact output must be outside source"
    );
    let name = destination
        .file_name()
        .and_then(OsStr::to_str)
        .context("invalid run name")?;
    let out = output_parent(output, &root)?;
    for child in [name, STORE] {
        match fs::openat(&out, child, DIRECTORY, Mode::empty()) {
            Ok(dir) => ensure!(
                !same_dir(&root, &dir)?,
                "artifact output must be outside source"
            ),
            Err(Errno::NOENT) => {}
            Err(error) => return Err(error.into()),
        }
    }
    let mut lock = Lock::acquire(&out)?;
    let result = (|| -> Result<Exported> {
        let run = existing_dir(&out, name)?;
        ensure!(
            !same_dir(&root, &run)?,
            "artifact output must be outside source"
        );
        atomic_file(&run, MARKER, MARKER_BYTES, false, None)?;
        ensure!(
            !exists_at(&run, Path::new(MANIFEST))?,
            "artifact manifest already exists; use a new result directory"
        );
        let store = existing_dir(&out, STORE)?;
        let budget = policy::limit(policy::STORE)?;
        let logical = policy::limit(policy::RUN)?;
        let used = output_capacity(output)
            .context("checking output capacity before export")?
            .payload_bytes;
        let mut scan = Scan::read(&root, logical, &cancel).context("reading artifact source")?;
        let retained = retain(&root, &store, &mut scan, used, budget, &cancel)
            .context("retaining artifact objects")?;
        let check = |lock: &Lock| -> Result<()> {
            checked(&cancel)?;
            lock.check()?;
            ensure!(
                same_dir(&root, &physical(&source, false)?)?
                    && same_dir(&run, &physical(&destination, false)?)?
                    && same_dir(&store, &fs::openat(&out, STORE, DIRECTORY, Mode::empty())?)?,
                "artifact export directory changed"
            );
            scan.check_source(&root, &cancel)?;
            for o in &scan.objects {
                checked(&cancel)?;
                let entry = &scan.manifest.entries[o.entry];
                let digest = entry.sha256.as_deref().unwrap();
                let shard = fs::openat(&store, &digest[..2], DIRECTORY, Mode::empty())?;
                let name = format!("{digest}.blob");
                let current = located(&shard, OsStr::new(&name))?;
                let original = o.identity.context("missing retained object identity")?;
                if current != original {
                    ensure!(
                        original.matches_except_ctime(current),
                        "corrupt artifact object: {digest}"
                    );
                    verify_digest(
                        &shard,
                        OsStr::new(&name),
                        current,
                        digest,
                        entry.size.unwrap(),
                        &cancel,
                    )
                    .with_context(|| format!("corrupt artifact object: {digest}"))?;
                }
            }
            Ok(())
        };
        check(&lock).context("checking export identities before manifest publication")?;
        let bytes = serde_json::to_vec_pretty(&scan.manifest)?;
        let f = publish(&run, MANIFEST, Mode::from_raw_mode(0o666), |t| {
            t.write_all(&bytes)?;
            checked(&cancel)
        })
        .context("publishing artifact manifest")?;
        let finalize = (|| -> Result<()> {
            let manifest_id = current(&f)?;
            checked(&cancel)?;
            output_capacity(output).context("checking output capacity after publication")?;
            flush_guest()?;
            check(&lock).context("checking export identities after publication")?;
            let name = OsStr::new(MANIFEST);
            let named = located(&run, name)?;
            ensure!(
                manifest_id.matches_except_ctime(named) && current(&f)? == named,
                "artifact manifest changed during export"
            );
            if named != manifest_id {
                let digest = hex::encode(Sha256::digest(&bytes));
                verify_digest(&run, name, named, &digest, bytes.len() as u64, &cancel)
                    .context("artifact manifest changed during export")?;
            }
            checked(&cancel)?;
            lock.release()
        })();
        if let Err(e) = finalize {
            let own = fs::fstat(&f)?;
            if fs::statat(&run, MANIFEST, AtFlags::SYMLINK_NOFOLLOW)
                .is_ok_and(|s| (s.st_dev, s.st_ino) == (own.st_dev, own.st_ino))
            {
                fs::unlinkat(&run, MANIFEST, AtFlags::empty())?;
            }
            return Err(e);
        }
        Ok(Exported {
            outcome: "passed",
            message: "artifact export complete",
            entries: scan.manifest.entries.len(),
            added_bytes: scan.manifest.added_bytes,
            logical_bytes: scan.manifest.logical_bytes,
            retained_bytes: retained,
            budget,
            awaiting_host_verification: true,
        })
    })();
    if result.is_err() {
        flush_guest().context("flushing retained guest artifacts after export failure")?;
    }
    result
}
