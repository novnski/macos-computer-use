//! Serialize guest exports and publish fully populated files without overwriting an existing name.
use crate::{DIRECTORY, directories::same_dir, temporary};
use anyhow::{Context, Result, ensure};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, Mode, OFlags},
};
use std::fs::File;

const LOCK: &str = "_artifact-export.lock";

pub(super) struct Lock<'a> {
    root: &'a OwnedFd,
    dir: OwnedFd,
    released: bool,
}
impl<'a> Lock<'a> {
    pub(super) fn acquire(root: &'a OwnedFd) -> Result<Self> {
        fs::mkdirat(root, LOCK, Mode::from_raw_mode(0o777))
            .context("artifact export lock unavailable")?;
        Ok(Self {
            root,
            dir: fs::openat(root, LOCK, DIRECTORY, Mode::empty())?,
            released: false,
        })
    }
    pub(super) fn check(&self) -> Result<()> {
        ensure!(
            same_dir(
                &self.dir,
                &fs::openat(self.root, LOCK, DIRECTORY, Mode::empty())?
            )?,
            "artifact export lock changed"
        );
        Ok(())
    }
    pub(super) fn release(&mut self) -> Result<()> {
        self.check()?;
        fs::unlinkat(self.root, LOCK, AtFlags::REMOVEDIR)?;
        self.released = true;
        Ok(())
    }
}
impl Drop for Lock<'_> {
    fn drop(&mut self) {
        if !self.released {
            let _ = self.release();
        }
    }
}

// Publish a fully populated temporary without overwriting any existing name.
pub(super) fn publish(
    dir: &OwnedFd,
    name: &str,
    mode: Mode,
    fill: impl FnOnce(&mut File) -> Result<()>,
) -> Result<File> {
    let (temp, mut f) = temporary(dir, mode)?;
    let id = fs::fstat(&f)?;
    let owned = |path: &str| -> Result<bool> {
        let named = fs::statat(dir, path, AtFlags::SYMLINK_NOFOLLOW)
            .with_context(|| format!("reading published name {path}"))?;
        Ok((id.st_dev, id.st_ino) == (named.st_dev, named.st_ino))
    };
    let mut linked = false;
    let result = (|| -> Result<File> {
        fill(&mut f).context("writing staged artifact")?;
        ensure!(owned(&temp)?, "artifact staging changed during export");
        fs::linkat(dir, temp.as_str(), dir, name, AtFlags::empty())
            .context("linking staged artifact")?;
        linked = true;
        // VirtioFS resolves fstat through the name used to open the file.
        // Keep a descriptor opened under the name that survives staging cleanup.
        let published = File::from(fs::openat(
            dir,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )?);
        let actual = fs::fstat(&published)?;
        ensure!(
            (id.st_dev, id.st_ino) == (actual.st_dev, actual.st_ino),
            "artifact publication changed during export"
        );
        Ok(published)
    })();
    let removed = (|| -> Result<()> {
        ensure!(owned(&temp)?, "artifact staging changed during export");
        fs::unlinkat(dir, temp.as_str(), AtFlags::empty())?;
        Ok(())
    })();
    match result.and_then(|published| removed.map(|()| published)) {
        Ok(published) => Ok(published),
        Err(error) => {
            if linked && owned(name)? {
                fs::unlinkat(dir, name, AtFlags::empty())
                    .context("rolling back artifact publication")?;
            }
            Err(error)
        }
    }
}
