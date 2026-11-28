use super::SubstitutionReport;
use crate::{EngineError, RunningApplication};
use core_foundation::{
    base::{CFType, TCFType},
    boolean::CFBoolean,
    dictionary::CFDictionary,
    string::CFString,
    url::CFURL,
};
use core_foundation_sys::base::CFRelease;
use mcu_substitution_guard::{GuardEvent, GuardRequest, KEYS, valid_domain};
use objc2_app_kit::NSRunningApplication;
use std::{
    collections::BTreeMap,
    ffi::c_void,
    io::{Read, Write},
    os::fd::AsRawFd,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    ptr, thread,
    time::{Duration, Instant},
};

const OWNER_SECONDS: f64 = 90.0;

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecStaticCodeCreateWithPath(
        path: core_foundation_sys::url::CFURLRef,
        flags: u32,
        code: *mut *const c_void,
    ) -> i32;
    fn SecCodeCopySigningInformation(
        code: *const c_void,
        flags: u32,
        info: *mut core_foundation_sys::dictionary::CFDictionaryRef,
    ) -> i32;
    static kSecCodeInfoEntitlementsDict: *const c_void;
}

include!("owner.inc.rs");
