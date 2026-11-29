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
    let mut links = HashMap::new();
    for e in entries {
        if let Node::Link(target) = &e.node {
            let target = Path::new(target);
            ensure!(!target.is_absolute(), "unsafe artifact link");
            let cwd = dest.join(e.path.parent().unwrap_or(Path::new("")));
            let lexical = absolute(&cwd.join(target))?;
            let inside = lexical.strip_prefix(dest).ok();
            // The original policy also refused relative results starting with two dots.
            ensure!(
                inside.is_some_and(|p| !p.as_os_str().as_encoded_bytes().starts_with(b"..")),
                "unsafe artifact link"
            );
            links.insert(e.path.as_path(), target);
        }
    }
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
                        if let Some((&child, &target)) = links.get_key_value(rel) {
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
                            cwd.pop();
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
