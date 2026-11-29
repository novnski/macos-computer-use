//! Open snapshot directories component by component without following links.
use crate::DIRECTORY;
use anyhow::{Context, Result, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, Mode},
};
use std::path::{Component, Path};

pub(super) fn physical(path: &Path, create: bool) -> Result<OwnedFd> {
    walk(path, create, None)
}

pub(super) fn output_parent(path: &Path, source: &OwnedFd) -> Result<OwnedFd> {
    walk(path, true, Some(source))
}

fn walk(path: &Path, create: bool, excluded: Option<&OwnedFd>) -> Result<OwnedFd> {
    let mut dir = fs::open("/", DIRECTORY, Mode::empty())?;
    let outside_source = |dir: &OwnedFd| -> Result<()> {
        if let Some(source) = excluded {
            ensure!(
                !same_dir(dir, source)?,
                "artifact output must be outside source"
            );
        }
        Ok(())
    };
    outside_source(&dir)?;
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
            outside_source(&dir)?;
        }
    }
    Ok(dir)
}
pub(super) fn same_dir(a: &OwnedFd, b: &OwnedFd) -> Result<bool> {
    let a = fs::fstat(a)?;
    let b = fs::fstat(b)?;
    Ok((a.st_dev, a.st_ino) == (b.st_dev, b.st_ino))
}
