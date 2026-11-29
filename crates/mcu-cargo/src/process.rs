use crate::{
    storage::{LIMIT, Stores},
    util::{self, Result},
};
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    os::{
        fd::AsRawFd,
        unix::{
            fs::OpenOptionsExt,
            process::{CommandExt, ExitStatusExt},
        },
    },
    process::{Child, Command, ExitStatus},
    sync::atomic::{AtomicI32, Ordering::SeqCst},
    thread,
    time::{Duration, Instant},
};
unsafe extern "C" {
    fn signal(sig: i32, handler: usize) -> usize;
    fn setsid() -> i32;
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
    fn alarm(seconds: u32) -> u32;
}
static STOP: AtomicI32 = AtomicI32::new(0);
static OWNED_GROUP: AtomicI32 = AtomicI32::new(0);
extern "C" fn interrupted(s: i32) {
    let group = OWNED_GROUP.load(SeqCst);
    // These calls are async-signal-safe. A filesystem walk can be slow; never
    // wait for it to finish before stopping a compiler in its own session.
    if s == 14 {
        if group > 0 && STOP.load(SeqCst) != 0 {
            unsafe {
                kill(-group, 9);
            }
        }
    } else if STOP.compare_exchange(0, s, SeqCst, SeqCst).is_ok() && group > 0 {
        unsafe {
            kill(-group, 15);
            alarm(5);
        }
    }
}
pub fn install() -> Result<()> {
    for s in [1, 2, 14, 15] {
        if unsafe { signal(s, interrupted as *const () as usize) } == usize::MAX {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}
pub fn cancelled() -> Option<i32> {
    let s = STOP.load(SeqCst);
    (s != 0).then_some(s)
}
pub fn progress(metadata: bool, msg: &str) {
    if metadata {
        eprintln!("{msg}");
    } else {
        println!("{msg}");
    }
}
pub fn lock(
    stores: &Stores,
    wait: Duration,
    args: &[std::ffi::OsString],
    metadata: bool,
) -> Result<Option<File>> {
    let mut f = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(0x100)
        .open(stores.common.join("mcu-build.lock"))?;
    let start = Instant::now();
    let mut notice = start;
    loop {
        if cancelled().is_some() {
            return Ok(None);
        }
        match f.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) => (),
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        if start.elapsed() >= wait {
            eprintln!("Build queue timed out; current owner was left alone");
            return Ok(None);
        }
        if Instant::now() >= notice {
            f.rewind()?;
            let mut owner = String::new();
            (&mut f).take(65536).read_to_string(&mut owner)?;
            progress(
                metadata,
                &format!(
                    "Build queued behind {}; waiting up to {}s",
                    owner.trim(),
                    wait.as_secs_f64()
                ),
            );
            notice = Instant::now() + Duration::from_secs(15);
        }
        thread::sleep(Duration::from_millis(200).min(wait.saturating_sub(start.elapsed())));
    }
    f.rewind()?;
    f.set_len(0)?;
    write!(
        &mut f,
        r#"{{"pid":{},"root":{},"args":{}}}"#,
        std::process::id(),
        util::path_json(&stores.root),
        util::args_json(args)
    )?;
    Ok(Some(f))
}
struct Group {
    child: Child,
    active: bool,
}
impl Group {
    fn register(&self) {
        OWNED_GROUP.store(self.child.id() as i32, SeqCst);
        if cancelled().is_some() {
            self.signal(15);
            unsafe {
                alarm(5);
            }
        }
    }
    fn signal(&self, s: i32) {
        unsafe {
            kill(-(self.child.id() as i32), s);
        }
    }
    fn stop(&mut self) -> Result<()> {
        self.signal(15);
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if self.child.try_wait()?.is_some()
                && unsafe { kill(-(self.child.id() as i32), 0) } != 0
            {
                break;
            }
            if Instant::now() >= until {
                self.signal(9);
                self.child.wait()?;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        self.active = false;
        Ok(())
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        if self.active {
            let _ = self.stop();
        }
        OWNED_GROUP.store(0, SeqCst);
        unsafe {
            alarm(0);
        }
    }
}
pub fn helper(command: &mut Command) -> Result<Vec<u8>> {
    if cancelled().is_some() {
        return Err("backend command cancelled".into());
    }
    let tmp = util::Scratch::new(&std::env::temp_dir())?;
    let stdout = tmp.0.join("out");
    let stderr = tmp.0.join("err");
    // Bound backend probes even on macOS versions without a timeout executable.
    let mut group = Group {
        child: command
            .process_group(0)
            .stdout(File::create(&stdout)?)
            .stderr(File::create(&stderr)?)
            .spawn()?,
        active: true,
    };
    group.register();
    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        if cancelled().is_some() || Instant::now() >= deadline {
            group.stop()?;
            return Err("backend command cancelled or timed out".into());
        }
        if let Some(s) = group.child.try_wait()? {
            break s;
        }
        thread::sleep(Duration::from_millis(10));
    };
    group.active = false;
    util::require(
        status.success(),
        format!(
            "backend command: {status}: {}",
            String::from_utf8_lossy(&std::fs::read(stderr)?).trim()
        ),
    )?;
    Ok(std::fs::read(stdout)?)
}
pub struct Outcome {
    pub exit: i32,
    pub violation: Option<&'static str>,
}
fn exit(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| -status.signal().unwrap_or(1))
}
pub fn supervise(stores: &Stores, lock: &File, mut cmd: Command) -> Result<Outcome> {
    let fd = lock.as_raw_fd();
    // Clear CLOEXEC in the child only. Its inherited flock remains held if the
    // guard is killed. The dedicated session lets us cancel only these descendants.
    unsafe {
        cmd.pre_exec(move || {
            if setsid() < 0 || fcntl(fd, 2, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    if let Some(s) = cancelled() {
        return Ok(Outcome {
            exit: -s,
            violation: None,
        });
    }
    let mut group = Group {
        child: cmd.spawn()?,
        active: true,
    };
    let mut next = Instant::now();
    let mut violation = None;
    group.register();
    let status = loop {
        if cancelled().is_some() || violation.is_some() {
            group.stop()?;
            break group.child.wait()?;
        }
        if let Some(status) = group.child.try_wait()? {
            break status;
        }
        if Instant::now() >= next {
            let s = stores.snapshot(false)?;
            if s.used > LIMIT || s.free < s.floor {
                violation = Some("Build stopped at storage ceiling/free-space floor");
                continue;
            }
            next = Instant::now() + Duration::from_secs(2);
        }
        thread::sleep(Duration::from_millis(75));
    };
    group.active = false;
    Ok(Outcome {
        exit: exit(status),
        violation,
    })
}
