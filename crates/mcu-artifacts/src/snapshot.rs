//! Read an immutable manifest and validate its content-addressed objects.
use crate::{DIRECTORY, absolute, open_branch, output_capacity, policy, root, run_metadata};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, Mode, OFlags},
};
use serde::{
    Deserialize, Serialize,
    de::{self, SeqAccess, Visitor},
};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    process::Command,
};

const MAX_ENTRIES: usize = 100_000;
pub(super) const MANIFEST: &str = "artifacts.json";
const RECEIPT: &str = "artifacts-verified.json";
const PENDING: &str = ".vm-export-pending";

pub(super) fn physical(path: &Path, create: bool) -> Result<OwnedFd> {
    let mut dir = fs::open("/", DIRECTORY, Mode::empty())?;
    for part in path.components() {
        if let Component::Normal(name) = part {
            dir = match fs::openat(&dir, name, DIRECTORY, Mode::empty()) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) if create => {
                    match fs::mkdirat(&dir, name, Mode::from_raw_mode(0o777)) {
                        Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                        Err(e) => return Err(e.into()),
                    }
                    fs::openat(&dir, name, DIRECTORY, Mode::empty())?
                }
                Err(e) => {
                    return Err(e).with_context(|| {
                        format!(
                            "redirected or missing artifact directory: {}",
                            path.display()
                        )
                    });
                }
            };
        }
    }
    Ok(dir)
}
pub(super) fn same_dir(a: &OwnedFd, b: &OwnedFd) -> Result<bool> {
    let a = fs::fstat(a)?;
    let b = fs::fstat(b)?;
    Ok((a.st_dev, a.st_ino) == (b.st_dev, b.st_ino))
}
fn regular(dir: &OwnedFd, name: &str) -> Result<File> {
    let fd = fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW,
        Mode::empty(),
    )?;
    let f = File::from(fd);
    ensure!(
        f.metadata()?.is_file(),
        "artifact input is not a regular file"
    );
    Ok(f)
}
pub(super) type Identity = (u64, u64, u64, i64, i64, i64, i64);
fn identity(m: &std::fs::Metadata) -> Identity {
    (
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
    )
}
fn read_at(dir: &OwnedFd, name: &str) -> Result<(Vec<u8>, Identity)> {
    let mut file = regular(dir, name)?;
    let id = identity(&file.metadata()?);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    ensure!(
        identity(&file.metadata()?) == id,
        "artifact changed while reading"
    );
    Ok((bytes, id))
}
fn raw_entries<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<&'de RawValue>, D::Error> {
    struct Rows;
    impl<'de> Visitor<'de> for Rows {
        type Value = Vec<&'de RawValue>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("array of artifact entries")
        }
        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut v = Vec::new();
            while let Some(row) = seq.next_element()? {
                if v.len() >= MAX_ENTRIES {
                    return Err(de::Error::custom("unsupported artifact manifest"));
                }
                v.push(row);
            }
            Ok(v)
        }
    }
    d.deserialize_seq(Rows)
}
#[derive(Deserialize)]
struct Envelope<'a> {
    version: f64,
    store: String,
    #[serde(borrow, deserialize_with = "raw_entries")]
    entries: Vec<&'a RawValue>,
}
pub(super) enum Node {
    File { digest: String, size: u64 },
    Directory,
    Link(String),
    Fifo,
    Socket,
}
pub(super) struct Entry {
    pub path: PathBuf,
    pub mode: u32,
    pub mtime: f64,
    pub node: Node,
}
pub(super) struct Snapshot {
    directory: OwnedFd,
    directory_path: PathBuf,
    objects: HashMap<String, (u64, Identity)>,
    name: String,
    identity: Identity,
    pub entries: Vec<Entry>,
    pub sha256: String,
    store: Option<OwnedFd>,
}
fn safe_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\0')
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}
// Decode only fields specified by the format. Historical producers can add JSON
// metadata that is irrelevant to verification or materialization.
#[derive(Eq, Hash, PartialEq)]
enum Key {
    Path,
    Kind,
    Mode,
    Mtime,
    Target,
    Digest,
    Size,
    Version,
    ManifestHash,
    Other,
}
impl<'de> Deserialize<'de> for Key {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Name;
        impl Visitor<'_> for Name {
            type Value = Key;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON field name")
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> std::result::Result<Key, E> {
                Ok(match v {
                    b"path" => Key::Path,
                    b"kind" => Key::Kind,
                    b"mode" => Key::Mode,
                    b"mtime" => Key::Mtime,
                    b"target" => Key::Target,
                    b"sha256" => Key::Digest,
                    b"size" => Key::Size,
                    b"version" => Key::Version,
                    b"manifestSha256" => Key::ManifestHash,
                    _ => Key::Other,
                })
            }
        }
        d.deserialize_bytes(Name)
    }
}
type Fields<'a> = HashMap<Key, &'a RawValue>;
fn fields(raw: &[u8]) -> Result<Fields<'_>> {
    // Use the strict skipper as well as byte-string field names. This accepts
    // escaped surrogate units in unknown keys while rejecting literal controls.
    if raw.iter().any(|b| *b < 0x20) {
        serde_json::from_slice::<&RawValue>(raw)?;
    }
    Ok(serde_json::from_slice(raw)?)
}
fn string(v: &Fields, key: Key) -> Option<String> {
    serde_json::from_str(v.get(&key)?.get()).ok()
}
fn number(v: &Fields, key: Key) -> Option<f64> {
    serde_json::from_str(v.get(&key)?.get()).ok()
}
fn integer(v: &Fields, key: Key, max: u64) -> Option<u64> {
    let n = number(v, key)?;
    (n.is_finite() && n.fract() == 0.0 && n >= 0.0 && n <= max as f64).then_some(n as u64)
}
impl Snapshot {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_checked(path, None)
    }
    fn open_checked(path: &Path, expected: Option<&str>) -> Result<Self> {
        let path = absolute(path)?;
        let parent = path.parent().context("missing manifest parent")?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .context("invalid artifact manifest path")?
            .to_owned();
        let directory = physical(parent, false)?;
        let (raw, id) = read_at(&directory, &name)?;
        let sha256 = hex::encode(Sha256::digest(&raw));
        ensure!(
            expected.is_none_or(|s| s == sha256),
            "artifact verification receipt mismatch"
        );
        let envelope: Envelope =
            serde_json::from_slice(&raw).context("unsupported artifact manifest")?;
        ensure!(
            matches!(envelope.version, 1.0 | 2.0) && envelope.store == "../_artifact-objects",
            "unsupported artifact manifest"
        );
        let budget = policy::limit(policy::RUN)?;
        let mut logical = 0;
        let mut seen = HashMap::new();
        let mut result = Self {
            directory,
            directory_path: parent.to_owned(),
            objects: HashMap::new(),
            name,
            identity: id,
            entries: Vec::with_capacity(envelope.entries.len()),
            sha256,
            store: None,
        };

        for row in envelope.entries {
            let v: Fields = fields(row.get().as_bytes()).context("invalid artifact metadata")?;
            let rel = string(&v, Key::Path)
                .filter(|s| safe_path(s))
                .context("unsafe artifact path")?;
            ensure!(!seen.contains_key(&rel), "duplicate artifact path");
            let mode = integer(&v, Key::Mode, 0o777).context("invalid artifact metadata")? as u32;
            let mtime = number(&v, Key::Mtime)
                .filter(|n| n.is_finite())
                .context("invalid artifact metadata")?;
            let kind = string(&v, Key::Kind).context("invalid artifact metadata")?;
            let kind = kind.as_str();
            ensure!(
                matches!(kind, "directory" | "file" | "link")
                    || envelope.version == 2.0 && matches!(kind, "fifo" | "socket"),
                "invalid artifact metadata"
            );
            if let Some((p, _)) = rel.rsplit_once('/') {
                ensure!(seen.get(p) == Some(&true), "unsafe artifact path parent");
            }
            let node = match kind {
                "directory" => Node::Directory,
                "link" => Node::Link(
                    string(&v, Key::Target)
                        .filter(|s| !s.is_empty() && !s.contains('\0'))
                        .context("unsafe artifact link")?,
                ),
                "fifo" => Node::Fifo,
                "socket" => Node::Socket,
                "file" => {
                    let digest = string(&v, Key::Digest)
                        .filter(|s| s.len() == 64 && super::lower_hex(s.as_bytes()))
                        .context("invalid artifact digest/size")?;
                    let digest = digest.as_str();
                    let size = integer(&v, Key::Size, 9_007_199_254_740_991)
                        .context("invalid artifact digest/size")?;
                    logical += size;
                    ensure!(logical <= budget, "artifact budget exceeded: run");
                    if result.store.is_none() {
                        let p = parent
                            .parent()
                            .context("missing artifact output parent")?
                            .join("_artifact-objects");
                        result.store = Some(physical(&p, false)?);
                    }
                    if let Some((length, _)) = result.objects.get(digest) {
                        ensure!(*length == size, "corrupt artifact object: {digest}");
                    } else {
                        let id = result.copy_object(digest, size, &mut io::sink())?;
                        result.objects.insert(digest.into(), (size, id));
                    }
                    Node::File {
                        digest: digest.into(),
                        size,
                    }
                }
                _ => unreachable!(),
            };
            seen.insert(rel.to_owned(), matches!(node, Node::Directory));
            result.entries.push(Entry {
                path: PathBuf::from(rel),
                mode,
                mtime,
                node,
            });
        }
        result.check_identity()?;
        Ok(result)
    }
    pub fn copy_object(&self, digest: &str, size: u64, to: &mut impl Write) -> Result<Identity> {
        let mut work = || -> Result<Identity> {
            let shard = open_branch(
                self.store.as_ref().context("missing artifact store")?,
                Path::new(&digest[..2]),
            )?;
            let mut f = regular(&shard, &format!("{digest}.blob"))?;
            let id = identity(&f.metadata()?);
            ensure!(id.2 == size, "size mismatch");
            let mut hash = Sha256::new();
            let mut total = 0u64;
            let mut buf = [0u8; 65536];
            loop {
                let n = f.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                total += n as u64;
                ensure!(total <= size, "size mismatch");
                hash.update(&buf[..n]);
                to.write_all(&buf[..n])?;
            }
            ensure!(
                total == size
                    && hex::encode(hash.finalize()) == digest
                    && identity(&f.metadata()?) == id,
                "content changed or hash mismatch"
            );
            Ok(id)
        };
        work().with_context(|| format!("corrupt artifact object: {digest}"))
    }
    pub fn check_identity(&self) -> Result<()> {
        ensure!(
            same_dir(&self.directory, &physical(&self.directory_path, false)?)?,
            "artifact run changed during verification"
        );
        if let Some(store) = &self.store {
            let current = physical(
                &self
                    .directory_path
                    .parent()
                    .context("missing object store parent")?
                    .join("_artifact-objects"),
                false,
            )?;
            ensure!(
                same_dir(store, &current)?,
                "artifact store changed during verification"
            );
            for (digest, (_, id)) in &self.objects {
                let shard = open_branch(&current, Path::new(&digest[..2]))?;
                ensure!(
                    identity(&regular(&shard, &format!("{digest}.blob"))?.metadata()?) == *id,
                    "corrupt artifact object: {digest}"
                );
            }
        }
        ensure!(
            identity(&regular(&self.directory, &self.name)?.metadata()?) == self.identity,
            "artifact manifest changed during verification"
        );
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verified {
    pub version: u32,
    pub manifest_sha256: String,
    pub files: usize,
    pub payload_bytes: u64,
    pub metadata_bytes: u64,
}

fn verified(run: &Path, expected: Option<&str>) -> Result<(Snapshot, Verified)> {
    let (_, actual) = root(run, "run", false)?.context("missing artifact run")?;
    run_metadata(&actual)?;
    let snapshot = Snapshot::open_checked(&actual.join(MANIFEST), expected)?;
    let usage = output_capacity(actual.parent().context("missing artifact output root")?)?;
    snapshot.check_identity()?;
    let receipt = Verified {
        version: 1,
        manifest_sha256: snapshot.sha256.clone(),
        files: snapshot
            .entries
            .iter()
            .filter(|e| matches!(e.node, Node::File { .. }))
            .count(),
        payload_bytes: usage.payload_bytes,
        metadata_bytes: usage.metadata_bytes,
    };
    let (live, _) = root(run, "run", false)?.context("missing artifact run")?;
    ensure!(
        same_dir(&live, &snapshot.directory)?,
        "artifact run changed during verification"
    );
    Ok((snapshot, receipt))
}
pub fn verify(run: &Path, write: bool) -> Result<Verified> {
    let (snapshot, receipt) = verified(run, None)?;
    if write {
        let bytes = serde_json::to_vec_pretty(&receipt)?;
        super::atomic_file(&snapshot.directory, RECEIPT, &bytes, true, None)?;
    }
    Ok(receipt)
}
fn receipt_hash(dir: &OwnedFd) -> Result<String> {
    let mut file = regular(dir, RECEIPT).context("unverified artifact snapshot")?;
    file.try_lock_shared()
        .context("artifact verification receipt is busy")?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let r: Fields = fields(&bytes).context("unverified artifact snapshot")?;
    ensure!(
        number(&r, Key::Version) == Some(1.0),
        "artifact verification receipt mismatch"
    );
    string(&r, Key::ManifestHash).context("artifact verification receipt mismatch")
}
pub(super) fn flush_guest() -> Result<()> {
    use std::{
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };
    let mut child = Command::new("/bin/sync")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .context("artifact persistence failed")?;
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                ensure!(status.success(), "artifact persistence failed: {status}");
                return Ok(());
            }
            Ok(None) if Instant::now() < end => thread::sleep(Duration::from_millis(25)),
            other => {
                let _ = child.kill();
                let _ = child.wait();
                other.context("artifact persistence failed")?;
                bail!("artifact persistence failed: sync timed out");
            }
        }
    }
}
pub fn acknowledge(source: &Path, path: &Path, cancelled: impl Fn() -> bool) -> Result<()> {
    super::require_guest()?;
    let path = absolute(path)?;
    let run = path.parent().context("missing manifest parent")?;
    let (dir, _) = root(run, "run", false)?.context("missing artifact run")?;
    let expected = receipt_hash(&dir)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("invalid manifest path")?;
    let supplied = regular(&dir, name)?;
    let supplied_identity = identity(&supplied.metadata()?);
    let canonical = regular(&dir, MANIFEST)?;
    if supplied_identity != identity(&canonical.metadata()?) {
        let (bytes, _) = read_at(&dir, name)?;
        ensure!(
            hex::encode(Sha256::digest(bytes)) == expected,
            "artifact verification receipt mismatch"
        );
    }
    let source_path = absolute(source)?;
    let source = physical(&source_path, false).context("redirected artifact source")?;
    let marker = || match fs::statat(&source, PENDING, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(s) => Ok(Some((
            s.st_dev,
            s.st_ino,
            s.st_ctime,
            s.st_ctime_nsec,
            Mode::from_raw_mode(s.st_mode & 0o777),
        ))),
        Err(rustix::io::Errno::NOENT) => Ok(None),
        Err(e) => Err(anyhow::Error::from(e)),
    };
    let before = marker()?;
    let prior = if before.is_some() {
        Some(read_at(&source, PENDING)?.0)
    } else {
        None
    };
    let (snapshot, receipt) = verified(run, Some(&expected))?;
    ensure!(
        receipt.manifest_sha256 == expected && receipt_hash(&dir)? == expected,
        "artifact verification receipt mismatch"
    );
    snapshot.check_identity()?;
    ensure!(
        marker()? == before,
        "artifact acknowledgement was recreated"
    );
    ensure!(
        same_dir(&source, &physical(&source_path, false)?)?,
        "redirected artifact source"
    );
    ensure!(!cancelled(), "artifact acknowledgement cancelled");
    if before.is_some() {
        match fs::unlinkat(&source, PENDING, AtFlags::empty()) {
            Ok(()) | Err(rustix::io::Errno::NOENT) => {}
            Err(e) => return Err(e.into()),
        }
    }
    let persisted = flush_guest().and_then(|()| {
        ensure!(!cancelled(), "artifact acknowledgement cancelled");
        ensure!(
            same_dir(&source, &physical(&source_path, false)?)?,
            "redirected artifact source"
        );
        ensure!(
            marker()?.is_none(),
            "artifact acknowledgement was recreated"
        );
        Ok(())
    });
    if let Err(e) = persisted {
        if let Some(bytes) = prior {
            crate::atomic_file(&source, PENDING, &bytes, false, before.map(|m| m.4))
                .context("could not rearm artifact marker after sync failed")?;
        }
        return Err(e);
    }
    Ok(())
}
