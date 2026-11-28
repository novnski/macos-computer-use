//! Declared Rust module ownership and explicit crate/self/super references. This is a
//! syntactic, all-cfg graph: type inference and code emitted by procedural macros are excluded.
use anyhow::{Context, Result, bail, ensure};
use proc_macro2::{TokenStream, TokenTree};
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

#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
struct ModuleDir {
    // Normal child search in foo.rs starts under foo/. A path attribute starts beside foo.rs.
    plain: PathBuf,
    attributed: PathBuf,
}
impl ModuleDir {
    fn same(dir: &Path) -> Self {
        Self {
            plain: dir.into(),
            attributed: dir.into(),
        }
    }
}

fn path_value(meta: &syn::Meta) -> Option<String> {
    if !meta.path().is_ident("path") {
        return None;
    }
    let syn::Meta::NameValue(n) = meta else {
        return None;
    };
    let syn::Expr::Lit(lit) = &n.value else {
        return None;
    };
    let syn::Lit::Str(value) = &lit.lit else {
        return None;
    };
    Some(value.value())
}

fn conditional_paths(meta: &syn::Meta, values: &mut Vec<String>) -> Result<()> {
    if let Some(path) = path_value(meta) {
        values.push(path);
    } else if let syn::Meta::List(list) = meta
        && list.path.is_ident("cfg_attr")
    {
        let attrs = list.parse_args_with(
            syn::punctuated::Punctuated::<syn::Meta, syn::Token![,]>::parse_terminated,
        )?;
        for attr in attrs.into_iter().skip(1) {
            conditional_paths(&attr, values)?;
        }
    }
    Ok(())
}

#[derive(Default)]
struct References {
    scope: Vec<String>,
    modules: BTreeSet<Vec<String>>,
    directories: Vec<ModuleDir>,
    children: Vec<(Vec<String>, PathBuf, ModuleDir)>,
    error: Option<anyhow::Error>,
    includes: Vec<(Vec<String>, String)>,
    edges: BTreeSet<(String, String)>,
    unknown_includes: bool,
    absent_overrides: BTreeSet<PathBuf>,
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

impl References {
    fn module(&mut self, item: &ItemMod) -> Result<()> {
        let name = item.ident.unraw().to_string();
        let mut conditional = Vec::new();
        let mut plain = None;
        for attr in &item.attrs {
            if attr.path().is_ident("path") {
                plain = Some(path_value(&attr.meta).context("expected a literal module path")?);
            } else if attr.path().is_ident("cfg_attr") {
                conditional_paths(&attr.meta, &mut conditional)?;
            }
        }
        let alternatives: BTreeSet<_> = std::iter::once(plain)
            .chain(conditional.into_iter().map(Some))
            .collect();
        self.scope.push(name.clone());
        self.modules.insert(self.scope.clone());
        if let Some((_, items)) = &item.content {
            let mut dirs = BTreeSet::new();
            for dir in &self.directories {
                for override_path in &alternatives {
                    let nested = match override_path {
                        Some(path) => dir.attributed.join(path),
                        None => dir.plain.join(&name),
                    };
                    dirs.insert(ModuleDir::same(&nested));
                }
            }
            let previous = std::mem::replace(&mut self.directories, dirs.into_iter().collect());
            for child in items {
                self.visit_item(child);
            }
            self.directories = previous;
        } else {
            let start = self.children.len();
            for dir in &self.directories {
                for override_path in &alternatives {
                    let (file, child_dir) = if let Some(path) = override_path {
                        let file = dir.attributed.join(path);
                        let owner =
                            ModuleDir::same(file.parent().context("module file has no parent")?);
                        (file, owner)
                    } else {
                        let flat = dir.plain.join(format!("{name}.rs"));
                        let nested = dir.plain.join(&name).join("mod.rs");
                        match (flat.is_file(), nested.is_file()) {
                            (true, false) => (
                                flat,
                                ModuleDir {
                                    plain: dir.plain.join(&name),
                                    attributed: dir.plain.clone(),
                                },
                            ),
                            (false, true) => (nested, ModuleDir::same(&dir.plain.join(&name))),
                            (true, true) => bail!(
                                "both {} and {} define mod {name}",
                                flat.display(),
                                nested.display()
                            ),
                            (false, false) => continue,
                        }
                    };
                    if file.is_file() {
                        self.children.push((self.scope.clone(), file, child_dir));
                    } else {
                        self.absent_overrides.insert(file);
                    }
                }
            }
            ensure!(
                self.children.len() != start,
                "no file found for mod {}",
                self.scope.join("::")
            );
        }
        self.scope.pop();
        Ok(())
    }

