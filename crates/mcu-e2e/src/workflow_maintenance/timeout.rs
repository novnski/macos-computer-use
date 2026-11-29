//! Per-suite deadline. A suite that printed a passing summary and then hung, with
//! a child of its own, is ended with its whole group and reported as failed.
use super::{DEVELOPER, Suite, capture, matches, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    process::Command,
    thread,
    time::{Duration, Instant},
};

const RENDERED_NATIVE: &str = "./dist/mcu-dev suite-timeout 1200 'native' 'bun run e2e'";
const RENDERED_QUOTED: &str =
    r#"A="$b" ./dist/mcu-dev suite-timeout 1200 'q' 'echo '\''it'\'''\''s'\'''"#;

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

// Thirty probes 200 ms apart, the frozen suite's allowance for a group to end.
fn ended(pid: i32) -> bool {
    for _ in 0..30 {
        if !alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(200));
    }
    !alive(pid)
}

// The three lines the frozen suite asked `boundedSuiteCommand` for: an ordinary suite,
// an explicit one, and a command with quotes behind an outer-shell prefix. The staged
// driver renders them, as it does for the guest.
const RENDERINGS: [&[&str]; 3] = [
    &["native", "bun run e2e"],
    &["rust-capture-perf", "x"],
    &["q", "echo 'it''s'", "A=\"$b\" "],
];

fn rendered(suite: &Suite) -> Result<Vec<String>> {
    let mut lines = Vec::new();
    for arguments in RENDERINGS {
        let result = capture(
            Command::new(&suite.driver)
                .args(["suite-command", "render"])
                .args(arguments)
                .current_dir(&suite.project),
            DEVELOPER,
        )?;
        ensure!(
            result.exit == 0,
            "suite-command render {arguments:?}: {}",
            result.text()
        );
        let line = result
            .stdout
            .strip_suffix('\n')
            .with_context(|| format!("rendering {arguments:?} did not end its line"))?;
        lines.push(line.to_owned());
    }
    Ok(lines)
}

pub(super) fn verify(suite: &mut Suite) -> Result<()> {
    let driver = text(&suite.driver)?;
    let tool = |seconds: &str, name: &str, command: &str| {
        [driver.as_str(), "suite-timeout", seconds, name, command].map(str::to_owned)
    };
    let pids = suite.sandbox.join("hung-pids.txt");
    let file = text(&pids)?;
    let started = Instant::now();
    let hung = suite.supervised(
        &tool(
            "2",
            "hung-suite",
            &format!(
                "echo $$ > '{file}'; /bin/sleep 600 & echo $! >> '{file}'; echo '{{\"outcome\":\"passed\"}}'; wait"
            ),
        ),
        &[],
    )?;
    let elapsed = started.elapsed();
    let recorded = fs::read_to_string(&pids)
        .context("the hung suite never recorded its processes")?
        .lines()
        .map(|line| line.trim().parse::<i32>().context("invalid recorded PID"))
        .collect::<Result<Vec<_>>>()?;
    let survivors: Vec<i32> = recorded
        .iter()
        .copied()
        .filter(|pid| !ended(*pid))
        .collect();
    // Do not leave this suite's own ten-minute sleeper behind when the check fails.
    for pid in &survivors {
        unsafe { libc::kill(*pid, libc::SIGKILL) };
    }
    ensure!(hung.exit == 124, "hung suite exited {}", hung.text());
    ensure!(
        elapsed < Duration::from_secs(15),
        "the timeout took {elapsed:?} to end the suite"
    );
    let last: Value = serde_json::from_str(hung.stdout.trim().lines().last().unwrap_or("null"))
        .with_context(|| format!("no final JSON summary: {}", hung.stdout))?;
    ensure!(
        last["outcome"] == "failed"
            && matches(
                "suite_timeout: hung-suite",
                last["failure"].as_str().unwrap_or_default()
            )?,
        "the timed-out suite reported {last}"
    );
    ensure!(
        recorded.len() == 2 && recorded.iter().all(|pid| *pid > 1),
        "expected the suite shell and its child, recorded {recorded:?}"
    );
    ensure!(
        survivors.is_empty(),
        "suite processes {survivors:?} survived the timeout"
    );
    suite.readback(
        "hung-suite",
        json!({"elapsedMs": elapsed.as_millis() as u64, "processes": recorded, "survivors": survivors}),
    );

    let passing = suite.supervised(&tool("60", "exit-three", "exit 3"), &[])?;
    ensure!(
        passing.exit == 3,
        "the suite's own exit code became {}",
        passing.exit
    );
    ensure!(
        !matches("suite_timeout", &passing.text())?,
        "an on-time suite reported a timeout"
    );
    let usage = suite.supervised(&tool("0", "bad", "true"), &[])?;
    ensure!(usage.exit == 64, "zero seconds exited {}", usage.exit);

    let lines = rendered(suite)?;
    ensure!(
        lines.len() == 3
            && lines[0] == RENDERED_NATIVE
            && lines[1].contains(" 10800 ")
            && lines[2] == RENDERED_QUOTED,
        "guest suite commands rendered as {lines:?}"
    );
    suite.readback("bounded-suite-commands", json!(lines));
    Ok(())
}
