use super::{RecoveryReport, SubstitutionReport};
use crate::{EngineError, RunningApplication};
use core_foundation::{
    base::{CFType, TCFType},
    boolean::CFBoolean,
    data::CFData,
    dictionary::CFDictionary,
    propertylist::{create_data, create_with_data, kCFPropertyListBinaryFormat_v1_0},
    string::CFString,
    url::CFURL,
};
use core_foundation_sys::{
    base::CFRelease,
    preferences::{
        CFPreferencesCopyValue, CFPreferencesSetValue, CFPreferencesSynchronize,
        kCFPreferencesAnyApplication, kCFPreferencesAnyHost, kCFPreferencesCurrentApplication,
        kCFPreferencesCurrentUser,
    },
};
use objc2_app_kit::NSRunningApplication;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::c_void,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    ptr,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const KEYS: [&str; 10] = [
    "NSAutomaticSpellingCorrectionEnabled",
    "NSAutomaticTextReplacementEnabled",
    "NSAutomaticQuoteSubstitutionEnabled",
    "NSAutomaticDashSubstitutionEnabled",
    "NSAutomaticPeriodSubstitutionEnabled",
    "NSAutomaticCapitalizationEnabled",
    "WebAutomaticSpellingCorrectionEnabled",
    "WebAutomaticTextReplacementEnabled",
    "WebAutomaticQuoteSubstitutionEnabled",
    "WebAutomaticDashSubstitutionEnabled",
];
const OWNER_SECONDS: f64 = 90.0;
const MAX_OWNER_SECONDS: f64 = 120.0;
const MAX_PRIOR_HEX_BYTES: usize = 1_000_000;
const MAX_JOURNAL_BYTES: usize = 2_000_000;
static TERMINATED: AtomicBool = AtomicBool::new(false);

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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    version: u8,
    domain: String,
    owner_pid: i32,
    owner_start: u64,
    worker_pid: i32,
    #[serde(default)]
    worker_start: u64,
    created: u64,
    #[serde(default)]
    deadline: u64,
    // None means absent; Some is an exact binary property list encoded as lowercase hex.
    priors: BTreeMap<String, Option<String>>,
    written: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct GuardRequest {
    domain: String,
    seconds: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum GuardEvent {
    Ready {
        suspended: Vec<String>,
        #[serde(rename = "alreadyOff")]
        already_off: Vec<String>,
    },
    Finished {
        reason: String,
        restoration: BTreeMap<String, String>,
    },
    Error {
        code: String,
    },
}

include!("preferences.inc.rs");
include!("guard.inc.rs");
include!("owner.inc.rs");