    fn macro_paths(&mut self, input: TokenStream) {
        // Macro input is not an Expr AST (e.g. json! and tokio::select!). Visit nested groups
        // and qualified paths as written. Literals are opaque. No macro code is executed.
        let tokens: Vec<_> = input.into_iter().collect();
        for (i, token) in tokens.iter().enumerate() {
            match token {
                TokenTree::Group(group) => {
                    if let [.., TokenTree::Ident(name), TokenTree::Punct(bang)] = &tokens[..i]
                        && name == "stringify"
                        && bang.as_char() == '!'
                    {
                        continue;
                    }
                    self.macro_paths(group.stream());
                }
                TokenTree::Ident(first)
                    if first == "crate" || first == "super" || first == "self" =>
                {
                    let mut path = vec![first.to_string()];
                    let mut tail = &tokens[i + 1..];
                    while let [
                        TokenTree::Punct(a),
                        TokenTree::Punct(b),
                        TokenTree::Ident(name),
                        rest @ ..,
                    ] = tail
                    {
                        if a.as_char() != ':' || b.as_char() != ':' {
                            break;
                        }
                        path.push(name.unraw().to_string());
                        tail = rest;
                    }
                    self.record(&path);
                }
                _ => {}
            }
        }
    }
}
impl<'ast> Visit<'ast> for References {
    fn visit_item_mod(&mut self, item: &'ast ItemMod) {
        if self.error.is_none()
            && let Err(error) = self.module(item)
        {
            self.error = Some(error);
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
        self.visit_path(&mac.path);
        if mac.path.is_ident("include") {
            match mac.parse_body::<LitStr>() {
                Ok(path) => self.includes.push((self.scope.clone(), path.value())),
                Err(_) => self.unknown_includes = true,
            }
        } else if !mac
            .path
            .segments
            .last()
            .is_some_and(|name| name.ident == "stringify")
        {
            self.macro_paths(mac.tokens.clone());
        }
    }
}

#[derive(Default)]
struct Target {
    owners: BTreeMap<PathBuf, BTreeSet<Vec<String>>>,
    absent_overrides: BTreeSet<PathBuf>,
    active: BTreeSet<PathBuf>,
    seen: BTreeSet<(PathBuf, Vec<String>, ModuleDir)>,
    modules: BTreeSet<Vec<String>>,
    edges: BTreeMap<(String, String), PathBuf>,
}
impl Target {
    fn load(
        &mut self,
        root: &Path,
        file: PathBuf,
        scope: Vec<String>,
        mod_dir: ModuleDir,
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
        if !self
            .seen
            .insert((file.clone(), scope.clone(), mod_dir.clone()))
        {
            return Ok(());
        }
        self.active.insert(file.clone());
        let parent = file.parent().context("missing Rust source directory")?;
        let src = fs::read_to_string(&file).with_context(|| format!("read {}", file.display()))?;
        let mut refs = References {
            scope: scope.clone(),
            directories: vec![mod_dir],
            ..Default::default()
        };
        match syn::parse_file(&src) {
            Ok(ast) => refs.visit_file(&ast),
            Err(file_error) => match syn::parse_str::<syn::Expr>(&src) {
                Ok(expression) => refs.visit_expr(&expression),
                Err(_) => {
                    return Err(file_error).with_context(|| format!("parse {}", file.display()));
                }
            },
        }
        if let Some(error) = refs.error {
            return Err(error).with_context(|| format!("scan {}", file.display()));
        }
        ensure!(
            !refs.unknown_includes,
            "nonliteral Rust include in {}",
            file.display()
        );
        self.absent_overrides.extend(refs.absent_overrides);
        let owners = self.owners.entry(file.clone()).or_default();
        owners.insert(scope.clone());
        owners.extend(refs.modules.iter().cloned());
        self.modules.insert(scope.clone());
        self.modules.extend(refs.modules);
        for edge in refs.edges {
            self.edges.entry(edge).or_insert_with(|| file.clone());
        }
        for (owner, rel) in refs.includes {
            let source = parent.join(rel);
            let dir = ModuleDir::same(source.parent().context("include has no directory")?);
            self.load(root, source, owner, dir)?;
        }
        for (owner, child, dir) in refs.children {
            self.load(root, child, owner, dir)?;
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
    let mut absent_overrides = BTreeSet::new();
    for (target, file) in targets {
        let mut scan = Target::default();
        scan.load(
            root,
            file.clone(),
            vec![],
            ModuleDir::same(file.parent().context("missing target directory")?),
        )?;
        let qualified = |module: &str| format!("{target}::{module}");
        let top: BTreeSet<_> = scan.modules.iter().filter_map(|m| m.first()).collect();
        for name in &top {
            graph.entry(qualified(name)).or_default();
        }
        for file in scan.absent_overrides {
            absent_overrides.insert(file.strip_prefix(root)?.to_owned());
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
    if check && !absent_overrides.is_empty() {
        eprintln!(
            "{} conditional module paths are absent; inspect architecture --modules for the source coverage limit",
            absent_overrides.len()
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
        json!({"files":files,"dependencies":graph,"edgeWitnesses":witnesses,"cycles":cycles,"unmappedRustFiles":unmapped,"absentConditionalPaths":absent_overrides}),
    )
}
