use crate::{GuardEvent, GuardRequest, KEYS, RecoveryReport};
use core_foundation::{
    base::{CFType, TCFType},
    boolean::CFBoolean,
    data::CFData,
    propertylist::{create_data, create_with_data, kCFPropertyListBinaryFormat_v1_0},
    string::CFString,
};
use core_foundation_sys::preferences::{
    CFPreferencesCopyValue, CFPreferencesSetValue, CFPreferencesSynchronize,
    kCFPreferencesAnyApplication, kCFPreferencesAnyHost, kCFPreferencesCurrentApplication,
    kCFPreferencesCurrentUser,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    ptr,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX_OWNER_SECONDS: f64 = 120.0;
const MAX_PRIOR_HEX_BYTES: usize = 1_000_000;
const MAX_JOURNAL_BYTES: usize = 2_000_000;
static TERMINATED: AtomicBool = AtomicBool::new(false);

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

include!("preferences.inc.rs");
include!("guard.inc.rs");
