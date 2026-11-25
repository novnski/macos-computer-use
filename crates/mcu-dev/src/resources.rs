use anyhow::{Context, Result, ensure};
use std::fs;
use std::path::Path;
use std::process::Command;

const WORKER_INFO: &str = concat!(
    "<key>LSUIElement</key><true/>",
    "<key>CFBundleIconName</key><string>AppIcon</string>",
    "<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>"
);
const SCRIPTS_INFO: &str = concat!(
    "<key>LSBackgroundOnly</key><true/>",
    "<key>NSAppleEventsUsageDescription</key><string>macOS Computer Use runs the scripts you allow against this app.</string>",
    "<key>NSCalendarsUsageDescription</key><string>Run scripts you allow against Calendar.</string>",
    "<key>NSCalendarsFullAccessUsageDescription</key><string>Run scripts you allow that read and change Calendar events.</string>",
    "<key>NSRemindersUsageDescription</key><string>Run scripts you allow against Reminders.</string>",
    "<key>NSRemindersFullAccessUsageDescription</key><string>Run scripts you allow that read and change reminders.</string>",
    "<key>NSContactsUsageDescription</key><string>Run scripts you allow against Contacts.</string>",
    "<key>NSPhotoLibraryUsageDescription</key><string>Run scripts you allow against Photos.</string>",
    "<key>NSAppleMusicUsageDescription</key><string>Run scripts you allow against Music.</string>"
);

fn info_plist(
    identifier: &str,
    name: &str,
    executable: &str,
    version: &str,
    build_id: &str,
    extra: &str,
) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\"><plist version=\"1.0\"><dict>\
<key>CFBundleIdentifier</key><string>{identifier}</string>\
<key>CFBundleName</key><string>{name}</string>\
<key>CFBundleExecutable</key><string>{executable}</string>\
<key>CFBundlePackageType</key><string>APPL</string>\
<key>CFBundleVersion</key><string>1</string>\
<key>CFBundleShortVersionString</key><string>{version}</string>\
<key>MacOSComputerUseBuildID</key><string>{build_id}</string>\
<key>LSMinimumSystemVersion</key><string>14.2</string>{extra}</dict></plist>"
    )
}

fn run(command: &mut Command, description: &str) -> Result<()> {
    let status = command.status().with_context(|| description.to_owned())?;
    ensure!(status.success(), "{description}: {status}");
    Ok(())
}

fn copy_skills(source: &Path, destination: &Path) -> Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_skills(&entry.path(), &target)?;
        } else {
            ensure!(
                kind.is_file(),
                "Unsupported skill resource: {}",
                entry.path().display()
            );
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

pub fn stage(root: &Path, app: &Path, staging: &Path, version: &str, build_id: &str) -> Result<()> {
    let contents = app.join("Contents");
    let resources = contents.join("Resources");
    let helper = contents.join("Helpers/macOS Computer Use Scripts.app/Contents");
    fs::create_dir_all(&resources)?;
    fs::create_dir_all(&helper)?;
    fs::write(
        contents.join("Info.plist"),
        info_plist(
            "dev.novnski.macos-computer-use.worker",
            "macOS Computer Use Worker",
            "macos-computer-use-worker",
            version,
            build_id,
            WORKER_INFO,
        ),
    )?;
    fs::write(
        helper.join("Info.plist"),
        info_plist(
            "dev.novnski.macos-computer-use.scripts",
            "macOS Computer Use Scripts",
            "macos-computer-use-scripts",
            version,
            build_id,
            SCRIPTS_INFO,
        ),
    )?;
    fs::write(
        staging.join("scripts.entitlements"),
        r#"<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.automation.apple-events</key><true/></dict></plist>"#,
    )?;
    run(
        Command::new("xcrun")
            .arg("actool")
            .arg(root.join("assets/AppIcon.icon"))
            .arg("--compile")
            .arg(&resources)
            .args([
                "--platform",
                "macosx",
                "--minimum-deployment-target",
                "14.2",
                "--app-icon",
                "AppIcon",
                "--output-partial-info-plist",
            ])
            .arg(staging.join("icon-partial.plist")),
        "Compile application icon",
    )?;
    copy_skills(&root.join("skills"), &resources.join("mcp/skills"))
}
