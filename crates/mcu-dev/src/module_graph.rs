//! Declared Rust module ownership and explicit crate/self/super references. This is a
//! syntactic, all-cfg graph: type inference and code emitted by procedural macros are excluded.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use syn::{
    ItemMod, ItemUse, LitStr, Macro, Path as RustPath, UseTree,
    ext::IdentExt,
    visit::{self, Visit},
};

type Graph = BTreeMap<String, BTreeSet<String>>;

#[derive(Default)]
struct References {
    scope: Vec<String>,
    modules: BTreeSet<Vec<String>>,
    children: Vec<(Vec<String>, String, Option<String>)>,
    includes: Vec<(Vec<String>, String)>,
    edges: BTreeSet<(String, String)>,
    unknown_includes: bool,
}

impl References {
    fn record(&mut self, path: &[String]) {
        let Some(source) = self.scope.first() else {
            return;
        };
        let mut parts = path.iter().map(String::as_str).peekable();
        let mut depth = self.scope.len();
        match parts.next() {
            Some("crate") => depth = 0,
            Some("super") => {
                depth = depth.saturating_sub(1);
                while parts.peek() == Some(&"super") {
                    parts.next();
                    depth = depth.saturating_sub(1);
                }
            }
            Some("self") => {}
            _ => return,
        }
        if depth == 0
            && let Some(dest) = parts.next()
            && dest != source
        {
            self.edges.insert((source.clone(), dest.to_owned()));
        }
    }

    fn use_tree(&mut self, prefix: &mut Vec<String>, tree: &UseTree) {
        match tree {
            UseTree::Path(p) => {
                prefix.push(p.ident.unraw().to_string());
                self.use_tree(prefix, &p.tree);
                prefix.pop();
            }
            UseTree::Group(g) => {
                for item in &g.items {
                    self.use_tree(prefix, item);
                }
            }
            leaf => {
                let name = match leaf {
                    UseTree::Name(n) => Some(n.ident.unraw().to_string()),
                    UseTree::Rename(r) => Some(r.ident.unraw().to_string()),
                    _ => None,
                };
                if let Some(n) = name {
                    prefix.push(n);
                    self.record(prefix);
                    prefix.pop();
                } else {
                    self.record(prefix);
                }
            }
        }
    }
}

impl<'ast> Visit<'ast> for References {
    fn visit_item_mod(&mut self, item: &'ast ItemMod) {
        let name = item.ident.unraw().to_string();
        if let Some((_, items)) = &item.content {
            self.scope.push(name);
            self.modules.insert(self.scope.clone());
            for child in items {
                self.visit_item(child);
            }
            self.scope.pop();
        } else {
            let explicit = item.attrs.iter().find_map(|attr| {
                if !attr.path().is_ident("path") {
                    return None;
                }
                let syn::Meta::NameValue(m) = &attr.meta else {
                    return None;
                };
                let syn::Expr::Lit(lit) = &m.value else {
                    return None;
                };
                let syn::Lit::Str(path) = &lit.lit else {
                    return None;
                };
                Some(path.value())
            });
            self.children.push((self.scope.clone(), name, explicit));
        }
    }
    fn visit_item_use(&mut self, item: &'ast ItemUse) {
        self.use_tree(&mut Vec::new(), &item.tree);
    }
    fn visit_path(&mut self, path: &'ast RustPath) {
        self.record(
            &path
                .segments
                .iter()
                .map(|s| s.ident.unraw().to_string())
                .collect::<Vec<_>>(),
        );
        visit::visit_path(self, path);
    }
    fn visit_macro(&mut self, mac: &'ast Macro) {
        if mac.path.is_ident("include") {
            match mac.parse_body::<LitStr>() {
                Ok(path) => self.includes.push((self.scope.clone(), path.value())),
                Err(_) => self.unknown_includes = true,
            }
        }
    }
}

