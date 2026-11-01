use crate::{
    apple_events::{self, Run, cc},
    output::Shared,
};
use objc2::{
    class, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSRange, NSString};
use serde_json::{Value, json};
use std::{ffi::c_void, sync::Arc};

#[link(name = "OSAKit", kind = "framework")]
unsafe extern "C" {
    static OSAScriptErrorMessageKey: *const NSString;
    static OSAScriptErrorBriefMessageKey: *const NSString;
    static OSAScriptErrorNumberKey: *const NSString;
    static OSAScriptErrorRangeKey: *const NSString;
}
#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}
fn text(object: *mut AnyObject) -> String {
    if object.is_null() {
        String::new()
    } else {
        unsafe { (&*object.cast::<NSString>()).to_string() }
    }
}
fn property(dictionary: *mut AnyObject, key: *const NSString) -> *mut AnyObject {
    if dictionary.is_null() {
        return std::ptr::null_mut();
    }
    unsafe { msg_send![dictionary,objectForKey:key] }
}
fn error(dictionary: *mut AnyObject, source: &str) -> Value {
    let mut message = text(property(dictionary, unsafe { OSAScriptErrorMessageKey }));
    if message.is_empty() {
        message = text(property(dictionary, unsafe {
            OSAScriptErrorBriefMessageKey
        }));
    }
    let number = property(dictionary, unsafe { OSAScriptErrorNumberKey });
    let number: i64 = if number.is_null() {
        0
    } else {
        unsafe { msg_send![number, longLongValue] }
    };
    let range = property(dictionary, unsafe { OSAScriptErrorRangeKey });
    let mut result = json!({"message":if message.is_empty(){"Unknown scripting error".into()}else{message.chars().take(2000).collect::<String>()},"number":number});
    if !range.is_null() {
        let range: NSRange = unsafe { msg_send![range, rangeValue] };
        if range.location < isize::MAX as usize {
            result["range"] = json!({"location":range.location,"length":range.length});
            result["line"] = json!(
                source
                    .encode_utf16()
                    .take(range.location)
                    .filter(|unit| *unit == 10)
                    .count()
                    + 1
            );
        }
    }
    result
}
pub fn run(request: Value, shared: Arc<Shared>) {
    if crate::output::grants() != (false, false) {
        shared.reply(json!({"ok":false,"error":{"code":"script_runner_privileged","message":"Scripts helper unexpectedly has Accessibility or Screen Recording access; no script was compiled or executed"}}));
        return;
    }
    // An NSApplication is required for Standard Additions' current-process addressing. It is
    // background-only in Info.plist and never activates, owns a window, or asks for AX/capture.
    let application: *mut AnyObject =
        unsafe { msg_send![class!(NSApplication), sharedApplication] };
    let _: Bool = unsafe { msg_send![application,setActivationPolicy:2_isize] };
    let mut run = Run::new(shared.clone(), &request);
    let target: *mut AnyObject = unsafe {
        msg_send![class!(NSRunningApplication),runningApplicationWithProcessIdentifier:run.target_pid]
    };
    let target_bundle: *mut AnyObject = if target.is_null() {
        std::ptr::null_mut()
    } else {
        unsafe { msg_send![target, bundleIdentifier] }
    };
    if target.is_null()
        || run.target_bundle.is_empty()
        || !text(target_bundle).eq_ignore_ascii_case(&run.target_bundle)
    {
        shared.reply(run.envelope(json!({"ok":false,"error":{"code":"app_changed","message":"The declared target process or bundle changed; nothing ran"}})));
        return;
    }
    let initial = run.permission(false);
    if initial == -1744 && request["allowAutomationPrompt"] == true {
        run.prompted = true;
        run.permission(true);
    }
    let language = NSString::from_str(request["language"].as_str().unwrap_or("AppleScript"));
    let language: *mut AnyObject =
        unsafe { msg_send![class!(OSALanguage),languageForName:&*language] };
    if language.is_null() {
        shared.reply(run.envelope(json!({"ok":false,"error":{"code":"script_runner_failed","message":"Scripting language component is unavailable"}})));
        return;
    }
    let instance: Allocated<AnyObject> = unsafe { msg_send![class!(OSALanguageInstance), alloc] };
    let instance: Retained<AnyObject> = unsafe { msg_send![instance,initWithLanguage:language] };
    let component: *mut c_void = unsafe { msg_send![&*instance, componentInstance] };
    if unsafe {
        apple_events::OSASetSendProc(component, apple_events::send_hook, (&raw mut run).cast())
    } != 0
    {
        shared.reply(run.envelope(json!({"ok":false,"error":{"code":"script_runner_failed","message":"Cannot install the Apple Event policy boundary; nothing ran"}})));
        return;
    }
    let source = NSString::from_str(request["source"].as_str().unwrap_or(""));
    let script: Allocated<AnyObject> = unsafe { msg_send![class!(OSAScript), alloc] };
    let script: Retained<AnyObject> = unsafe {
        msg_send![script,initWithSource:&*source,fromURL:std::ptr::null::<AnyObject>(),languageInstance:&*instance,usingStorageOptions:0_usize]
    };
    let mut compile_error: *mut AnyObject = std::ptr::null_mut();
    let compiled: Bool =
        unsafe { msg_send![&*script,compileAndReturnError:&raw mut compile_error] };
    if !compiled.as_bool() {
        let error = error(compile_error, request["source"].as_str().unwrap_or(""));
        shared.reply(run.envelope(json!({"ok":false,"error":{"code":"script_compile_error","message":error["message"],"details":{"number":error["number"],"range":error["range"],"line":error["line"],"outcome":"none"}}})));
        return;
    }
    let mut display: *mut AnyObject = std::ptr::null_mut();
    let mut execution_error: *mut AnyObject = std::ptr::null_mut();
    let result: *mut AnyObject = unsafe {
        msg_send![&*script,executeAndReturnDisplayValue:&raw mut display,error:&raw mut execution_error]
    };
    if !execution_error.is_null() {
        let error = error(execution_error, request["source"].as_str().unwrap_or(""));
        let failure=run.refusal.clone().unwrap_or_else(||{
            let number=error["number"].as_i64().unwrap_or(0);
            let data_permission=match run.target_bundle.as_str(){"com.apple.iCal"=>Some("Calendars"),"com.apple.reminders"=>Some("Reminders"),"com.apple.AddressBook"=>Some("Contacts"),"com.apple.Photos"=>Some("Photos"),"com.apple.Music"=>Some("Media & Apple Music"),_=>None};
            let code=if [-1743,-1744].contains(&number){if run.permitted&&data_permission.is_some(){"privacy_permission_required"}else{"automation_permission_required"}}else{"script_error"};
            json!({"code":code,"message":error["message"],"details":{"number":number,"range":error["range"],"line":error["line"],"permission":data_permission,"outcome":if shared.delivered.load(std::sync::atomic::Ordering::Acquire)>0{"unknown"}else{"none"}}})
        });
        shared.reply(run.envelope(json!({"ok":false,"error":failure})));
        return;
    }
    let maximum = request["maxOutputBytes"].as_u64().unwrap_or(65536) as usize;
    let mut budget = maximum as isize;
    let value = descriptor_json(result, 0, &mut budget);
    let display_string: *mut AnyObject = if display.is_null() {
        std::ptr::null_mut()
    } else {
        unsafe { msg_send![display, string] }
    };
    let full = text(display_string);
    let mut output = full.clone();
    while output.len() > maximum {
        output.pop();
    }
    let mut truncated = budget < 0 || output.len() < full.len();
    let value = if serde_json::to_vec(&value).is_ok_and(|bytes| bytes.len() <= maximum) {
        value
    } else {
        truncated = true;
        Value::Null
    };
    shared
        .reply(run.envelope(json!({"ok":true,"value":value,"text":output,"truncated":truncated})));
}
fn descriptor_json(descriptor: *mut AnyObject, depth: usize, budget: &mut isize) -> Value {
    if descriptor.is_null() {
        return Value::Null;
    }
    if *budget < 0 || depth > 16 {
        *budget = -1;
        return Value::Null;
    }
    *budget -= 2;
    let kind: u32 = unsafe { msg_send![descriptor, descriptorType] };
    match kind {
        kind if kind == cc(b"true") => json!(true),
        kind if kind == cc(b"fals") => json!(false),
        kind if kind == cc(b"bool") => {
            let value: Bool = unsafe { msg_send![descriptor, booleanValue] };
            json!(value.as_bool())
        }
        kind if [
            cc(b"shor"),
            cc(b"long"),
            cc(b"ushr"),
            cc(b"magn"),
            cc(b"comp"),
            cc(b"ucom"),
            cc(b"sing"),
            cc(b"doub"),
        ]
        .contains(&kind) =>
        {
            *budget -= 8;
            let coerced: *mut AnyObject =
                unsafe { msg_send![descriptor,coerceToDescriptorType:cc(b"doub")] };
            if coerced.is_null() {
                return Value::Null;
            }
            let number: f64 = unsafe { msg_send![coerced, doubleValue] };
            if number.fract() == 0.0 && number.abs() < 9_007_199_254_740_992.0 {
                json!(number as i64)
            } else {
                json!(number)
            }
        }
        kind if kind == cc(b"type") || kind == cc(b"enum") => {
            let value: u32 = unsafe { msg_send![descriptor, typeCodeValue] };
            if value == cc(b"msng") || value == cc(b"null") {
                Value::Null
            } else {
                *budget -= 8;
                json!(apple_events::four(value))
            }
        }
        kind if kind == cc(b"null") => Value::Null,
        kind if kind == cc(b"ldt ") || kind == cc(b"isot") => {
            *budget -= 30;
            let date: *mut AnyObject = unsafe { msg_send![descriptor, dateValue] };
            if date.is_null() {
                return Value::Null;
            }
            let seconds: f64 = unsafe { msg_send![date, timeIntervalSince1970] };
            chrono::DateTime::from_timestamp_millis((seconds * 1000.0) as i64)
                .map(|date| json!(date.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)))
                .unwrap_or(Value::Null)
        }
        kind if kind == cc(b"list") => {
            let count: isize = unsafe { msg_send![descriptor, numberOfItems] };
            let mut values = Vec::new();
            for index in 1..=count {
                if *budget < 0 {
                    break;
                }
                let item: *mut AnyObject = unsafe { msg_send![descriptor,descriptorAtIndex:index] };
                values.push(descriptor_json(item, depth + 1, budget));
            }
            json!(values)
        }
        kind if kind == cc(b"reco") => {
            let count: isize = unsafe { msg_send![descriptor, numberOfItems] };
            let mut object = serde_json::Map::new();
            for index in 1..=count {
                if *budget < 0 {
                    break;
                }
                let keyword: u32 =
                    unsafe { msg_send![descriptor,keywordForDescriptorAtIndex:index] };
                let item: *mut AnyObject = unsafe { msg_send![descriptor,descriptorAtIndex:index] };
                if keyword == cc(b"usrf") && !item.is_null() {
                    let items: isize = unsafe { msg_send![item, numberOfItems] };
                    let mut position = 1;
                    while position < items && *budget >= 0 {
                        let label: *mut AnyObject =
                            unsafe { msg_send![item,descriptorAtIndex:position] };
                        let label: *mut AnyObject = unsafe { msg_send![label, stringValue] };
                        let label = text(label);
                        let value: *mut AnyObject =
                            unsafe { msg_send![item,descriptorAtIndex:position+1] };
                        *budget -= label.len() as isize;
                        object.insert(label, descriptor_json(value, depth + 1, budget));
                        position += 2;
                    }
                } else {
                    *budget -= 6;
                    object.insert(
                        apple_events::four(keyword),
                        descriptor_json(item, depth + 1, budget),
                    );
                }
            }
            Value::Object(object)
        }
        _ => {
            let string: *mut AnyObject = unsafe { msg_send![descriptor, stringValue] };
            if string.is_null() {
                *budget -= 20;
                json!({"descriptorType":apple_events::four(kind)})
            } else {
                let mut string = text(string);
                let maximum = (*budget).max(0) as usize;
                *budget -= string.len() as isize;
                while string.len() > maximum {
                    string.pop();
                }
                json!(string)
            }
        }
    }
}
