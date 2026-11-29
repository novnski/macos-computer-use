//! Isolated CFPreferences domain for the live settings and category fixture.
use anyhow::{Result, ensure};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

pub(super) struct Preferences {
    pub name: String,
    plist: PathBuf,
    // defaults can commit before it reports an error. Keep cleanup armed until deletion returns.
    imported: bool,
}
impl Preferences {
    pub fn blocked_app(private: &Path, bundle: &str) -> Result<Self> {
        let mut prefs = Self {
            name: format!(
                "dev.novnski.macos-computer-use.worker.rust-blocklist-{}-{}",
                std::process::id(),
                chrono::Utc::now().timestamp_millis()
            ),
            plist: private.join("settings.plist"),
            imported: false,
        };
        prefs.import(&format!("<key>blockedApps</key><array><dict><key>key</key><string>{bundle}</string><key>name</key><string>Batch Fixture</string></dict></array>"))?;
        Ok(prefs)
    }
    pub fn block_finance(&mut self) -> Result<()> {
        self.import("<key>blockFinance</key><true/>")
    }
    fn import(&mut self, setting: &str) -> Result<()> {
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>InterfaceSettings</key><dict>{setting}</dict></dict></plist>"#
        );
        fs::write(&self.plist, xml)?;
        self.imported = true;
        let out = Command::new("/usr/bin/defaults")
            .args(["import", &self.name])
            .arg(&self.plist)
            .output()?;
        ensure!(
            out.status.success(),
            "import fixture preferences: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(())
    }
    fn is_empty(&self) -> Result<bool> {
        let read = Command::new("/usr/bin/defaults")
            .args(["read", &self.name])
            .output()?;
        if read.status.success() {
            // defaults prints an empty OpenStep dictionary as braces and whitespace.
            return Ok(read
                .stdout
                .into_iter()
                .filter(|b| !b.is_ascii_whitespace())
                .eq(*b"{}"));
        }
        let list = Command::new("/usr/bin/defaults").arg("domains").output()?;
        Ok(list.status.success()
            && !String::from_utf8_lossy(&list.stdout)
                .split(',')
                .any(|d| d.trim() == self.name))
    }
    pub fn clear(&mut self) -> Result<()> {
        let out = Command::new("/usr/bin/defaults")
            .args(["delete", &self.name])
            .output()?;
        if !out.status.success() {
            // macOS can retain an empty registered domain after deletion.
            // Check its contents first. If the domain is unreadable, accept only
            // an inventory that explicitly confirms it is absent.
            ensure!(
                self.is_empty()?,
                "could not clear fixture preference domain {}",
                self.name
            );
        }
        self.imported = false;
        Ok(())
    }
}
impl Drop for Preferences {
    fn drop(&mut self) {
        if self.imported {
            let _ = self.clear();
        }
    }
}
