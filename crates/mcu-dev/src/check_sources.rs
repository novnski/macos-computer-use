use std::{fs, path::Path};

use anyhow::{Context, Result, bail};
use regex::Regex;

const CHROME_FLAGS: [&str; 2] = ["--use-mock-keychain", "--password-store=basic"];
const FIXTURE_EXCEPTION: &str = "check-test-fixtures:";

struct Scanner {
    browser_name: Regex,
    browser_launch: Regex,
    raised_level: Regex,
    ad_hoc: Regex,
    failures: Vec<String>,
}

impl Scanner {
    fn visit(&mut self, root: &Path, directory: &Path, section: &str, chrome: bool) -> Result<()> {
        let location = root.join(directory);
        let entries =
            fs::read_dir(&location).with_context(|| format!("read {}", location.display()))?;
        for entry in entries {
            let entry = entry.with_context(|| format!("read entry in {}", location.display()))?;
            let name = entry.file_name();
            let path = directory.join(&name);
            let name = name.to_string_lossy();
            let file_type = entry
                .file_type()
                .with_context(|| format!("inspect {}", path.display()))?;
            if file_type.is_dir() {
                if !matches!(
                    name.as_ref(),
                    "node_modules" | "build" | "dist" | "artifacts"
                ) {
                    // The browser guard excludes the OSWorld venv. Fixture rules still apply there.
                    let chrome = chrome && name != ".venv-osworld";
                    if chrome || matches!(section, "e2e" | "eval") {
                        self.visit(root, &path, section, chrome)?;
                    }
                }
                continue;
            }
            let ext = name.rsplit_once('.').map(|(_, extension)| extension);
            let browser = chrome && matches!(ext, Some("ts" | "js" | "mjs"));
            let window = section == "e2e" && matches!(ext, Some("swift" | "html" | "js" | "ts"));
            let signing = matches!(section, "e2e" | "eval") && ext == Some("ts");
            if !(browser || window || signing) {
                continue;
            }
            let full_path = root.join(&path);
            if !file_type.is_file()
                && !fs::metadata(&full_path)
                    .with_context(|| format!("inspect {}", path.display()))?
                    .is_file()
            {
                bail!("expected a source file at {}", path.display());
            }
            let bytes = fs::read(&full_path).with_context(|| format!("read {}", path.display()))?;
            let text = String::from_utf8_lossy(&bytes);
            if browser {
                self.check_browser(&path, &text);
            }
            if window || signing {
                self.check_fixture(&path, &text, window, signing);
            }
        }
        Ok(())
    }

    fn check_browser(&mut self, path: &Path, text: &str) {
        if text.contains("check-chrome-launches: no launch")
            || !self.browser_name.is_match(text)
            || !self.browser_launch.is_match(text)
        {
            return;
        }
        let missing: Vec<_> = CHROME_FLAGS
            .into_iter()
            .filter(|flag| !text.contains(flag))
            .collect();
        let reason = if !missing.is_empty() {
            missing.join(" and ")
        } else if text.contains("ignoreDefaultArgs") {
            "Playwright's default flags (ignoreDefaultArgs)".to_owned()
        } else {
            return;
        };
        self.failures.push(format!(
            "{}: launches Chrome without {reason}",
            path.display()
        ));
    }

    fn check_fixture(&mut self, path: &Path, text: &str, window: bool, signing: bool) {
        let mut previous_exception = false;
        for (index, line) in text.split('\n').enumerate() {
            let exception = line.contains(FIXTURE_EXCEPTION);
            if !exception && !previous_exception {
                if window && self.raised_level.is_match(line) {
                    self.failures.push(format!(
                        "{}:{}: fixture window above the normal level would cover the user's apps",
                        path.display(),
                        index + 1
                    ));
                }
                if signing && self.ad_hoc.is_match(line) {
                    self.failures.push(format!(
                        "{}:{}: ad-hoc signing (use signForTests from e2e/sign.ts)",
                        path.display(),
                        index + 1
                    ));
                }
            }
            previous_exception = exception;
        }
    }
}

pub fn run(root: &Path) -> Result<()> {
    super::selection::check_registry(root)?;
    // These rules match JavaScript source. Its whitespace includes BOM and excludes U+0085.
    let source_regex = |pattern: &str| {
        Regex::new(&pattern.replace(r"\s", r"[\p{Zs}\t-\r\u{2028}\u{2029}\u{feff}]"))
    };
    let mut scanner = Scanner {
        browser_name: Regex::new(
            r"Google Chrome for Testing|Chromium\.app|chrome-mac|ms-playwright|Electron\.app|buildElectronFixture",
        )?,
        browser_launch: source_regex(
            r#"(?-u:\b)(spawn|execFile|execFileSync|spawnSync|Bun\.spawn)\s*\(|["']open["']|\.launch\(|launchPersistentContext\("#,
        )?,
        raised_level: source_regex(
            r"\.level\s*=\s*\.(floating|statusBar|modalPanel|popUpMenu|screenSaver|mainMenu|dock|torn)|NSWindow\.Level\(rawValue|CGWindowLevelForKey|alwaysOnTop",
        )?,
        ad_hoc: source_regex(r#"["']--sign["']\s*,\s*["']-["']"#)?,
        failures: Vec::new(),
    };
    for section in ["src", "e2e", "scripts", "eval"] {
        scanner.visit(root, Path::new(section), section, true)?;
    }
    if !scanner.failures.is_empty() {
        scanner.failures.sort();
        bail!("{}", scanner.failures.join("\n"));
    }
    println!("Chrome launch flags: ok\nTest fixture safety: ok");
    Ok(())
}