#[derive(Default)]
struct Target {
    owners: BTreeMap<PathBuf, BTreeSet<Vec<String>>>,
    active: BTreeSet<PathBuf>,
    seen: BTreeSet<(PathBuf, Vec<String>)>,
    modules: BTreeSet<Vec<String>>,
    edges: BTreeMap<(String, String), PathBuf>,
}
impl Target {
    fn load(
        &mut self,
        root: &Path,
        file: PathBuf,
        scope: Vec<String>,
        mod_dir: PathBuf,
    ) -> Result<()> {
        let file = file
            .canonicalize()
            .with_context(|| format!("resolve {}", file.display()))?;
        ensure!(
            file.starts_with(root),
            "Rust source outside workspace: {}",
            file.display()
        );
        ensure!(
            !self.active.contains(&file),
            "recursive Rust source inclusion: {}",
            file.display()
        );
        if !self.seen.insert((file.clone(), scope.clone())) {
            return Ok(());
        }
        self.active.insert(file.clone());
        let parent = file.parent().context("missing Rust source directory")?;
        let src = fs::read_to_string(&file).with_context(|| format!("read {}", file.display()))?;
        let ast = syn::parse_file(&src).with_context(|| format!("parse {}", file.display()))?;
        let mut refs = References {
            scope: scope.clone(),
            ..Default::default()
        };
        refs.visit_file(&ast);
        ensure!(
            !refs.unknown_includes,
            "nonliteral Rust include in {}",
            file.display()
        );
        let owners = self.owners.entry(file.clone()).or_default();
        owners.insert(scope.clone());
        owners.extend(refs.modules.iter().cloned());
        self.modules.insert(scope.clone());
        self.modules.extend(refs.modules);
        for edge in refs.edges {
            self.edges.entry(edge).or_insert_with(|| file.clone());
        }
        for (owner, rel) in refs.includes {
            let dir = mod_dir.join(owner[scope.len()..].iter().collect::<PathBuf>());
            self.load(root, parent.join(rel), owner, dir)?;
        }
        for (mut owner, name, explicit) in refs.children {
            let dir = mod_dir.join(owner[scope.len()..].iter().collect::<PathBuf>());
            let child = if let Some(path) = explicit {
                if owner == scope {
                    parent.join(path)
                } else {
                    dir.join(path)
                }
            } else {
                let flat = dir.join(format!("{name}.rs"));
                let nested = dir.join(&name).join("mod.rs");
                match (flat.is_file(), nested.is_file()) {
                    (true, false) => flat,
                    (false, true) => nested,
                    _ => bail!("ambiguous or missing mod {name} in {}", file.display()),
                }
            };
            let child_parent = child.parent().context("missing child module directory")?;
            let child_dir = if child.file_name().is_some_and(|n| n == "mod.rs") {
                child_parent.to_owned()
            } else {
                child_parent.join(child.file_stem().context("missing module stem")?)
            };
            owner.push(name);
            self.load(root, child, owner, child_dir)?;
        }
        self.active.remove(&file);
        Ok(())
    }
}

fn reachable<'a>(start: &'a String, graph: &'a Graph) -> BTreeSet<&'a String> {
    let mut seen = BTreeSet::new();
    let mut todo = vec![start];
    while let Some(node) = todo.pop() {
        if seen.insert(node)
            && let Some(deps) = graph.get(node)
        {
            todo.extend(deps);
        }
    }
    seen
}

pub(super) fn report(root: &Path, targets: &[(String, PathBuf)], check: bool) -> Result<Value> {
    let mut files = BTreeMap::<PathBuf, BTreeSet<String>>::new();
    let mut graph = Graph::new();
    let mut reverse = Graph::new();
    let mut witnesses = BTreeMap::new();
    for (target, file) in targets {
        let mut scan = Target::default();
        scan.load(
            root,
            file.clone(),
            vec![],
            file.parent()
                .context("missing target directory")?
                .to_owned(),
        )?;
        let qualified = |module: &str| format!("{target}::{module}");
        let top: BTreeSet<_> = scan.modules.iter().filter_map(|m| m.first()).collect();
        for name in &top {
            graph.entry(qualified(name)).or_default();
        }
        for (file, scopes) in scan.owners {
            let owners = files
                .entry(file.strip_prefix(root)?.to_owned())
                .or_default();
            for scope in scopes {
                owners.insert(if scope.is_empty() {
                    target.clone()
                } else {
                    qualified(&scope.join("::"))
                });
            }
        }
        for ((source, dest), file) in scan.edges {
            if !top.contains(&dest) {
                continue;
            }
            let a = qualified(&source);
            let b = qualified(&dest);
            graph.entry(a.clone()).or_default().insert(b.clone());
            reverse.entry(b.clone()).or_default().insert(a.clone());
            witnesses.insert(format!("{a} -> {b}"), file.strip_prefix(root)?.to_owned());
        }
    }
    let mut done = BTreeSet::new();
    let mut cycles = BTreeSet::new();
    for node in graph.keys() {
        if done.contains(node) {
            continue;
        }
        let forward = reachable(node, &graph);
        let backwards = reachable(node, &reverse);
        let component: BTreeSet<_> = forward
            .intersection(&backwards)
            .map(|s| (**s).clone())
            .collect();
        done.extend(component.iter().cloned());
        if component.len() > 1 {
            cycles.insert(component);
        }
    }
    if check {
        let path = root.join("contracts/architecture/open-module-cycles.json");
        let known: BTreeSet<BTreeSet<String>> = serde_json::from_slice(&fs::read(&path)?)?;
        ensure!(
            cycles == known,
            "module cycle inventory changed; inspect mcu-dev architecture --modules. New or enlarged: {:?}; removed or reduced: {:?}",
            cycles.difference(&known).collect::<Vec<_>>(),
            known.difference(&cycles).collect::<Vec<_>>()
        );
    }
    let listing = Command::new("git")
        .current_dir(root)
        .args([
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "crates",
        ])
        .output()?;
    ensure!(listing.status.success(), "cannot list workspace Rust files");
    let mut unmapped = BTreeSet::new();
    for path in std::str::from_utf8(&listing.stdout)?
        .split_terminator('\0')
        .map(Path::new)
    {
        if path.extension().is_some_and(|ext| ext == "rs")
            && root.join(path).is_file()
            && !files.contains_key(path)
        {
            unmapped.insert(path.to_owned());
        }
    }
    Ok(
        json!({"files":files,"dependencies":graph,"edgeWitnesses":witnesses,"cycles":cycles,"unmappedRustFiles":unmapped}),
    )
}
