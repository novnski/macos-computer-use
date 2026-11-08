/// The public lease report (lease-video.md): each restoration item separately, timings, and
/// `deliveryUpgrade` when `delivery: "foreground"` became a lease.
fn contract_lease_report(
    data: &mut serde_json::Value,
    lease: &serde_json::Value,
    options: &action_contract::CommonActionOptions,
    lease_wait_ms: u64,
) {
    // Each item separately (lease-video.md): a missing item is never reported as restored.
    let item = |key: &str| lease[key].as_str().filter(|value| !value.is_empty()).unwrap_or("unconfirmed").to_owned();
    let app = if lease["restored"] == true { "restored" } else if lease["restoreMethod"] == "user_focus_changed" { "skipped_foreground_changed" } else { "unconfirmed" };
    data["lease"] = serde_json::json!({"mode":"lease","activated":lease["activated"],"idleThresholdMs":options.lease_idle_ms.unwrap_or(2_000),"idleTimeoutMs":options.lease_timeout_ms.unwrap_or(15_000),"idleWaitMs":lease_wait_ms,"restored":{"app":app,"window":item("windowRestore"),"element":item("elementRestore"),"pointer":item("pointerRestore"),"keyWindow":if lease["keyWindowRestored"]==true {"restored"} else {"unconfirmed"},"space":if lease["spaceRestored"]==true {"restored"} else if lease.get("spaceRestored").is_none() {"unavailable"} else {"unconfirmed"}},"timings":{"idleWaitMs":lease_wait_ms,"foregroundMs":lease["foregroundMs"]},"detail":lease});
    if options.foreground_auto {
        data["deliveryUpgrade"] = serde_json::json!("foreground_lease");
    }
}
