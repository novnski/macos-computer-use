//! Descriptor-relative traversal. Never resolve a previously enumerated child through a new symlink.
//! Layouts and flags are from Darwin arm64 sys/stat.h, sys/dirent.h and sys/fcntl.h.
use crate::util::{Result, require};
use std::{
    ffi::{CStr, c_char, c_int, c_void},
    fs::{self, File},
    io,
    mem::MaybeUninit,
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
};

#[repr(C)]
struct Stat {
    dev: i32,
    mode: u16,
    nlink: u16,
    ino: u64,
    uid: u32,
    gid: u32,
    rdev: i32,
    times: [[i64; 2]; 4],
    size: i64,
    blocks: i64,
    blksize: i32,
    flags: u32,
    generation: u32,
    spare: i32,
    reserved: [i64; 2],
}
#[repr(C)]
struct Dirent {
    ino: u64,
    offset: u64,
    record: u16,
    name_len: u16,
    kind: u8,
    name: [c_char; 1024],
}
const _: () = assert!(
    std::mem::size_of::<Stat>() == 144
        && std::mem::offset_of!(Stat, size) == 96
        && std::mem::offset_of!(Stat, blocks) == 104
        && std::mem::offset_of!(Dirent, name) == 21
);
unsafe extern "C" {
    #[cfg_attr(target_arch = "x86_64", link_name = "fdopendir$INODE64")]
    fn fdopendir(fd: c_int) -> *mut c_void;
    #[cfg_attr(target_arch = "x86_64", link_name = "readdir$INODE64")]
    fn readdir(dir: *mut c_void) -> *const Dirent;
    fn closedir(dir: *mut c_void) -> c_int;
    fn __error() -> *mut c_int;
    fn openat(fd: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
    #[cfg_attr(target_arch = "x86_64", link_name = "fstatat$INODE64")]
    fn fstatat(fd: c_int, name: *const c_char, stat: *mut Stat, flags: c_int) -> c_int;
}
const OPEN_DIR: i32 = 0x100000 | 0x100 | 0x1000000; // O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
const AT_SYMLINK_NOFOLLOW: i32 = 0x20;
struct Directory(*mut c_void);
impl Drop for Directory {
    fn drop(&mut self) {
        unsafe {
            closedir(self.0);
        }
    }
}

fn children(file: File) -> Result<u64> {
    let fd = file.as_raw_fd();
    let handle = unsafe { fdopendir(fd) };
    if handle.is_null() {
        return Err(io::Error::last_os_error().into());
    }
    let _ = file.into_raw_fd(); // closedir now owns the descriptor.
    let dir = Directory(handle);
    let mut bytes = 0u64;
    loop {
        // readdir returns NULL for both EOF and error, distinguished by errno.
        let raw = unsafe {
            *__error() = 0;
            readdir(dir.0)
        };
        if raw.is_null() {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(0) {
                break;
            }
            return Err(err.into());
        }
        // dirent records are variable length. Only the NUL-terminated name is borrowed.
        let name = unsafe { CStr::from_ptr(std::ptr::addr_of!((*raw).name).cast::<c_char>()) };
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let mut st = MaybeUninit::<Stat>::zeroed();
        if unsafe { fstatat(fd, name.as_ptr(), st.as_mut_ptr(), AT_SYMLINK_NOFOLLOW) } != 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::NotFound {
                continue;
            }
            return Err(error.into());
        }
        let st = unsafe { st.assume_init() };
        let kind = st.mode & 0o170000;
        if kind == 0o120000 {
            continue;
        }
        let entry = u64::try_from(st.size)?.max(
            u64::try_from(st.blocks)?
                .checked_mul(512)
                .ok_or("block count overflow")?,
        );
        bytes = bytes.checked_add(entry).ok_or("storage size overflow")?;
        if kind == 0o040000 {
            let next = unsafe { openat(fd, name.as_ptr(), OPEN_DIR) };
            if next < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::NotFound {
                    continue;
                }
                return Err(e.into());
            }
            bytes = bytes
                .checked_add(children(unsafe { File::from_raw_fd(next) })?)
                .ok_or("storage size overflow")?;
        }
    }
    Ok(bytes)
}

pub fn size(root: &Path) -> Result<u64> {
    let initial = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    require(
        !initial.is_symlink(),
        format!("Refusing symlink storage: {}", root.display()),
    )?;
    let file = File::options()
        .read(true)
        .custom_flags(OPEN_DIR)
        .open(root)?;
    let opened = file.metadata()?;
    require(
        (opened.dev(), opened.ino()) == (initial.dev(), initial.ino()),
        "storage root changed before accounting",
    )?;
    let bytes = children(file)?;
    let end = fs::symlink_metadata(root)?;
    require(
        (end.dev(), end.ino()) == (opened.dev(), opened.ino()),
        "storage root changed during accounting",
    )?;
    Ok(bytes)
}
