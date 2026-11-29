//! Resolve references against the manifest, without following host filesystem links.
use crate::{
    absolute,
    snapshot::{Entry, Node},
};
use anyhow::{Result, ensure};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};
enum Step<'a> {
    Part(Component<'a>),
    Finish(&'a Path),
}
pub(super) fn validate(entries: &[Entry], dest: &Path) -> Result<()> {
    for e in entries {
        if let Node::Link(target) = &e.node {
            let target = Path::new(target);
            ensure!(!target.is_absolute(), "unsafe artifact link");
            let cwd = dest.join(e.path.parent().unwrap_or(Path::new("")));
            let lexical = absolute(&cwd.join(target))?;
            ensure!(
                lexical
                    .strip_prefix(dest)
                    .ok()
                    .is_some_and(|p| !p.as_os_str().as_encoded_bytes().starts_with(b"..")),
                "unsafe artifact link"
            );
        }
    }
    Ok(())
}

pub(super) fn validate_staged(
    entries: &[Entry],
    dest: &Path,
    root: &rustix::fd::OwnedFd,
) -> Result<()> {
    use rustix::fs::{self, AtFlags, FileType};
    let mut links = HashMap::new();
    let mut by_inode = HashMap::new();
    for e in entries {
        if let Node::Link(target) = &e.node {
            let p = crate::open_branch(root, e.path.parent().unwrap_or(Path::new("")))?;
            let meta = fs::statat(&p, e.path.file_name().unwrap(), AtFlags::SYMLINK_NOFOLLOW)?;
            ensure!(
                FileType::from_raw_mode(meta.st_mode) == FileType::Symlink,
                "staged link changed"
            );
            by_inode.insert((meta.st_dev, meta.st_ino), e.path.as_path());
            links.insert(e.path.as_path(), Path::new(target));
        }
    }
    // A lookup on the actual destination volume accounts for its case and
    // Unicode equivalences. Never traverse through a link in the underlying OS.
    let lookup = |rel: &Path| -> Result<Option<&Path>> {
        let p = match crate::open_branch(root, rel.parent().unwrap_or(Path::new(""))) {
            Ok(p) => p,
            Err(e)
                if e.downcast_ref::<rustix::io::Errno>()
                    .is_some_and(|n| crate::missing(*n)) =>
            {
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        let Some(name) = rel.file_name() else {
            return Ok(None);
        };
        let st = match fs::statat(&p, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(s) => s,
            Err(e) if crate::missing(e) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if FileType::from_raw_mode(st.st_mode) != FileType::Symlink {
            return Ok(None);
        }
        by_inode
            .get(&(st.st_dev, st.st_ino))
            .copied()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("staged link changed"))
    };
    // None denotes an internal cycle: the OS cannot resolve a referent for it.
    let mut cache: HashMap<&Path, Option<PathBuf>> = HashMap::new();
    for (&link, &target) in &links {
        if cache.contains_key(link) {
            continue;
        }
        let mut cwd = dest.join(link.parent().unwrap_or(Path::new("")));
        let mut active = HashSet::from([link]);
        let mut todo = vec![Step::Finish(link)];
        todo.extend(target.components().rev().map(Step::Part));
        while let Some(step) = todo.pop() {
            match step {
                Step::Finish(path) => {
                    ensure!(cwd.starts_with(dest), "unsafe artifact link");
                    active.remove(path);
                    cache.insert(path, Some(cwd.clone()));
                }
                Step::Part(Component::ParentDir) => {
                    cwd.pop();
                }
                Step::Part(Component::CurDir) => {}
                Step::Part(Component::Normal(n)) => {
                    cwd.push(n);
                    if let Ok(rel) = cwd.strip_prefix(dest) {
                        if let Some(child) = lookup(rel)? {
                            let target = links[child];
                            if let Some(Some(result)) = cache.get(child) {
                                cwd = result.clone();
                                continue;
                            }
                            if cache.contains_key(child) || !active.insert(child) {
                                for stuck in active.drain() {
                                    cache.insert(stuck, None);
                                }
                                break;
                            }
                            cwd = dest.join(child.parent().unwrap_or(Path::new("")));
                            todo.push(Step::Finish(child));
                            todo.extend(target.components().rev().map(Step::Part));
                        }
                    } else {
                        ensure!(dest.starts_with(&cwd), "unsafe artifact link");
                    }
                }
                _ => anyhow::bail!("unsafe artifact link"),
            }
        }
    }
    Ok(())
}
